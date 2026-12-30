// The lock screen's clock, weather and wallpapers on the login screen.
//
// Presentation only. GNOME owns account selection, session choices, input,
// authentication and the handoff to the selected session. With one account and
// no portrait at rest, a click or key anywhere presses that account's button.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    GreeterWeather, SCENE, displaySettings, lightAt, readAppearance, watchAppearance, watchFile,
} from './appearance.js';
import {
    BASE_DURATIONS, LockClockWidget, UNLOCK_STYLES, WeatherWidget, addBrandMark, clusterTop, flightState,
    promptTransitionState, scaleDuration,
} from './suite.js';

export default class LoginScreen extends Extension {
    enable() {
        if (!Main.sessionMode.isGreeter)
            return;
        this._group = Main.screenShield?._lockDialogGroup;
        if (!this._group)
            return;
        this._group.connectObject('child-added', () => this._schedule(), this);
        this._schedule();
    }

    _schedule() {
        if (this._idle || this._dialog)
            return;
        // LoginDialog adds itself to the group partway through construction.
        this._idle = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idle = 0;
            const d = Main.screenShield?._dialog;
            if (!d?._userSelectionBox || !d._userList?._box || !d._logoBin)
                return;
            try {
                this._attach(d);
            } catch (error) {
                this._detach();
                console.error(`[lock-screen-suite-login] no clock: ${error}\n${error.stack}`);
            }
        });
    }

    _applyAppearance(data) {
        // Replace only our noninteractive header. Keep GNOME's chooser,
        // focus and prompt intact when the desktop publishes preferences.
        const previous = this._header;
        const settings = displaySettings(data);
        this._header = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, style_class: 'lss-greeter-header',
            x_align: Clutter.ActorAlign.CENTER, reactive: false,
        });
        const service = new GreeterWeather(data.weather);
        this._portrait = settings.get_boolean('lock-screen-avatar');
        this._clock = new LockClockWidget(settings, service.hasPlace());
        if (this._portrait)
            this._clock.bindPortraitSpacing(this._header, 28, true);
        this._clock._dial.lightAt = date => lightAt(data.light, date);
        this._header.add_child(this._clock);
        this._clock._dial.update(new Date());
        this._weather = new WeatherWidget({settings, service});
        this._header.add_child(this._weather);
        const box = this._dialog._userSelectionBox;
        box.insert_child_at_index(this._header, 0);
        previous?.destroy();
        this._speed = ['snappy', 'smooth', 'relaxed'].includes(data.display?.['animation-speed'])
            ? data.display['animation-speed'] : 'smooth';
        const style = data.display?.['unlock-animation-style'];
        this._flightStyle = UNLOCK_STYLES.includes(style) ? style : null;
        const date = Main.panel.statusArea.dateMenu?.container;
        if (this._clock.visible && date?.visible) {
            this._panelDate = date;
            date.hide();
        } else if (!this._clock.visible && this._panelDate) {
            this._panelDate.show();
            this._panelDate = null;
        }
        if (this._solo)
            this._syncPortrait();
        this._sceneOptions = {settings, data, service, speed: this._speed};
        this._loadScene();
    }

    // Loaded apart from the clock, so that a fault in it cannot take the clock along.
    async _loadScene() {
        const dialog = this._dialog, round = this._round = (this._round ?? 0) + 1;
        try {
            const {GreeterScene} = await import('./scene.js');
            if (this._dialog !== dialog || this._round !== round)
                return;
            this._scene?.destroy();
            this._scene = null;
            this._scene = new GreeterScene({group: this._group, dialog, clock: () => this._clock, ...this._sceneOptions});
            this._scene.showPrompt(dialog._authPrompt?.visible);
        } catch (error) {
            console.error(`[lock-screen-suite-login] no wallpapers: ${error}\n${error.stack}`);
        }
    }

    // One account and no portrait: the hint takes its place on GNOME's own button.
    get _hinting() {
        return Boolean(this._solo && this._hint);
    }

    _signIn() {
        if (this._hinting && this._dialog._userSelectionBox.visible && !this._dialog._authPrompt?.visible)
            this._solo.emit('activate');
    }

    _attach(d) {
        this._dialog = d;
        const box = d._userSelectionBox;
        this._applyAppearance(readAppearance());
        this._stopWatching = watchAppearance(data => {
            if (this._dialog && !d._authPrompt?.visible)
                this._applyAppearance(data);
            else
                this._pending = data;
        });
        // Other photos, or none any more.
        this._stopScene = watchFile(`${SCENE}/scene.json`, () => this._loadScene());
        box.add_style_class_name('lss-login');
        const list = d._userList._box;
        list.connectObject('child-added', () => this._syncPortrait(),
            'child-removed', () => this._syncPortrait(), this);
        this._syncPortrait();

        this._mark = addBrandMark(this._group, d._settings.get_string('logo'));
        if (this._mark && d._logoBin.visible) {
            d._logoBin.hide();
            this._hidLogo = true;
        }
        this._click = new Clutter.ClickGesture();
        this._click.connect('recognize', () => this._signIn());
        this._group.add_action(this._click);
        // The group, not the dialog: only reactive actors are offered the keys a button leaves over.
        this._group.connectObject('key-press-event', (_actor, event) => {
            const held = event.get_state() & (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK);
            if (!held && Clutter.keysym_to_unicode(event.get_key_symbol()) > 32)
                this._signIn();
            return Clutter.EVENT_PROPAGATE;
        }, this._click);
        Main.layoutManager.connectObject('monitors-changed', () => this._loadScene(), this);
        d._authPrompt?.add_style_class_name('lss-prompt-styled');
        d._authPrompt?.connectObject('notify::allocation', () => this._placePrompt(),
            'notify::visible', () => this._promptVisibility(), this);
        // GNOME opens the scroll view even if there is no banner.
        d._bannerView?.connectObject('notify::visible', () => this._placePrompt(), this);
        d._bannerLabel?.connectObject('notify::visible', () => this._placePrompt(),
            'notify::text', () => this._placePrompt(), this);
        d.connectObject('notify::opacity', () => {
            if (this._mark)
                this._mark.opacity = d.opacity;
            if (this._flightStyle)
                this._placePrompt();
        }, this);
        box.connectObject('notify::visible', () => {
            if (box.visible && this._pending) {
                this._applyAppearance(this._pending);
                this._pending = null;
            }
            if (this._solo)
                this._solo.opacity = box.visible ? 255 : 0;
        }, this);
        d.connectObject('destroy', () => this._detach(true), this);
        box.connectObject('notify::allocation', () => this._position(), this);
        d.connectObject('notify::allocation', () => this._position(), this);
        this._position();
    }

    _syncPortrait() {
        const d = this._dialog;
        const rows = d._userList._box.get_children();
        const widget = rows.length === 1 ? rows[0]._userWidget : null;
        this._stopPortrait?.();
        if (this._solo && rows.includes(this._solo))
            this._restoreRow();
        this._solo = this._hint = null;
        d._userSelectionBox.remove_style_class_name('lss-hint');
        const compact = Boolean(widget?._avatar && widget?._label);
        if (compact) {
            this._solo = rows[0];
            this._savedName = this._solo.accessible_name;
            this._solo.accessible_name = this._solo.user.get_real_name() ||
                this._solo.user.get_user_name();
            widget.x_align = Clutter.ActorAlign.CENTER;
            widget._label.hide();
            d._userSelectionBox.add_style_class_name('lss-solo');
            if (!this._portrait) {
                widget.hide();
                this._hint = new St.Label({
                    style_class: 'lss-hint-label', text: 'Click or press a key to sign in',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._solo.child.insert_child_at_index(this._hint, 0);
                d._userSelectionBox.add_style_class_name('lss-hint');
            }
        } else {
            d._userSelectionBox.remove_style_class_name('lss-solo');
        }
        this._position();
    }

    _restoreRow() {
        this._solo.opacity = 255;
        this._solo.accessible_name = this._savedName;
        this._solo._userWidget.x_align = Clutter.ActorAlign.START;
        this._solo._userWidget._label.show();
        this._solo._userWidget.show();
        this._hint?.destroy();
        this._hint = null;
        this._dialog._userSelectionBox.remove_style_class_name('lss-hint');
    }

    _position() {
        const d = this._dialog;
        const box = d._userSelectionBox;
        const alt = d._notListedButton;
        if (!alt || !box.has_allocation() || !d.has_allocation())
            return;
        // Align the date-to-portrait group with the lock screen. Keep
        // the native alternate-account button reachable in the lower left.
        const compact = this._solo && d.height > 595 && alt.visible;
        const shadow = 48 * St.ThemeContext.get_for_stage(global.stage).scaleFactor;
        const height = this._hinting ? d._userList.y + d._userList.height : alt.y - shadow;
        const top = this._clock.analog ? clusterTop(d.height, height) : (d.height - height) / 2;
        box.translation_y = compact ? Math.round(top - box.y) : 0;
        alt.translation_x = compact ? Math.round(24 - box.x - alt.x) : 0;
        alt.translation_y = compact
            ? Math.round(d.height - 24 - alt.height - alt.y - box.y - box.translation_y) : 0;
    }

    _placePrompt() {
        const d = this._dialog;
        const prompt = d._authPrompt;
        // UnlockDialog starts its portrait at one third of the display.
        // Preserve GNOME's placement for banners and short screens.
        if (!prompt?.visible || !prompt.has_allocation())
            return;
        const top = Math.floor(d.height / 3);
        const room = top + prompt.height + 110 < d.height;
        const banner = d._bannerView?.visible && d._bannerLabel?.visible && d._bannerLabel.text?.trim();
        const offset = this._solo && room && !banner &&
            prompt._userWell?.get_child()?._user ? top - prompt.y : 0;
        // Follow the greeter's existing exit fade. This is a visual transform
        // only and never waits for or initiates a session change.
        if (this._flightStyle && d.opacity < 255 && St.Settings.get().enable_animations) {
            this._oldPivot ??= prompt.get_pivot_point();
            prompt.set_pivot_point(.5, .5);
            const t = .32 * (1 - Math.sqrt(d.opacity / 255));
            const state = flightState(t, this._flightStyle);
            prompt.set({translation_y: offset + d.height * state.promptOffset,
                scale_x: state.promptScale, scale_y: state.promptScale});
        } else {
            this._restorePrompt();
            prompt.translation_y = offset;
        }
    }

    _restorePrompt() {
        if (!this._oldPivot)
            return;
        const prompt = this._dialog._authPrompt;
        prompt.set_pivot_point(...this._oldPivot);
        prompt.set_scale(1, 1);
        this._oldPivot = null;
    }

    _promptVisibility() {
        this._stopPortrait?.();
        const d = this._dialog;
        const prompt = d._authPrompt;
        if (!prompt.visible)
            this._restorePrompt();
        this._scene?.showPrompt(prompt.visible);
        if (!prompt.visible || !this._solo || !St.Settings.get().enable_animations)
            return;
        const hero = !this._hinting;
        const origin = this._solo._userWidget._avatar;
        const widget = prompt._userWell?.get_child();
        if (!widget?._avatar || widget._user !== this._solo.user || hero && !origin.height)
            return;
        const avatar = widget._avatar;
        const label = widget._label;
        const input = prompt._mainBox;
        const sf = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
        const start = hero ? origin.get_transformed_position()[1] + origin.height / 2 : 0;
        const startSize = hero ? origin.height : 0;
        const duration = scaleDuration(BASE_DURATIONS.analogOpen, this._speed, true);
        const timeline = new Clutter.Timeline({actor: avatar, duration});
        const pivot = avatar.get_pivot_point();
        let distance;
        avatar.set_pivot_point(.5, .5);
        const finish = (destroying = false) => {
            if (!this._stopPortrait)
                return;
            this._stopPortrait = null;
            timeline.stop();
            avatar.disconnectObject(timeline);
            St.Settings.get().disconnectObject(timeline);
            if (!destroying) {
                avatar.set_pivot_point(...pivot);
                avatar.set({opacity: 255, scale_x: 1, scale_y: 1, translation_y: 0});
                label.set({opacity: 255, translation_y: 0});
            }
            input.set({opacity: 255, translation_y: 0});
        };
        this._stopPortrait = finish;
        avatar.connectObject('destroy', () => finish(true), timeline);
        St.Settings.get().connectObject('notify::enable-animations', () => finish(), timeline);
        timeline.connect('completed', () => finish());
        timeline.connect('new-frame', () => {
            if (!this._stopPortrait || !avatar.has_allocation() || !avatar.height)
                return;
            this._placePrompt();
            distance ??= start - avatar.get_transformed_position()[1] - avatar.height / 2;
            const state = promptTransitionState(timeline.get_progress(), sf, {
                analog: this._clock.analog, heroAvatar: hero, avatarDeltaY: distance,
                avatarStartScale: startSize / avatar.height,
            });
            avatar.set({opacity: state.avatarOpacity, scale_x: state.avatarScale, scale_y: state.avatarScale,
                translation_y: state.avatarTranslationY});
            label.set({opacity: state.nameOpacity, translation_y: state.nameTranslationY});
            input.set({opacity: state.inputOpacity, translation_y: state.inputTranslationY});
        });
        timeline.start();
    }

    _detach(destroying = false) {
        const d = this._dialog;
        if (!d)
            return;
        this._stopWatching?.();
        this._stopWatching = null;
        this._stopScene?.();
        this._stopScene = null;
        this._round++;
        this._scene?.destroy();
        this._scene = null;
        if (this._click) {
            this._group.disconnectObject(this._click);
            this._group.remove_action(this._click);
        }
        this._click = null;
        Main.layoutManager.disconnectObject(this);
        this._pending = null;
        this._stopPortrait?.(destroying);
        this._panelDate?.show();
        this._panelDate = null;
        this._mark?.destroy();
        this._mark = null;
        if (!destroying) {
            const box = d._userSelectionBox;
            d.disconnectObject(this);
            d._bannerView?.disconnectObject(this);
            d._bannerLabel?.disconnectObject(this);
            box.disconnectObject(this);
            d._userList._box.disconnectObject(this);
            if (this._solo)
                this._restoreRow();
            box.remove_style_class_name('lss-login');
            box.remove_style_class_name('lss-solo');
            box.translation_y = 0;
            d._notListedButton?.set_translation(0, 0, 0);
            if (d._authPrompt) {
                this._restorePrompt();
                d._authPrompt.disconnectObject(this);
                d._authPrompt.translation_y = 0;
                d._authPrompt.remove_style_class_name('lss-prompt-styled');
            }
            if (this._hidLogo)
                d._logoBin.show();
            this._header?.destroy();
        }
        this._oldPivot = null;
        this._hidLogo = false;
        this._hint = this._solo = this._header = this._weather = this._clock = this._dialog = null;
    }

    disable() {
        if (this._idle)
            GLib.source_remove(this._idle);
        this._idle = 0;
        this._group?.disconnectObject(this);
        this._detach();
        this._group = null;
    }
}
