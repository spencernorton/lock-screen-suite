// What the time of day and the weather ask of a prepared wallpaper. No Shell
// imports, so all of it can be tested on its own.

import {sunPosition} from './dialMath.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const mixed = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

// Rain and snow run on a clock that starts over, so the shader's numbers stay
// small enough to be exact. They fade out and in around that moment.
export const LOOP_S = 600;
const FADE_S = 1.2;
export const STILL_S = 21;

// scene/scene.json, which the preview in Settings reads too:
// heights: the sun's height in degrees, which look it calls for, and how much daylight is left
//   under cloud. Twilight is dawn or dusk, whichever side of noon it is.
// daylight: how much of it each look was made with.
// kinds: what each kind of weather changes from steady. gloom: how far the picture goes over to
//   its overcast look. clouds: how much of its cloudy look's clouds are up.
let HEIGHTS, DAYLIGHT, STEADY, KINDS;
export function useTables({heights, daylight, steady, kinds}) {
    [HEIGHTS, DAYLIGHT, STEADY, KINDS] = [heights, daylight, steady, kinds];
}

export function lightAt(now, latitude, longitude) {
    const {altitude, rising} = sunPosition(now, latitude, longitude);
    const name = look => look === 'twilight' ? rising ? 'dawn' : 'dusk' : look;
    const next = HEIGHTS.findIndex(([height]) => altitude < height);
    if (next === 0 || next < 0) {
        const [, look, day] = HEIGHTS.at(next === 0 ? 0 : -1);
        return {a: name(look), b: name(look), mix: 0, day};
    }
    const [h0, a, d0] = HEIGHTS[next - 1], [h1, b, d1] = HEIGHTS[next];
    const t = (altitude - h0) / (h1 - h0), mix = t * t * (3 - 2 * t);
    return {a: name(a), b: name(b), mix, day: d0 + (d1 - d0) * mix};
}

export const kindOf = category => ({...STEADY, ...KINDS[category]});

/** Wind across the screen in metres a second: positive blows to the right. */
export function windOf(payload) {
    const speed = (payload.windSpeed ?? 0) / (payload.windUnit === 'kmh' ? 3.6 : 2.237);
    // The direction is where the wind comes from; rain moves the other way.
    const from = (payload.windDirection ?? NaN) * Math.PI / 180;
    return clamp(speed * (Number.isFinite(from) ? -Math.sin(from) : 0.7), -10, 10);
}

// Everything that moves or eases, shared by all monitors so they stay together.
export class SceneMotion {
    constructor() {
        this.seconds = 0;
        this.falling = 0;
        this.settled = null;    // how much snow lies on the ground
        this.flash = this.bolt = 0;
        this.storm = {next: 3, at: -9, x: 0, seed: 0, seen: false};
        this.ease = null;
    }

    /**
     * @param {number} dt seconds since the last call
     * @param {object} kind from kindOf()
     * @param {{lightning: boolean, spans: Array<[number, number]>}} options where lightning may
     *   strike: each monitor's centre and width, in screen heights
     */
    advance(dt, kind, {lightning = true, spans = [[0, 1.78]]} = {}) {
        this.seconds += dt;
        this.falling = (this.falling + dt) % LOOP_S;
        this._easeTo(kind, 1 - Math.exp(-dt / 1.1));
        // A screen that locks while it snows opens on land that is partly white already.
        this.settled ??= kind.snow ? 0.5 : 0;
        this.settled = kind.snow ? Math.min(1, this.settled + dt / 80) : Math.max(0, this.settled - dt / 6);
        this._strike(kind.storm && lightning, spans);
    }

    /** The finished picture without movement, for reduced motion. */
    hold(kind) {
        this._easeTo(kind, 1);
        this.falling = STILL_S;
        this.settled = kind.snow ? 1 : 0;
        this.flash = this.bolt = 0;
    }

    _easeTo(kind, k) {
        this.ease ??= {...kind, rain: 0, snow: 0, fog: 0, haze: 0, stars: 0};
        for (const part in STEADY) {
            const gap = kind[part] - this.ease[part];
            this.ease[part] = Math.abs(gap) < 0.004 ? kind[part] : this.ease[part] + gap * k;
        }
    }

    _strike(on, spans) {
        this.flash = this.bolt = 0;
        if (!on)
            return;
        if (this.seconds > this.storm.next) {
            const [centre, width] = spans[Math.floor(Math.random() * spans.length)];
            this.storm = {
                at: this.seconds, next: this.seconds + 5 + 8 * Math.random(),
                x: centre + (Math.random() - 0.5) * width * 0.84, seed: Math.random(), seen: Math.random() < 0.6,
            };
        }
        // Up to three quick flickers, then five seconds or more of dark.
        const t = this.seconds - this.storm.at;
        const pulse = (at, size) => t < at ? 0 : size * Math.exp(-(t - at) * 13);
        const flash = pulse(0, 0.55) + pulse(0.13, 1) + (this.storm.seed > 0.4 ? pulse(0.31, 0.6) : 0);
        this.flash = flash < 0.01 ? 0 : Math.min(1, flash);
        this.bolt = this.storm.seen && t > 0.13 ? Math.max(0, Math.exp(-(t - 0.13) * 9) - 0.03) : 0;
    }

    /** 0 to 1: rain and snow fade around the moment their clock starts over. */
    get turn() {
        return clamp(Math.min(this.falling, LOOP_S - this.falling) / FADE_S, 0, 1);
    }

    /**
     * The wind to draw with. A new reading would move everything that has
     * fallen so far in one step, so it waits for a moment without rain or snow.
     */
    steady(wind) {
        if (this._wind === undefined || this.turn < 0.1 || !(this.ease?.rain > 0 || this.ease?.snow > 0))
            this._wind = wind;
        return this._wind;
    }
}

/**
 * How one prepared wallpaper should look now.
 *
 * @param {object} meta the pack's meta.json
 * @param {object} light from lightAt()
 * @param {SceneMotion} motion
 * @param {boolean} graded false keeps the photo in the light it was taken in
 * @returns {{pictures: object, develop: object, air: number[], day: number}} which picture goes
 *   in each slot, the shader values, and the colour of the air
 */
export function developFor(meta, light, motion, graded = true) {
    const {own} = meta, {ease, settled} = motion;
    if (!graded) {
        const day = DAYLIGHT[own];
        return {
            pictures: {light_a: 'photo', light_b: 'photo'}, air: meta.air[own], day,
            develop: {
                own_a: 1, own_b: 1, own_wet: 0, light_mix: 0, clouds: 0, daylight: day,
                gloom: 0, dark: 0, snowy: 0, settled: 0, sunlit: 0, tint_r: 1, tint_g: 1, tint_b: 1,
            },
        };
    }
    const day = Math.max(light.day, motion.flash * 0.75);
    const {clouds, gloom, snow: snowy} = ease;
    // 0 up to sunrise, when the sun starts to reach the land.
    const sunlit = clamp((light.day - DAYLIGHT.dawn) / (1 - DAYLIGHT.dawn), 0, 1);
    const of = look => look === own ? 'photo' : look;
    const pictures = {light_a: of(light.a), light_b: of(light.b)};
    if (clouds > 0)
        pictures.cloudy = 'cloudy';
    if (gloom > 0) {
        pictures.wet_day = of('overcast');
        pictures.wet_night = 'overcast-night';
    }
    if (snowy > 0 || settled > 0) {
        pictures.snow_day = 'snow';
        pictures.snow_night = 'snow-night';
    }

    const {air} = meta;
    let c = mixed(air[light.a], air[light.b], light.mix);
    // Clouds are grey: they take on only part of the colour of the light. Dark nights leave them some moonlight.
    const pale = c.reduce((sum, v) => sum + v / 3, 0), moon = clamp(0.3 / Math.max(pale, 0.05), 1, 1.5);
    const [tint_r, tint_g, tint_b] = c.map((v, i) => moon * (v + pale) / 2 / Math.max(air.cloudy[i], 0.05));
    c = mixed(c, air.cloudy, clouds * sunlit);
    c = mixed(c, mixed(air['overcast-night'], air.overcast, day).map(v => v * (1 - ease.dark)), gloom);
    c = mixed(c, mixed(air['snow-night'], air.snow, day).map(v => v * (1 - ease.dark)), snowy);
    // Fog glows with the daylight inside it.
    c = c.map(v => v + (0.90 - v) * 0.45 * ease.fog * day);
    return {
        pictures, air: c, day: light.day, shade: clouds * sunlit * (1 - gloom), veil: clouds * (1 - gloom),
        develop: {
            own_a: Number(light.a === own), own_b: Number(light.b === own), own_wet: Number(own === 'overcast'),
            light_mix: light.mix, clouds, sunlit, tint_r, tint_g, tint_b, daylight: day, gloom, dark: ease.dark, snowy, settled,
        },
    };
}

/**
 * Shader values for the moving parts on one monitor.
 *
 * @param {object} meta the pack's meta.json
 * @param {{air: number[], day: number}} developed from developFor()
 * @param {SceneMotion} motion
 * @param {{wind: number, density: number, animate: boolean}} weather
 * @param {{prompt: number, brightness: number, zoom: number}} view
 */
export function weatherFor(meta, developed, motion, {wind, density, animate}, {prompt, brightness, zoom}) {
    const {ease, storm} = motion;
    // The nearest land is taken to be nine metres away, which sets the scale of drops and flakes.
    const metres = 9 / Math.max(meta.near, 0.02);
    const [air_r, air_g, air_b] = developed.air;
    const falls = density * (animate ? motion.turn : 1);
    return {
        fog: {
            time: motion.seconds, wind: wind * 0.5 + 0.6, horizon: meta.horizon, metres,
            // Mountains are deeper pictures than a garden, but fog should hide as much of either.
            fog: ease.fog * density * 40 / metres, haze: ease.haze * (0.5 + density / 2) * 40 / metres,
        },
        weather: {
            time: motion.seconds, falling: motion.falling, vis: 1 - 0.55 * prompt, prompt, zoom, brightness,
            air_r, air_g, air_b, metres, wind,
            // Too little sky to move leaves only a sliver sliding.
            drift: animate && meta.sky > 0.03 ? (wind < 0 ? -1 : 1) * 0.08 * ease.drift * (0.6 + Math.abs(wind) / 11) : 0,
            stars: ease.stars * Math.max(0, 1 - 2.7 * developed.day), rain: ease.rain * falls, snow: ease.snow * falls,
            flash: motion.flash, bolt: motion.bolt, bolt_x: storm.x, bolt_seed: storm.seed, shade: developed.shade ?? 0, veil: developed.veil ?? 0,
        },
    };
}
