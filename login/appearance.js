// What the session has published for the login screen, checked before use.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The login screen cannot read anybody's home folder. publish.js and
// publish-wallpaper hand this over from the session of the account that was chosen
// for it; receive checks it and is the only one who writes here.
const HOME = '/var/lib/lock-screen-suite-login';
const CLOCK = `${HOME}/clock.json`;
export const SCENE = `${HOME}/scene`;
const maxBytes = 16384;
const boolKeys = ['crystal-show-numbers', 'orbit-show-numbers', 'clock-show-seconds',
    'clock-show-date', 'clock-24h', 'clock-enabled', 'weather-enabled', 'lock-screen-avatar',
    'weather-atmosphere', 'weather-show-animation', 'weather-lightning', 'weather-grading',
    'prompt-backdrop-focus'];
const looks = ['night', 'dawn', 'dusk', 'day'];
const inRange = (x, low, high) => Number.isFinite(x) && x >= low && x <= high;

// The session publishes data only. The login screen never imports user code,
// opens a user-selected path or accepts arbitrary styling or date text.
export function readAppearance() {
    return readJson(CLOCK) ?? {};
}

export function readJson(name) {
    const file = Gio.File.new_for_path(name);
    try {
        const info = file.query_info('standard::type,standard::size',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > maxBytes)
            return null;
        const stream = file.read(null);
        try {
            const bytes = stream.read_bytes(maxBytes + 1, null);
            if (bytes.get_size() <= maxBytes)
                return JSON.parse(new TextDecoder().decode(bytes.get_data()));
        } finally {
            stream.close(null);
        }
    } catch {
        // Missing or incomplete sync. Always leave the stock chooser available.
    }
    return null;
}

// The greeter may stay alive through a user switch. Coalesce atomic file
// replacements. Without a publication, as when nobody is chosen any more, nothing
// of the last one stays.
export function watchAppearance(update) {
    return watchFile(CLOCK, () => update(readAppearance()));
}

export function watchFile(name, update) {
    let monitor;
    try {
        monitor = Gio.File.new_for_path(name).monitor_file(Gio.FileMonitorFlags.NONE, null);
    } catch {
        return null;
    }
    let pending = 0;
    const signal = monitor.connect('changed', () => {
        if (pending)
            return;
        pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            pending = 0;
            update();
            return GLib.SOURCE_REMOVE;
        });
    });
    return () => {
        if (pending)
            GLib.source_remove(pending);
        monitor.disconnect(signal);
        monitor.cancel();
    };
}

export function displaySettings(data) {
    const settings = new Gio.Settings({
        schema_id: 'org.gnome.shell.extensions.lock-screen-suite',
        backend: Gio.memory_settings_backend_new(),
    });
    const d = data.display ?? {};
    for (const key of boolKeys) {
        if (typeof d[key] === 'boolean')
            settings.set_boolean(key, d[key]);
    }
    if (['crystal', 'orbit', 'digital'].includes(d['clock-face']))
        settings.set_string('clock-face', d['clock-face']);
    for (const [key, lo, hi] of [['clock-font-size', 32, 320], ['weather-font-size', 12, 128],
        ['weather-icon-size', 16, 64], ['weather-atmosphere-density', 25, 200],
        ['wallpaper-blur-radius', 0, 80], ['wallpaper-dim-percent', 0, 80]]) {
        if (Number.isInteger(d[key]) && inRange(d[key], lo, hi))
            settings.set_int(key, d[key]);
    }
    if (['%A, %B %-d', '%a, %b %-d', '%B %-d, %Y', '%Y-%m-%d'].includes(d['clock-date-format']))
        settings.set_string('clock-date-format', d['clock-date-format']);
    if (['300', '400', '500', '600', '700'].includes(d['clock-font-weight']))
        settings.set_string('clock-font-weight', d['clock-font-weight']);
    if (typeof d['clock-color'] === 'string' && /^#[a-f0-9]{6}$/i.test(d['clock-color']))
        settings.set_string('clock-color', d['clock-color']);
    if (inRange(d['clock-letter-spacing'], -8, 16))
        settings.set_double('clock-letter-spacing', d['clock-letter-spacing']);
    return settings;
}

export function reading(w, now) {
    if (!w || !Number.isInteger(w.weatherCode) || !inRange(w.weatherCode, 0, 99) ||
        !inRange(w.temperature, -180, 160) || !['°C', '°F'].includes(w.tempUnit) ||
        !Number.isInteger(w.fetchedAt) || !inRange(now / 1000 - w.fetchedAt, 0, 7200))
        return null;
    return {temperature: Math.round(w.temperature), tempUnit: w.tempUnit,
        isDay: w.isDay === true, weatherCode: w.weatherCode,
        windSpeed: inRange(w.windSpeed, 0, 500) ? w.windSpeed : 0, windUnit: w.windUnit === 'mph' ? 'mph' : 'kmh',
        windDirection: inRange(w.windDirection, 0, 360) ? w.windDirection : undefined};
}

// The light in the sky, as the lock screen's lightAt() gives it, from a day of
// samples. The same time of day stands in once they are older: the sun moves by
// only a few minutes a day.
export function skyAt(sky, now) {
    const samples = sky?.samples;
    if (!Number.isInteger(sky?.start) || !Array.isArray(samples) || samples.length !== 144)
        return null;
    const x = (((now.getTime() - sky.start) / 600000) % 144 + 144) % 144, i = Math.floor(x);
    const [p, q] = [samples[i], samples[(i + 1) % 144]];
    if (![p, q].every(s => Array.isArray(s) && looks.includes(s[0]) && looks.includes(s[1]) &&
        inRange(s[2], 0, 1) && inRange(s[3], 0, 1)))
        return null;
    const t = p[0] === q[0] && p[1] === q[1] ? x - i : 0;
    return {a: p[0], b: p[1], mix: p[2] + (q[2] - p[2]) * t, day: p[3] + (q[3] - p[3]) * t};
}

export function lightAt(light, now) {
    if (!Number.isInteger(light?.start) || !Array.isArray(light.samples) || light.samples.length !== 49)
        return null;
    const x = (now.getTime() - light.start) / 1800000;
    if (x < 0 || x >= 48)
        return null;
    const i = Math.floor(x);
    const a = light.samples[i];
    const b = light.samples[i + 1];
    if (![a, b].every(p => Array.isArray(p) && inRange(p[0], -41, 41) &&
        inRange(p[1], 38, 206)))
        return null;
    const interpolate = j => a[j] + (b[j] - a[j]) * (x - i);
    return {rotation: interpolate(0), opacity: Math.round(interpolate(1))};
}

// Leave stale weather off the screen if a greeter stays open overnight.
export class GreeterWeather {
    constructor(weather) {
        this._weather = weather;
    }

    getCachedPayload() {
        return reading(this._weather, Date.now());
    }

    hasPlace() {
        return Boolean(this.getCachedPayload());
    }

    requestRefresh() {}

    subscribe(callback) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            callback(this.getCachedPayload());
            return GLib.SOURCE_CONTINUE;
        });
        return () => GLib.source_remove(id);
    }
}
