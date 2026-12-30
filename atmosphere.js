// The time of day and the weather in the lock screen's wallpapers.
//
// Each photo has been prepared ahead of time (sceneLibrary.js): where its sky
// is, how far away things are, and how it looks in other light and weather.
// This file decides what each monitor shows from the sun, the forecast and the
// settings, and keeps it moving. sceneRenderer.js draws it. A monitor whose
// photo has not been prepared, or shows no landscape, keeps the photo as it is.
//
// Where no photo is prepared at all, rain, snow and fog pass in front of the
// wallpaper as the user has set it up. Nothing is known about such a picture, so
// its light, its sky and its ground stay as they are.
//
// The clock runs only while the lock screen is mapped with the monitors on,
// and stops behind the password prompt.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {screenOn, watchScreen} from './screen.js';
import {PhotoFinder, SceneLibrary} from './sceneLibrary.js';
import {SceneRenderer} from './sceneRenderer.js';
import {part} from './sceneShader.js';
import {developFor, kindOf, lightAt, SceneMotion, useTables, weatherFor, windOf} from './sceneState.js';
import {describeWmoCode} from './weatherService.js';


const FADE_IN_S = 1.6;
// Stands in for a prepared photo: land from about a hundred metres on, and no sky.
const PLAIN = {folder: null, meta: {own: 'day', near: 0.2, sky: 0, horizon: 0.5}};
const GREY_AIR = [0.62, 0.65, 0.69];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The colour of the air in front of an ordinary picture: that of its upper half, paler.
function measureAir(file, done) {
    file.read_async(GLib.PRIORITY_LOW, null, (_file, opened) => {
        try {
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(file.read_finish(opened), 16, 16, false, null, (_stream, scaled) => {
                try {
                    const image = GdkPixbuf.Pixbuf.new_from_stream_finish(scaled);
                    const pixels = image.get_pixels(), row = image.get_rowstride(), step = image.get_n_channels();
                    const sum = [0, 0, 0];
                    for (let y = 0; y < 8; y++) {
                        for (let x = 0; x < 16; x++)
                            sum.forEach((_v, i) => (sum[i] += pixels[y * row + x * step + i] / 255 / 128));
                    }
                    const pale = (sum[0] + sum[1] + sum[2]) / 3;
                    done(sum.map(v => 0.1 + 0.6 * v + 0.3 * pale));
                } catch {}      // a picture that cannot be read keeps the grey
            });
        } catch {}
    });
}

// Calls onTick with the seconds since the last call while `actor` is mapped,
// the monitors are on and it is not frozen. A plain timer rather than a
// Clutter.Timeline: those run at the monitor's full rate, and drifting weather
// at 120 Hz on several 4K screens cost ten times the power for no visible gain.
class WeatherLoop {
    constructor(actor, onTick) {
        this.actor = actor;
        this._onTick = onTick;
        this._fps = 0;
        this._frozen = false;
        this._sourceId = 0;
        this._mappedId = actor.connect('notify::mapped', () => this._sync());
        this._destroyId = actor.connect('destroy', () => this.dispose());
        this._unwatchScreen = watchScreen(() => this._sync());
    }

    run({fps = this._fps, frozen = this._frozen}) {
        if (fps !== this._fps)
            this._stop();
        this._fps = fps;
        this._frozen = frozen;
        this._sync();
    }

    get running() {
        return this._sourceId > 0;
    }

    _sync() {
        if (!this.actor.mapped || !screenOn() || this._frozen) {
            this._stop();
            return;
        }
        if (this._sourceId)
            return;
        let last = GLib.get_monotonic_time();
        this._sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.floor(1000 / this._fps), () => {
            const now = GLib.get_monotonic_time();
            // A long gap is a pause, not weather to catch up on.
            this._onTick(Math.min((now - last) / GLib.USEC_PER_SEC, 0.25));
            last = now;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stop() {
        if (this._sourceId)
            GLib.source_remove(this._sourceId);
        this._sourceId = 0;
    }

    dispose() {
        this._stop();
        if (!this.actor)
            return;
        this.actor.disconnect(this._mappedId);
        this.actor.disconnect(this._destroyId);
        this._unwatchScreen();
        this.actor = null;
    }
}

export class Atmosphere {
    // backdrops() returns the dialog's wallpaper actors, one per monitor, and
    // payload() the latest reading. The owner calls sync() when either changes.
    // The login screen has no access to the user's folders, so it brings its own
    // finder and library, and the light instead of the place (login/scene.js).
    constructor({settings, service, payload, monitors, backdrops, clockBoxFor, fileForMonitor, noise,
        finder = new PhotoFinder(fileForMonitor), library = new SceneLibrary(),
        light = now => lightAt(now, ...this._place())}) {
        this._settings = settings;
        this._service = service;
        this._payload = payload;
        this._monitors = monitors;
        this._backdrops = backdrops;
        this._clockBoxFor = clockBoxFor;
        this._noise = noise;
        this._finder = finder;
        this._library = library;
        this._light = light;
        this._motion = new SceneMotion();
        this._views = new Map();        // monitor index: {renderer, pack, shown}
        this._broken = new Set();       // folders with a picture that cannot be read
        this._loop = null;
        this._view = {prompt: 0, brightness: 1, zoom: 1};
        this._lightAt = null;
        this._destroyed = false;

        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._animationsId = this._interfaceSettings.connect('changed::enable-animations', () => this.sync());
        // The light moves on even when nothing else does.
        this._minuteId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 60, () => {
            this.sync();
            return GLib.SOURCE_CONTINUE;
        });
    }

    get active() {
        return !this._destroyed && Boolean(this._payload()) && this._settings.get_boolean('weather-enabled') &&
            this._settings.get_boolean('weather-atmosphere') && this._service.hasPlace();
    }

    /** Whether the wallpapers are prepared photos, which are shown sharp and in their own light. */
    get prepared() {
        return this.active && !this._library.empty;
    }

    // Something that shows in front of a picture nothing is known about, or is still fading out.
    get _falling() {
        const kind = this._kind, ease = this._motion.ease;
        return ['rain', 'snow', 'fog'].some(part => kind[part] > 0 || ease?.[part] > 0);
    }

    get _animate() {
        return this._settings.get_boolean('weather-show-animation') &&
            this._interfaceSettings.get_boolean('enable-animations');
    }

    get _kind() {
        return kindOf(describeWmoCode(this._payload().weatherCode).category);
    }

    // The weather is decoration on the screen that guards the session. If
    // anything here goes wrong it stops, and the lock screen carries on.
    _safely(step) {
        if (this._destroyed)
            return;
        try {
            step();
        } catch (e) {
            console.error(`[lock-screen-suite] weather stopped: ${e}\n${e.stack}`);
            this.destroy();
        }
    }

    // Bring every wallpaper in line with the settings, reading and prompt.
    sync() {
        this._safely(() => {
            // Before anything draws: a missing part stops the weather, not the blur it is drawn with.
            ['develop', 'sky', 'fog', 'weather'].forEach(part);
            useTables(part('tables'));
            this._sync();
        });
    }

    _sync() {
        this._lightAt = null;
        const active = this.active, plain = active && this._library.empty;
        const lit = [];
        for (const {backdrop, index, effect} of this._eachBackdrop()) {
            const pack = plain ? this._falling ? PLAIN : null
                : active ? this._library.find(this._finder.pathFor(index, this._monitors[index])) : null;
            const view = this._views.get(index);
            if (!pack || this._broken.has(pack.folder)) {
                this._views.delete(index);
                effect.setScene(null);
                continue;
            }
            if (view?.pack.folder !== pack.folder) {
                const fresh = {renderer: new SceneRenderer(), pack, shown: 0, air: GREY_AIR};
                this._views.set(index, fresh);
                if (plain)
                    measureAir(this._finder.fileFor(index), air => (fresh.air = air));
            }
            lit.push(backdrop);
        }
        if (lit.length === 0) {
            this._loop?.dispose();
            this._loop = null;
            this._library.release();
            return;
        }
        if (!lit.includes(this._loop?.actor)) {
            this._loop?.dispose();
            this._loop = new WeatherLoop(lit[0], dt => this._safely(() => this._tick(dt)));
        }
        this._pace();
        this._tick(0);
    }

    * _eachBackdrop() {
        for (const backdrop of this._backdrops()) {
            const effect = backdrop.get_effect('blur');
            const index = this._monitors.findIndex(m => m.x === backdrop.x && m.y === backdrop.y);
            // Shell's own blur stands in when ours cannot run; it has no scenes.
            if (index >= 0 && effect?.setScene)
                yield {backdrop, index, effect};
        }
    }

    // Rain and snow need every frame. Clouds, fog and stars move slowly enough
    // for half of them. A still scene needs the clock only to fade in.
    _pace() {
        if (!this._loop || !this.active)
            return;
        const kind = this._kind, animate = this._animate;
        const arriving = [...this._views.values()].some(view => view.shown < 1);
        this._loop.run({
            fps: arriving || (animate && (kind.rain > 0 || kind.snow > 0)) ? 60 : 30,
            frozen: this._view.prompt >= 1 || (!animate && !arriving),
        });
    }

    _tick(dt) {
        if (!this._loop || !this.active)
            return;
        const payload = this._payload();
        const animate = this._animate, kind = this._kind, motion = this._motion;
        if (animate) {
            motion.advance(dt, kind, {
                lightning: this._settings.get_boolean('weather-lightning'),
                spans: [...this._views.keys()].map(i => this._monitors[i]).map(m => [m.x / m.height, m.width / m.height]),
            });
        } else {
            motion.hold(kind);
        }
        this._lightAt ??= this._light(new Date());
        const weather = {
            wind: animate ? motion.steady(windOf(payload)) : windOf(payload), animate, density: this._settings.get_int('weather-atmosphere-density') / 100,
        };
        const graded = this._settings.get_boolean('weather-grading');
        let arrived = false, broken = false;
        for (const {index, effect} of this._eachBackdrop()) {
            const view = this._views.get(index);
            if (!view)
                continue;
            const plain = view.pack === PLAIN;
            const meta = plain ? {...PLAIN.meta, air: {day: view.air}} : view.pack.meta;
            const developed = developFor(meta, this._lightAt, motion, graded && !plain);
            const textures = plain ? this._plainTextures() : this._textures(view.pack, developed.pictures);
            // Until its pictures are in, a monitor keeps what it shows.
            if (!textures) {
                if (textures === false) {
                    this._broken.add(view.pack.folder);
                    broken = true;
                }
                continue;
            }
            const was = view.shown;
            view.shown = animate ? clamp(was + dt / FADE_IN_S, 0, 1) : 1;
            arrived ||= was < 1 && view.shown === 1;
            const eased = view.shown * view.shown * (3 - 2 * view.shown);
            const {fog, weather: moving} = weatherFor(meta, developed, motion, weather, this._view);
            // An ordinary wallpaper keeps the user's dim, and has no sky for lightning.
            const last = plain ? {brightness: effect.brightness, flash: 0, bolt: 0} : this._clockUniforms(index);
            view.renderer.update({
                plain, still: !animate, textures, develop: {...developed.develop, arrive: plain ? 0 : eased}, fog,
                weather: {clock_on: 0, clock_y: 0, ...moving, ...last, vis: moving.vis * eased},
                shift: this._monitors[index].x / this._monitors[index].height,
            });
            effect.setScene(view.renderer);
        }
        if (broken)
            this._sync();       // those monitors go back to the wallpaper itself
        else if (arrived)
            this._pace();
    }

    _place() {
        return [this._settings.get_double('weather-latitude'), this._settings.get_double('weather-longitude')];
    }

    // The pictures a scene needs by sampler name, null while any of them loads, or
    // false when one of them cannot be read.
    _textures(pack, pictures) {
        const file = name => Gio.File.new_for_path(`${pack.folder}/${name}.avif`);
        const files = {photo: file('photo'), maps: file('maps')};
        for (const slot in pictures)
            files[slot] = file(pictures[slot]);
        return this._load(files);
    }

    _plainTextures() {
        return this._load({maps: this._noise.get_parent().resolve_relative_path('scene/plain.png')});
    }

    _load(files) {
        const ready = () => this._safely(() => {
            this._pace();
            this._tick(0);
        });
        const textures = {noise: this._library.texture(this._noise, ready)};
        for (const name in files)
            textures[name] = this._library.texture(files[name], ready);
        const all = Object.values(textures);
        return all.includes(false) ? false : all.every(Boolean) ? textures : null;
    }

    // Where the clock is, so the brightest skies behind it are held back.
    _clockUniforms(index) {
        const box = this._clockBoxFor();
        const m = this._monitors[index];
        const x = box ? (box.x + box.width / 2 - m.x) / m.width : -1;
        const y = box ? (box.y + box.height / 2 - m.y) / m.height : -1;
        const here = x >= 0 && x <= 1 && y >= 0 && y <= 1;
        return {clock_on: here ? 1 : 0, clock_y: here ? y - 0.5 : 0};
    }

    // The scene follows the prompt: it blurs, dims a little and stops moving.
    setView({prompt = this._view.prompt, brightness = this._view.brightness, zoom = this._view.zoom}) {
        const view = {prompt: clamp(prompt, 0, 1), brightness, zoom};
        if (Object.keys(view).every(key => view[key] === this._view[key]))
            return;
        this._view = view;
        this._safely(() => {
            this._pace();
            if (!this._loop?.running)
                this._tick(0);
        });
    }

    // Monitors or wallpapers changed under a live dialog.
    rebuild({monitors = this._monitors} = {}) {
        this._monitors = monitors;
        if (this._destroyed)
            return;
        this._library.refresh();
        this._library.release();        // each effect still holds the pictures it shows
        this._broken.clear();
        this._views.clear();
        this.sync();
    }

    // With backdrops: false the wallpaper actors are already being destroyed.
    destroy({backdrops = true} = {}) {
        if (this._destroyed)
            return;
        this._destroyed = true;
        GLib.source_remove(this._minuteId);
        this._interfaceSettings.disconnect(this._animationsId);
        this._loop?.dispose();
        this._loop = null;
        if (backdrops) {
            for (const {effect} of this._eachBackdrop())
                effect.setScene(null);
        }
        this._views.clear();
        this._library.release();
    }
}
