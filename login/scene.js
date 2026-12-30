// The lock screen's wallpapers behind the account chooser: the same photos in
// the light and weather of the moment, until the password prompt opens. The lock
// screen's own code draws them, from the copies the session has published.
//
// The blurred wallpaper that Ubuntu draws from the setting in gdm/settings stays
// underneath. Whenever something here is missing or fails, that is what the
// login screen shows. It is also the picture the desktop session starts from, so
// the scene fades out with the dialog.
import Clutter from 'gi://Clutter';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {SCENE, readJson, skyAt} from './appearance.js';
import {
    Atmosphere, BASE_DURATIONS, SUITE, SceneLibrary, createLockBlurEffect, promptTransitionState, scaleDuration,
} from './suite.js';

const CLEAR = {weatherCode: 0};     // no recent forecast: the photo in the right light, without weather
const STYLES = {
    centered: 'CENTERED', scaled: 'SCALED', spanned: 'SPANNED', stretched: 'STRETCHED', wallpaper: 'WALLPAPER', zoom: 'ZOOM',
};
const placeOf = m => `${m.width}x${m.height}+${m.x}+${m.y}`;

// What each monitor shows: {picture, style, pack}, in the order of `monitors`.
function readScene(monitors) {
    const scene = readJson(`${SCENE}/scene.json`);
    if (scene?.format !== 1 || typeof scene.monitors !== 'object')
        return null;
    const places = Object.keys(scene.monitors ?? {});
    const views = monitors.map(m => {
        // One screen can have another scale here than in the session, but not another shape.
        const [width, height] = places[0]?.split(/[x+]/).map(Number) ?? [];
        const only = monitors.length === 1 && places.length === 1 && Math.abs(m.width / m.height - width / height) < 0.01;
        return scene.monitors[only ? places[0] : placeOf(m)];
    });
    const valid = views.every(view => /^picture-[0-9a-f]{16}\.jpg$/.test(view?.picture) &&
        Object.hasOwn(STYLES, view.style) && (view.pack === null || /^[0-9a-f]+$/.test(view.pack)));
    return valid ? {views, prepared: scene.prepared === true} : null;
}

const pictureOf = view => Gio.File.new_for_path(`${SCENE}/${view.picture}`);

// The prepared photos, by the monitor they are on instead of by the photo's path.
class PublishedPhotos extends SceneLibrary {
    constructor({views, prepared}) {
        super();
        this._prepared = prepared;
        this._found = views.map(({pack}) => {
            const folder = `${SCENE}/packs/${pack}`, meta = pack && readJson(`${folder}/meta.json`);
            return meta?.format === 1 && meta.kind === 'landscape' ? {folder, meta} : null;
        });
    }

    // As in the session: with prepared photos, a wallpaper that is not one shows no weather.
    get empty() {
        return !this._prepared;
    }

    find(index) {
        return this._found[index];
    }
}

export class GreeterScene {
    // clock() is the clock widget, which is replaced when its settings change.
    constructor({group, dialog, settings, data, service, speed, clock}) {
        this._dialog = dialog;
        this._settings = settings;
        this._speed = speed;
        this._prompt = 0;
        this._effects = [];
        this._monitors = Main.layoutManager.monitors;
        const scene = readScene(this._monitors);
        if (!scene)
            return;
        // Follows the dialog in and out; the layer inside waits for the pictures.
        this._actor = new Clutter.Actor({x_expand: true, y_expand: true, opacity: dialog.opacity});
        this._layer = new Clutter.Actor({opacity: 0});
        this._actor.add_child(this._layer);
        group.insert_child_at_index(this._actor, 0);
        dialog.connectObject('notify::opacity', () => this._actor?.set_opacity(dialog.opacity), this);
        // GNOME takes everything down after signing in, this included.
        this._actor.connect('destroy', () => this._actor && this.destroy(true));

        this._monitors.forEach(({x, y, width, height}, monitor) => {
            const view = scene.views[monitor];
            const effect = createLockBlurEffect();
            const backdrop = new St.Widget({x, y, width, height, clip_to_allocation: true, effect});
            backdrop.set_pivot_point(.5, .5);
            const picture = new Meta.BackgroundActor({meta_display: global.display, monitor});
            const background = new Meta.Background({meta_display: global.display});
            background.set_file(pictureOf(view), GDesktopEnums.BackgroundStyle[STYLES[view.style]]);
            picture.content.set({background});
            backdrop.add_child(picture);
            this._layer.add_child(backdrop);
            this._effects.push(effect);
        });
        if (skyAt(data.sky, new Date()))
            this._addWeather(scene, data.sky, service, clock);
        this._draw();

        const cache = Meta.BackgroundImageCache.get_default();
        this._images = [...new Set(scene.views.map(view => view.picture))].map(picture => {
            const image = cache.load(pictureOf({picture}));
            return {image, id: image.connect('loaded', () => this._appear())};
        });
        this._appear();
    }

    _addWeather(scene, sky, service, clock) {
        this._atmosphere = new Atmosphere({
            settings: this._settings,
            service: {hasPlace: () => true},
            payload: () => service.getCachedPayload() ?? CLEAR,
            monitors: this._monitors,
            backdrops: () => this._layer.get_children(),
            clockBoxFor: () => {
                const [x, y] = clock().get_transformed_position(), [width, height] = clock().get_transformed_size();
                return width > 40 && height > 20 ? {x, y, width, height} : null;
            },
            noise: Gio.File.new_for_path(`${SUITE}/noise.png`),
            library: new PublishedPhotos(scene),
            finder: {pathFor: index => index, fileFor: index => pictureOf(scene.views[index])},
            // The light, not the place it is made for: the login screen is not told where it is.
            light: now => skyAt(sky, now),
        });
    }

    _appear() {
        if (this._waitId || !this._images?.every(({image}) => image.is_loaded()))
            return;
        if (!this._images.every(({image}) => image.get_success())) {
            this.destroy();
            return;
        }
        // The blurred wallpaper stays until the photos are in the light of the moment,
        // instead of showing them by day first. A slow or broken one is not waited for.
        this._atmosphere?.sync();
        let left = 60;
        this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            const views = [...this._atmosphere?._views.values() ?? []];
            views.forEach(view => (view.shown = 1));
            if (--left > 0 && this._effects.filter(effect => effect._scene).length < views.length)
                return GLib.SOURCE_CONTINUE;
            this._waitId = 0;
            this._layer.ease({opacity: 255, duration: 600, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }

    // As _applyBackgroundEffectsTo() in the lock screen's lockScreen.js.
    _draw() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const focus = promptTransitionState(this._prompt, scale,
            {backdropFocus: this._settings.get_boolean('prompt-backdrop-focus')});
        const sharp = this._atmosphere?.prepared ?? false;
        const setting = this._settings.get_int('wallpaper-dim-percent');
        const base = sharp ? Math.min(90, Math.max(0, 100 - 100 * (100 - setting) / 65)) : setting;
        const brightness = (100 - Math.min(90, base + focus.backdropDimDelta)) / 100;
        const radius = Math.min(96, this._settings.get_int('wallpaper-blur-radius') + focus.backdropBlurDelta) *
            scale * (sharp ? this._prompt : 1);
        for (const effect of this._effects) {
            effect.set({radius, brightness});
            if ('zoom' in effect)
                effect.zoom = focus.backdropScale;
        }
        this._atmosphere?.setView({prompt: this._prompt, brightness, zoom: focus.backdropScale});
    }

    showPrompt(open) {
        this._timeline?.stop();
        this._timeline = null;
        const from = this._prompt, to = open ? 1 : 0;
        const step = t => {
            this._prompt = from + (to - from) * t;
            this._draw();
        };
        if (!this._actor || !this._actor.mapped || !St.Settings.get().enable_animations) {
            if (this._actor)
                step(1);
            return;
        }
        this._timeline = new Clutter.Timeline({
            actor: this._actor, progress_mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            duration: scaleDuration(BASE_DURATIONS[open ? 'analogOpen' : 'analogClose'], this._speed, true),
        });
        this._timeline.connect('new-frame', timeline => step(timeline.get_progress()));
        this._timeline.connect('completed', () => step(1));
        this._timeline.start();
    }

    destroy(gone = false) {
        this._timeline?.stop();
        this._timeline = null;
        this._images?.forEach(({image, id}) => image.disconnect(id));
        this._images = null;
        if (this._waitId)
            GLib.source_remove(this._waitId);
        this._waitId = 0;
        this._atmosphere?.destroy({backdrops: !gone});
        this._atmosphere = null;
        this._effects = [];
        const actor = this._actor;
        this._actor = this._layer = null;
        if (!actor || gone)
            return;
        this._dialog.disconnectObject(this);
        actor.destroy();
    }
}
