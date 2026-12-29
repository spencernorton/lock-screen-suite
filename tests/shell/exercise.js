import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {AuthPromptStatus} from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ScreenShield} from 'resource:///org/gnome/shell/ui/screenShield.js';
import {UnlockDialog} from 'resource:///org/gnome/shell/ui/unlockDialog.js';

let dialog = null;
let originalInit = null;
let originalBackground = null;
let originalShowPrompt = null;
let originalContinueDeactivate = null;

// Where no photo is prepared, rain, snow and fog pass in front of the wallpaper
// and everything the user has set about it stays.
async function checkOrdinaryWallpaper(extension, dialog, wait, expect) {
    const {_settings: settings, _customizer: customizer} = extension;
    const animations = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const saved = customizer._lastPayload;
    const atmosphere = dialog._lssAtmosphere;
    const folder = GLib.build_filenamev([GLib.get_user_data_dir(), 'living-wallpaper']);
    const index = Gio.File.new_for_path(`${folder}/index.json`), aside = Gio.File.new_for_path(`${folder}/aside.json`);
    const effect = () => dialog._backgroundGroup.get_first_child().get_effect('blur');
    const sf = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
    const own = () => effect().radius === 24 * sf && Math.abs(effect().brightness - .8) < .001;
    const show = weatherCode => {
        customizer._lastPayload = {weatherCode, windSpeed: 12, windDirection: 250};
        customizer._syncWeather();
    };
    index.move(aside, Gio.FileCopyFlags.NONE, null, null);
    settings.set_int('wallpaper-blur-radius', 24);
    settings.set_int('wallpaper-dim-percent', 20);
    atmosphere.rebuild();
    show(0);
    await wait(80);
    expect(atmosphere.active && !atmosphere.prepared && !effect()._scene, 'A clear sky drew something');
    expect(own(), 'The weather changed the blur or dim of an ordinary wallpaper');

    animations.set_boolean('enable-animations', true);
    for (const weatherCode of [63, 73, 45]) {
        show(weatherCode);
        for (let i = 0; i < 60 && atmosphere._views.get(0)?.shown !== 1; i++)
            await wait(50);
        await wait(100);
        const scene = effect()._scene;
        expect(scene?._output && scene._scene.plain && !effect()._failed && !atmosphere._destroyed,
            `Weather ${weatherCode} did not draw on an ordinary wallpaper`);
        expect(own(), `Weather ${weatherCode} changed the blur or dim of an ordinary wallpaper`);
    }
    const before = atmosphere._motion.seconds;
    await wait(200);
    expect(atmosphere._motion.seconds > before, 'The weather did not move');

    let developed = 0;
    const renderer = effect()._scene, paint = renderer.addPasses;
    renderer.addPasses = function (...args) {
        const changed = paint.apply(this, args);
        developed += changed;
        return changed;
    };
    await wait(200);
    expect(developed === 0, 'Falling weather redrew the wallpaper itself');
    delete renderer.addPasses;

    animations.set_boolean('enable-animations', false);
    show(63);
    await wait(60);
    expect(effect()._scene && !atmosphere._loop.running, 'Reduced motion did not leave still rain');
    show(45);
    for (let i = 0; i < 40 && !(effect()._scene._airFor?.fog > 0); i++)
        await wait(50);
    expect(effect()._scene._airFor.fog > 0, 'Still rain kept its air when it turned to fog');
    show(0);
    atmosphere.sync();
    expect(!effect()._scene && !atmosphere._loop, 'The weather stayed after it cleared up');

    animations.set_boolean('enable-animations', true);
    atmosphere._plainTextures = () => atmosphere._load({maps: Gio.File.new_for_path('/nowhere/plain.png')});
    atmosphere.rebuild();
    show(63);
    for (let i = 0; i < 40 && atmosphere._loop; i++)
        await wait(50);
    expect(!effect()._scene && !atmosphere._loop && !atmosphere._destroyed && own(),
        'A picture that cannot be read kept the weather waiting');
    delete atmosphere._plainTextures;
    animations.set_boolean('enable-animations', false);

    aside.move(index, Gio.FileCopyFlags.NONE, null, null);
    settings.reset('wallpaper-blur-radius');
    settings.reset('wallpaper-dim-percent');
    atmosphere.rebuild();
    customizer._lastPayload = saved;
    customizer._syncWeather();
}

// A small prepared library, written by runtime.sh for one made-up photo.
async function checkWeather(extension, dialog, wait, expect) {
    const {_settings: settings, _customizer: customizer} = extension;
    const animations = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const saved = customizer._lastPayload;
    const atmosphere = dialog._lssAtmosphere;
    const show = payload => {
        customizer._lastPayload = payload;
        customizer._syncWeather();
    };
    const effects = () => dialog._backgroundGroup.get_children().map(b => b.get_effect('blur'));
    const scenes = () => effects().map(e => e._scene);
    animations.set_boolean('enable-animations', true);

    // Without a prepared photo the wallpaper stays, sharp and undimmed.
    show({weatherCode: 63, windSpeed: 12, windDirection: 250});
    await wait(80);
    expect(atmosphere.active && scenes().every(s => !s), 'A photo that is not prepared got a scene');
    expect(effects().every(e => e.radius === 0), 'The weather blurred a wallpaper');

    settings.set_string('wallpaper-monitor-1', GLib.build_filenamev([GLib.get_user_data_dir(), 'photo.png']));
    for (let i = 0; i < 100 && !(atmosphere._views.get(0)?.shown === 1); i++)
        await wait(50);
    expect(atmosphere._views.get(0)?.shown === 1, 'The prepared photo did not fade in');
    for (const weatherCode of [0, 1, 2, 3, 45, 51, 63, 73, 95]) {
        show({weatherCode, windSpeed: 12, windDirection: 250});
        await wait(120);
        const [effect] = effects();
        expect(effect._scene && !effect._failed && effect._scene._output && !atmosphere._destroyed,
            `Weather ${weatherCode} did not draw`);
    }

    const [effect] = effects();
    const renderer = effect._scene;
    show({weatherCode: 0, windSpeed: 12, windDirection: 250});
    let developed = 0;
    const paint = renderer.addPasses;
    renderer.addPasses = function (...args) {
        const changed = paint.apply(this, args);
        developed += changed;
        return changed;
    };
    // The last weather eases out first, which takes longer on a slow computer.
    let still = false, before = 0;
    for (let i = 0; i < 60 && !still; i++) {
        developed = 0;
        before = atmosphere._motion.seconds;
        await wait(400);
        still = developed === 0;
    }
    expect(atmosphere._motion.seconds > before, 'The weather did not move');
    expect(still && effect._pyramidValid, 'Moving clouds redrew the picture itself');
    delete renderer.addPasses;

    atmosphere.setView({prompt: 1});
    await wait(60);
    const frozen = atmosphere._motion.seconds;
    await wait(200);
    expect(atmosphere._motion.seconds === frozen, 'The weather kept moving behind the prompt');
    atmosphere.setView({prompt: 0});
    await wait(100);
    expect(atmosphere._motion.seconds > frozen, 'The weather did not resume');

    animations.set_boolean('enable-animations', false);
    await wait(60);
    expect(scenes()[0] && !atmosphere._loop.running, 'Reduced motion did not leave a still scene');
    settings.set_boolean('weather-grading', false);
    await wait(60);
    expect(Object.values(renderer._scene.develop).every(Number.isFinite) && renderer._scene.develop.gloom === 0,
        'Not adjusting the wallpaper still changed it');
    settings.reset('weather-grading');
    show(null);
    expect(!atmosphere._destroyed, 'An expired forecast broke the weather');
    expect(scenes().every(s => !s) && !dialog._lssClock._destroyed, 'An expired forecast left weather running');
    show({weatherCode: 73});
    settings.set_boolean('weather-atmosphere', false);
    expect(scenes().every(s => !s) && !atmosphere._loop, 'Turning the weather off left it running');
    settings.reset('weather-atmosphere');

    // A fault in the weather must never reach the lock screen around it.
    animations.set_boolean('enable-animations', true);
    show({weatherCode: 73});
    await wait(200);
    atmosphere._textures = () => {
        throw new Error('made up by the test');
    };
    await wait(200);
    expect(atmosphere._destroyed && scenes().every(s => !s), 'Broken weather was not put away');
    customizer._applyBackgroundEffectsTo(dialog);
    settings.reset('wallpaper-monitor-1');
    await wait(100);
    animations.set_boolean('enable-animations', false);
    show(saved);
}

// Lock and unlock through Shell's own shield, as it does after a password.
async function checkRealUnlock(extension, wait, expect) {
    const animations = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const transitions = extension._customizer._transitions;
    const shield = new ScreenShield();
    const until = async (condition, message) => {
        for (let i = 0; i < 150 && !condition(); i++)
            await wait(20);
        expect(condition(), message);
    };
    animations.set_boolean('enable-animations', true);
    shield.lock(false);
    await wait(300);
    expect(shield._dialog && shield.actor.visible && Main.sessionMode.currentMode === 'unlock-dialog',
        'The shield did not lock');

    // A lock that comes while the last one opens keeps everything it needs.
    const {_dialog: held} = shield;
    held._showPrompt();
    await wait(900);
    const answered = held._authPrompt;
    expect(answered && held._activePage === held._promptBox, 'The password prompt did not open');
    const id = shield.connect('wake-up-screen', () => {
        shield.disconnect(id);
        shield.activate(false);
    });
    shield.deactivate(false);
    await wait(1500);
    expect(shield._dialog === held && shield.actor.visible && shield._grab && shield.active,
        'An unlock opened the lock that came after it');
    expect(!held._authPrompt && held._activePage === held._clock && held._clock.visible,
        'The next lock kept a password prompt that was already answered');
    held._showPrompt();
    await wait(900);
    expect(held._authPrompt && held._authPrompt !== answered && held._promptBox.visible,
        'The next lock did not ask for the password');

    // The same while the desktop is already on its way in.
    for (const animate of [false, true]) {
        const used = held._authPrompt;
        used.verificationStatus = AuthPromptStatus.VERIFICATION_SUCCEEDED;
        shield.deactivate(false);
        await until(() => transitions._flight || !shield._dialog, 'The unlock did not start');
        shield.lock(animate);
        await wait(1500);
        expect(shield._dialog === held && shield.actor.visible && shield._grab && shield.active &&
            !transitions._flight && Main.sessionMode.currentMode === 'unlock-dialog',
        'An unlock animation opened the lock that came after it');
        expect(!held._authPrompt && held._activePage === held._clock && held._clock.visible &&
            held._clock.opacity === 255, 'A lock during the unlock animation kept the used password prompt');
        held._showPrompt();
        await wait(900);
        expect(held._authPrompt && held._authPrompt !== used && held._promptBox.opacity === 255,
            'A lock during the unlock animation did not ask for the password');
    }

    shield.deactivate(false);
    await until(() => transitions._flight || !shield._dialog, 'The unlock did not start');
    expect(transitions._flight, 'A password unlock did not play the chosen animation');
    await until(() => !shield._dialog, 'The unlock did not finish');
    expect(!shield.active && !shield.locked && !shield._grab && !shield.actor.visible &&
        !transitions._flight && Main.sessionMode.currentMode === 'user', 'The unlock left something behind');

    animations.set_boolean('enable-animations', false);
    shield.lock(false);
    await wait(300);
    expect(shield._grab && shield._dialog && shield.active, 'The next lock did not take the keyboard');
    shield.deactivate(false);
    await until(() => !shield._dialog, 'The unlock did not finish with reduced motion');
    expect(!transitions._flight && !shield.active && Main.sessionMode.currentMode === 'user',
        'Reduced motion did not leave the unlock to Shell');
}

// Drive the clock, chooser and prompt with real key events.
async function checkProfileFlow(dialog, wait, expect) {
    const seat = Clutter.get_default_backend().get_default_seat();
    const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const press = async key => {
        for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
            keyboard.notify_keyval(GLib.get_monotonic_time(), key, state);
        await wait(900);
    };
    const back = async () => {
        dialog._showClock();
        await wait(900);
        expect(dialog._activePage === dialog._clock && dialog._clock.visible &&
            dialog._clock.opacity === 255 && !dialog._lssChooser, 'The clock did not come back');
    };
    const manager = dialog._userManager;
    dialog.open();
    dialog.grab_key_focus();

    dialog._otherUserButton.visible = false;
    await press(Clutter.KEY_Return);
    expect(!dialog._lssChooser && dialog._activePage === dialog._promptBox,
        'One profile did not go straight to the password');
    await back();

    const other = AccountsService.UserManager.get_default().get_user('nobody');
    other.get_user_name = () => 'guest';
    other.is_system_account = () => false;
    Object.defineProperty(other, 'locked', {value: false});
    dialog._userManager = {list_users: () => [other, dialog._user]};
    dialog._otherUserButton.visible = true;
    await press(Clutter.KEY_Return);
    const chooser = dialog._lssChooser;
    expect(chooser?.get_n_children() === 2 && chooser.opacity === 255, 'Enter did not open the chooser');
    expect(dialog._clock.opacity === 0 && !dialog._authPrompt, 'The chooser shared the screen');
    expect(global.stage.key_focus === chooser.get_first_child(), 'Your own profile was not focused');
    expect(!dialog._swipeTracker.enabled && dialog._activePage === chooser,
        'A swipe could open the password under the chooser');
    await press(Clutter.KEY_Right);
    expect(global.stage.key_focus === chooser.get_last_child(),
        `Arrow keys did not move between profiles (focus ${global.stage.key_focus}, page ${dialog._activePage}, chooser ${dialog._lssChooser === chooser})`);
    await press(Clutter.KEY_Escape);
    expect(dialog._activePage === dialog._clock && dialog._clock.opacity === 255 && !dialog._lssChooser,
        'Escape did not return to the clock');
    expect(dialog._swipeTracker.enabled, 'Swiping stayed off after the chooser');
    const login = new Gio.Settings({schema_id: 'org.gnome.login-screen'});
    login.set_boolean('disable-user-list', true);
    await press(Clutter.KEY_Return);
    expect(!dialog._lssChooser && dialog._activePage === dialog._promptBox,
        'The chooser listed profiles that the sign-in screen hides');
    login.reset('disable-user-list');
    await back();
    await press(Clutter.KEY_Return);
    await press(Clutter.KEY_Return);
    expect(!dialog._lssChooser && dialog._activePage === dialog._promptBox && dialog._promptBox.visible,
        'Choosing yourself did not open the password');
    await back();
    await press(Clutter.KEY_a);
    expect(!dialog._lssChooser && dialog._activePage === dialog._promptBox,
        'Typing opened the chooser instead of the password');
    await back();

    dialog._userManager = manager;
    dialog._updateUserSwitchVisibility();
    dialog.popModal();
}

export async function exercise(extension, {wait, expect, phase}) {
    expect(extension._customizer, 'LockScreenCustomizer did not initialise');
    originalInit = extension._customizer._origInit;
    originalBackground = extension._customizer._origCreateBackground;
    originalShowPrompt = extension._customizer._transitions?._origShowPrompt;
    originalContinueDeactivate = extension._customizer._transitions?._origContinueDeactivate;

    expect(UnlockDialog.prototype._init !== originalInit, 'Enabling did not patch UnlockDialog._init');
    expect(UnlockDialog.prototype._showPrompt !== originalShowPrompt, 'Enabling did not patch UnlockDialog._showPrompt');

    dialog = new UnlockDialog(Main.uiGroup);
    dialog.show();
    await wait(500);
    expect(dialog._lssCustomized && dialog._lssClock?.get_parent(), 'The real UnlockDialog did not load the custom clock');
    expect(dialog._lssAvatarWrap?.visible === false, 'The profile picture shows on the clock screen by default');
    if (phase === 'initial')
        await checkProfileFlow(dialog, wait, expect);
    extension._settings.set_boolean('lock-screen-avatar', true);
    await wait(100);
    expect(dialog._lssAvatarWrap?.get_parent() && dialog._lssAvatarWrap.visible, 'The real UnlockDialog did not attach the resting profile picture badge');
    expect(dialog._lssAtmosphere, 'The real UnlockDialog did not attach its atmosphere');
    expect(extension._customizer._liveDialogs.has(dialog), 'The dialog was not registered for lifecycle cleanup');
    expect(dialog._notificationsBox?.visible === false, 'Lock-screen notificationsBox was not hidden by default');
    let blur = dialog._backgroundGroup?.get_first_child?.()?.get_effect?.('blur');
    expect(blur && blur._failed === false, 'Pyramid LockBlurEffect did not stay active without fallback');
    expect(blur._pyramidValid === true, 'LockBlurEffect did not paint and cache its downsample pyramid');

    // A deterministic weather row, offline and confined to this test profile.
    const settings = extension._settings;
    extension._customizer._weatherService.setActive(false);
    settings.set_double('weather-latitude', 20);
    settings.set_double('weather-longitude', 10);
    settings.set_boolean('weather-enabled', true);
    const customizer = extension._customizer;
    // Complete an offline request with a second refresh pending. Only
    // a still-active client with weather enabled may start another one.
    const Service = customizer._weatherService.constructor;
    for (const action of ['disable', 'close', 'destroy', 'continue']) {
        const client = new Service(settings);
        let release;
        let count = 0;
        client._fetch = async () => {
            if (++count === 1)
                await new Promise(resolve => { release = resolve; });
        };
        client.setActive(true);
        client.requestRefresh();
        expect(count === 1 && client._dirty, 'Refresh did not queue behind the first request');
        if (action === 'disable')
            settings.set_boolean('weather-enabled', false);
        else if (action === 'close')
            client.setActive(false);
        else if (action === 'destroy')
            client.destroy();
        release();
        await wait(20);
        expect(count === (action === 'continue' ? 2 : 1) && !client._inFlight && !client._dirty,
            `Unexpected weather retry after ${action}`);
        if (action !== 'destroy')
            client.destroy();
        settings.set_boolean('weather-enabled', true);
    }
    if (phase === 'initial') {
        await checkOrdinaryWallpaper(extension, dialog, wait, expect);
        await checkWeather(extension, dialog, wait, expect);
        // The test changed the wallpaper, which builds it anew.
        blur = dialog._backgroundGroup.get_first_child().get_effect('blur');
    }
    const beforeWeather = customizer._lastPayload;
    const dim = settings.get_int('wallpaper-dim-percent');
    const radius = settings.get_int('wallpaper-blur-radius');
    settings.set_boolean('weather-atmosphere', true);
    settings.set_boolean('weather-grading', true);
    customizer._lastPayload = {weatherCode: 95, isDay: true};
    const assertNeutral = () => {
        customizer._applyBackgroundEffectsTo(dialog);
        const sf = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
        expect(blur.radius === radius * sf, 'Disabled weather changed the wallpaper blur');
        expect(Math.abs(blur.brightness - (100 - dim) / 100) < .001,
            'Disabled weather changed wallpaper brightness');
    };
    settings.set_boolean('weather-enabled', false);
    assertNeutral();
    settings.set_boolean('weather-enabled', true);
    settings.set_boolean('weather-atmosphere', false);
    assertNeutral();
    customizer._lastPayload = beforeWeather;
    settings.reset('weather-atmosphere');
    settings.reset('weather-grading');
    settings.set_int('weather-font-size', 64);
    settings.set_int('weather-icon-size', 30);
    const weather = dialog._lssWeather;
    weather._renderPayload({temperature: 64, tempUnit: '°F', weatherCode: 2,
        isDay: true, tempMax: 70, tempMin: 40});
    const dial = dialog._lssClock._dial;
    const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    expect(dial.diameter === Math.max(96, Math.round(
        Main.layoutManager.primaryMonitor.height / St.ThemeContext.get_for_stage(global.stage).scaleFactor * .1458)),
    'Default dial does not use the compact size');
    expect(dial.face === 'crystal' && dial.numbers, 'Missing default Crystal numerals');
    expect(!dial._sweep.is_playing(), 'Seconds animation ignored reduced motion');
    expect(weather.visible && !weather._labelLabel.text.includes('H:'),
        'Analog weather did not use the compact forecast');
    await wait(180);
    const date = dialog._lssClock._date;
    const [, dateTop] = date.get_transformed_position();
    const [, top] = dial.get_transformed_position();
    const [, row] = weather.get_transformed_position();
    const [, bottom] = dialog._lssAvatarFace.get_transformed_position();
    const monitor = Main.layoutManager.primaryMonitor;
    const sf = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
    const gap = (ratio, lo, hi) =>
        Math.min(hi, Math.max(lo, Math.round(monitor.height / sf * ratio))) * sf;
    expect(top + dial.height / 2 < monitor.y + monitor.height / 2,
        'Dial centre is too low');
    expect(top - dateTop - date.height >= gap(.025, 16, 72) - 1 &&
        bottom - row - weather.height >= gap(.07, 40, 192) - 1,
    'Date or portrait gap collapsed');
    expect(top > 0 && row >= top + dial.height - 1 && bottom >= row + weather.height - 1 &&
        bottom + dialog._lssAvatarFace.height < Main.layoutManager.primaryMonitor.height,
        'Clock, weather and portrait do not fit in the monitor');
    settings.set_boolean('crystal-show-numbers', false);
    expect(!dial.numbers, 'Crystal numbers did not turn off');
    settings.set_string('clock-face', 'orbit');
    expect(!dial.numbers && !dial._layers.glint.visible, 'Orbit drew a Crystal layer');
    settings.set_boolean('orbit-show-numbers', true);
    await wait(160);
    expect(dial.numbers, 'Orbit numbers did not turn on');
    settings.set_string('clock-face', 'digital');
    await wait(80);
    expect(!dial.visible && dialog._clock.translation_y === 0, 'Digital layout was not restored');
    settings.set_string('clock-face', 'crystal');
    expect(!dial.numbers && dial._layers.glint.visible, 'Face preferences leaked into Crystal');
    settings.reset('crystal-show-numbers');
    settings.reset('orbit-show-numbers');
    desktop.set_boolean('enable-animations', true);
    await wait(150);
    const angle = dial._layers.second.rotation_angle_z;
    await wait(220);
    expect(dial._sweep.is_playing() && angle !== dial._layers.second.rotation_angle_z,
        'No compositor-driven sweep');
    settings.set_boolean('clock-show-seconds', false);
    expect(!dial._sweep.is_playing() && !dial._layers.second.visible, 'Hidden seconds kept running');
    settings.reset('clock-show-seconds');
    desktop.set_boolean('enable-animations', false);
    await wait(150);

    // Exercise Clock + Avatar -> Password prompt transition and verify non-overlapping
    // clock exit, hero avatar handoff, and backdrop focus-pull.
    const radiusBefore = blur.radius;
    const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
    const face = dialog._lssAvatarFace;
    const [x, y] = face.get_transformed_position();
    expect(face.width === 104 * scaleFactor, 'Resting portrait has the wrong size');
    dialog._ensureAuthPrompt();
    dialog._setTransitionProgress(0.002);
    await wait(100);
    const avatar = dialog._authPrompt._userWell.get_child()._avatar;
    const [ax, ay] = avatar.get_transformed_position();
    const [aw] = avatar.get_transformed_size();
    expect(Math.abs(x - ax) < 2 && Math.abs(y - ay) < 2 && Math.abs(aw - face.width) < 2,
        'Profile picture jumped at the first visible prompt frame');
    dialog._setTransitionProgress(0.35);
    await wait(80);
    expect(dialog._lssClock.opacity === 0, 'Clock did not fully clear by p=0.35 before password prompt content');
    expect(dialog._lssAvatarWrap.opacity === 0, 'Resting avatar badge did not hand off cleanly to AuthPrompt avatar');

    dialog._setTransitionProgress(1);
    await wait(150);
    expect(dialog._promptBox.visible, 'Password prompt did not become visible at progress=1');
    expect(avatar.width === 208 * scaleFactor && avatar.scale_x === 1, 'Prompt portrait did not settle');
    for (const actor of [dialog._promptBox, dialog._authPrompt._mainBox]) {
        expect(actor.scale_x === 1 && actor.scale_y === 1 && actor.translation_y === 0,
            'Prompt content did not settle at native size');
    }
    expect(blur.radius >= radiusBefore, 'Prompt backdrop focus-pull did not preserve/deepen blur');
    expect(blur._pyramidValid === true, 'Prompt blur radius change unexpectedly invalidated the cached downsample pyramid');
    expect(!dial._sweep.is_playing(), 'Dial still animated under the prompt');
    if (phase === 'initial') {
        const {startFlight} = await import(extension.dir.get_uri() + '/desktopFlight.js');
        const {UNLOCK_STYLES} = await import(extension.dir.get_uri() + '/transitionMath.js');
        const monCount = Main.layoutManager.monitors.length;
        for (const style of UNLOCK_STYLES) {
            const count = dialog.get_n_children();
            let landings = 0;
            const flight = startFlight(dialog, dialog, style, 260, () => landings++);
            expect(flight.laneCount === monCount,
                `${style} created ${flight.laneCount} lanes for ${monCount} monitor(s)`);
            const viewport = dialog._backgroundGroup.get_next_sibling();
            const plane = viewport.get_first_child();
            expect(Main.layoutManager._backgroundGroup.contains(plane.get_first_child().source),
                'Flight did not use the desktop window group');
            await wait(520);
            expect(landings === 1 && flight.frames >= 3 && dialog.get_n_children() === count &&
                dialog.opacity === 255 && dialog._promptBox.scale_x === 1,
                `${style} did not animate (${flight.frames} frames, landings=${landings}) and clean up`);
            flight.finish();
            const interrupted = startFlight(dialog, dialog, style, 300, () => landings++);
            await wait(40);
            interrupted.cancel();
            expect(landings === 1 && dialog.get_n_children() === count,
                `Interrupting ${style} left a clone or finished a stale unlock`);
        }

        // Verify prompt pivot/transform restoration on cancel.
        dialog._promptBox.set_pivot_point(0.25, 0.75);
        const pivotCheck = startFlight(dialog, dialog, 'dive', 300, () => {});
        await wait(50);
        pivotCheck.cancel();
        const [px, py] = dialog._promptBox.get_pivot_point();
        expect(Math.abs(px - 0.25) < 0.01 && Math.abs(py - 0.75) < 0.01,
            `Flight cancel did not restore prompt pivot (${px}, ${py})`);
        dialog._promptBox.set_pivot_point(0.5, 0.5);

        // Verify snapshot failure injection never exposes raw full-opacity clones
        // at t=0 and still lands cleanly via controlled actor fallback.
        const countBeforeFail = dialog.get_n_children();
        let failLandings = 0;
        const failFlight = startFlight(dialog, dialog, 'dive', 220, () => failLandings++);
        const failVp = dialog._backgroundGroup.get_next_sibling();
        const failPlane = failVp.get_first_child();
        const failFx = failPlane._lssTransitionEffect;
        expect(Boolean(failFx), 'Expected DesktopTransitionEffect on lane plane');
        failFx._ensureTarget = () => {
            throw new Error('injected snapshot failure');
        };
        failPlane.queue_redraw();
        await wait(40);
        expect(failFx.failed === true, 'Injected snapshot error did not mark effect failed');
        if (failFx.allowActorFallback) {
            expect(failPlane.opacity < 255,
                `Fallback enabled at raw opacity ${failPlane.opacity} before animation settled`);
        }
        await wait(420);
        expect(failLandings === 1 && dialog.get_n_children() === countBeforeFail,
            `Failed-snapshot flight did not complete cleanly (landings=${failLandings})`);
    }
    dialog._setTransitionProgress(0);
    await wait(100);
    settings.reset('weather-latitude');
    settings.reset('weather-longitude');
    settings.reset('weather-enabled');
    settings.reset('weather-font-size');
    settings.reset('weather-icon-size');
    expect(dialog._lssAvatarWrap.opacity === 255, 'Resting avatar badge did not return cleanly at progress=0');
    settings.reset('lock-screen-avatar');

    if (phase === 'initial')
        await checkRealUnlock(extension, wait, expect);
    if (phase === 'reenabled') {
        await checkBlurLifecycle(blur.constructor, wait, expect);
        dialog.destroy();
        dialog = null;
    }
}

export async function disabled({expect}) {
    expect(UnlockDialog.prototype._init === originalInit, 'Disabling did not restore the upstream dialog constructor');
    expect(UnlockDialog.prototype._createBackground === originalBackground, 'Disabling did not restore the upstream background method');
    expect(UnlockDialog.prototype._showPrompt === originalShowPrompt, 'Disabling did not restore the upstream prompt transition');
    if (originalContinueDeactivate && Main.screenShield) {
        expect(
            Object.getPrototypeOf(Main.screenShield)._continueDeactivate === originalContinueDeactivate,
            'Disabling did not restore ScreenShield._continueDeactivate'
        );
    }
    expect(!dialog._lssCustomized && !dialog._lssClock && !dialog._lssBrand && !dialog._lssAvatarWrap, 'Disabling did not remove widgets from the live dialog');
    expect(!dialog._promptBox.has_style_class_name('lss-prompt-styled'), 'Disabling did not remove prompt style class');
    expect(!dialog._notificationsBox?._lssPatched, 'Disabling did not restore notificationsBox hooks');
    if (dialog._authPrompt) {
        expect(!dialog._authPrompt._lssEnhanced, 'Disabling did not clear AuthPrompt enhanced flag');
        for (const fn of ['setUser', 'startSpinning', 'stopSpinning', '_onVerificationFailed']) {
            expect(!Object.prototype.hasOwnProperty.call(dialog._authPrompt, fn),
                `Disabling left own-property override ${fn} on AuthPrompt`);
        }
        expect(!dialog._authPrompt._lssSavedMethods && !dialog._authPrompt._lssEntrySignals,
            'Disabling left AuthPrompt tracking state behind');
    }
    expect(!Main.messageTray?._bannerBlocked, 'Disabling left MessageTray banners blocked');
    dialog.destroy();
    dialog = null;
}

async function checkBlurLifecycle(Effect, wait, expect) {
    const widget = new St.Widget({width: 160, height: 120, style: 'background-color: #435566;'});
    Main.uiGroup.add_child(widget);
    const blur = new Effect({name: 'blur'});
    widget.add_effect_with_name('blur', blur);
    const until = async condition => {
        for (let i = 0; i < 60 && !condition(); i++)
            await wait(50);
        return condition();
    };
    try {
        const neutral = {radius: 0, zoom: 1, brightness: 1};
        for (const order of ['rzb', 'rbz', 'zrb', 'zbr', 'brz', 'bzr']) {
            blur.set({radius: 43, zoom: 1.03, brightness: 0.8});
            expect(await until(() => blur._pyramidValid), 'No pyramid before reset');
            for (const [index, key] of [...order].entries()) {
                const name = {r: 'radius', z: 'zoom', b: 'brightness'}[key];
                blur[name] = neutral[name];
                expect((blur._downTargets.length === 0) === (index === 2), 'Incorrect release: ' + order);
            }
            expect(!blur._upTargets.length && !blur._outputPipeline, 'Neutral retained resources');
        }

        const ensure = blur._ensureTargets.bind(blur);
        let calls = 0;
        blur._ensureTargets = (...args) => {
            if (++calls === 1)
                throw new Error('test transient failure');
            ensure(...args);
        };
        blur.radius = 32;
        expect(await until(() => blur._pyramidValid && calls >= 2), 'Transient error did not recover');
        expect(widget.get_effect('blur') === blur, 'Transient error replaced the renderer');

        calls = 0;
        blur._ensureTargets = () => {
            calls++;
            throw new Error('test persistent failure');
        };
        blur.set({radius: 38, brightness: 0.72});
        expect(await until(() => widget.get_effect('blur') instanceof Shell.BlurEffect), 'No Shell fallback');
        const stock = widget.get_effect('blur');
        expect(calls === 2 && stock.radius === 38 && Math.abs(stock.brightness - 0.72) < 0.001,
            'Fallback lost visual state or retried too often');
        expect(!blur._downTargets.length && !blur._recoveryId, 'Failed renderer retained resources');

        widget.remove_effect(stock);
        const detached = new Effect({name: 'blur'});
        widget.add_effect_with_name('blur', detached);
        detached._recover(widget);
        widget.remove_effect(detached);
        widget.add_effect_with_name('blur', stock);
        await wait(100);
        expect(!detached._recoveryId && widget.get_effect('blur') === stock, 'Recovery survived detach');
    } finally {
        widget.destroy();
    }
}
