// Hands the lock screen's look to the login screen, which cannot read the home
// folder. Runs in the desktop session of the account chosen for it, gives the data
// to lock-screen-suite-login.socket on this computer and uses no network. The
// service behind it keeps them in /var/lib/lock-screen-suite-login.
//
// It publishes the clock's settings, the latest temperature and condition, and a
// day of light for the region. It never publishes the place, a name or a path.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {sunlight} from 'file:///usr/share/gnome-shell/extensions/lock-screen-suite@spencercnorton.github.io/dialMath.js';
import {lightAt, useTables} from 'file:///usr/share/gnome-shell/extensions/lock-screen-suite@spencercnorton.github.io/sceneState.js';
import {hasPlace, latestReading} from 'file:///usr/share/gnome-shell/extensions/lock-screen-suite@spencercnorton.github.io/weatherReading.js';

const TABLES = '/usr/share/gnome-shell/extensions/lock-screen-suite@spencercnorton.github.io/scene/scene.json';
const SOCKET = '/run/lock-screen-suite-login.sock';
const WALLPAPER = GLib.build_filenamev([GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), 'publish-wallpaper']);
const SHARED = `${GLib.get_user_cache_dir()}/norvi-weather/current.json`;
const KEYS = ['clock-face', 'clock-font-size', 'clock-font-weight', 'clock-letter-spacing', 'clock-show-seconds',
    'clock-show-date', 'clock-24h', 'clock-enabled', 'crystal-show-numbers', 'orbit-show-numbers', 'weather-enabled',
    'weather-font-size', 'weather-icon-size', 'weather-atmosphere', 'weather-atmosphere-density',
    'weather-show-animation', 'weather-lightning', 'weather-grading', 'animation-speed', 'unlock-animation-style',
    'lock-screen-avatar', 'prompt-backdrop-focus', 'wallpaper-blur-radius', 'wallpaper-dim-percent'];
// Text and colour of one's own belong to the session, so only known forms leave it.
const DATE_FORMATS = ['%A, %B %-d', '%a, %b %-d', '%B %-d, %Y', '%Y-%m-%d'];
// Light tells where it is seen, so it is that of a region some 500 km wide. The sun
// is at most ten minutes early or late there.
const region = degrees => Math.round(degrees / 5) * 5;
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;
const settings = new Gio.Settings({schema_id: 'org.gnome.shell.extensions.lock-screen-suite'});
useTables(JSON.parse(new TextDecoder().decode(GLib.file_get_contents(TABLES)[1])));

// `count` samples from the last full step on: enough for a day.
function samples(minutes, count, sample) {
    const step = minutes * 60000, start = Math.floor(Date.now() / step) * step;
    return {start, samples: Array.from({length: count}, (_, i) => sample(new Date(start + i * step)))};
}

function snapshot() {
    const display = Object.fromEntries(KEYS.map(key => [key, settings.get_value(key).deepUnpack()]));
    const format = settings.get_string('clock-date-format'), colour = settings.get_string('clock-color');
    if (DATE_FORMATS.includes(format))
        display['clock-date-format'] = format;
    if (/^#[a-f0-9]{6}$/i.test(colour))
        display['clock-color'] = colour;
    // Without weather, nothing that depends on the place.
    if (!hasPlace(settings) || !display['weather-enabled'])
        return {display};
    const published = {display}, reading = latestReading(settings);
    if (reading) {
        const {fetchedAt, tempUnit, temperature, weatherCode, isDay, windSpeed, windUnit, windDirection} = reading;
        published.weather = {fetchedAt, tempUnit, temperature: Math.round(temperature),
            weatherCode, isDay: Boolean(isDay), windSpeed: Math.round(windSpeed ?? 0), windUnit, windDirection};
    }
    const place = ['weather-latitude', 'weather-longitude'].map(key => region(settings.get_double(key)));
    if (display['weather-atmosphere']) {
        published.sky = samples(10, 144, date => {
            const {a, b, mix, day} = lightAt(date, ...place);
            return [a, b, round(mix, 2), round(day, 2)];
        });
    }
    if (display['clock-face'] === 'crystal') {
        published.light = samples(30, 49, date => {
            const {rotation, opacity} = sunlight(date, ...place);
            return [round(rotation, 1), opacity];
        });
    }
    return published;
}

let last = null;
function write() {
    const data = JSON.stringify(snapshot());
    if (data === last)
        return;
    last = null;        // until it is certain what is there
    try {
        const bytes = new TextEncoder().encode(data);
        const client = new Gio.SocketClient({timeout: 10});
        const connection = client.connect(Gio.UnixSocketAddress.new(SOCKET), null);
        const output = connection.get_output_stream();
        output.write_all(`${JSON.stringify([['clock.json', bytes.length]])}\n`, null);
        output.write_all(bytes, null);
        const [answer] = new Gio.DataInputStream({base_stream: connection.get_input_stream()}).read_line_utf8(null);
        connection.close(null);
        if (answer !== 'ok')
            throw new Error(answer ?? 'no answer');
        last = data;
    } catch (error) {
        // The next change or half hour tries again.
        console.error(`the clock was not handed over: ${error.message}`);
    }
}

// Runs `action` once, `delay` ms after the last of several changes.
function settled(delay, action) {
    let id = 0;
    return () => {
        if (id)
            GLib.source_remove(id);
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            id = 0;
            action();
            return GLib.SOURCE_REMOVE;
        });
    };
}

// The pictures take a few seconds of work, so they have a process of their own, one at a time.
let running = false, again = false;
const writeSoon = settled(140, write), picturesSoon = settled(750, pictures);
function pictures() {
    if (running) {
        again = true;
        return;
    }
    // It says itself what went wrong; the next change or half hour tries again.
    try {
        Gio.Subprocess.new(['timeout', '-k', '5', '120', WALLPAPER], Gio.SubprocessFlags.NONE).wait_async(null, (process, result) => {
            process.wait_finish(result);
            running = false;
            if (again)
                picturesSoon();
            again = false;
        });
        running = true;
    } catch (error) {
        console.error(`the wallpapers were not handed over: ${error.message}`);
    }
}

// A setting has to be read once before GSettings reports its changes.
const watch = (schema, keys) => {
    if (!Gio.SettingsSchemaSource.get_default().lookup(schema, true))
        return null;
    const watched = new Gio.Settings({schema_id: schema});
    for (const key of keys) {
        watched.connect(`changed::${key}`, picturesSoon);
        watched.get_value(key);
    }
    return watched;
};
const watched = [
    watch('org.gnome.desktop.background', ['picture-uri', 'picture-uri-dark', 'picture-options']),
    watch('org.gnome.desktop.interface', ['color-scheme']),
    watch('org.gnome.shell.extensions.wallpaper-suite', ['monitor-assignments', 'monitor-modes']),
    watch('org.gnome.shell.extensions.lock-screen-suite', ['wallpaper-blur-radius', 'wallpaper-dim-percent',
        'wallpaper-monitor-1', 'wallpaper-monitor-2', 'wallpaper-monitor-3', 'wallpaper-monitor-4']),
];
Gio.DBus.session.signal_subscribe('org.gnome.Mutter.DisplayConfig', 'org.gnome.Mutter.DisplayConfig',
    'MonitorsChanged', '/org/gnome/Mutter/DisplayConfig', null, Gio.DBusSignalFlags.NONE, picturesSoon);
settings.connect('changed', writeSoon);
const shared = Gio.File.new_for_path(SHARED).monitor_file(Gio.FileMonitorFlags.NONE, null);
shared.connect('changed', writeSoon);
write();
pictures();
// The light moves on, and photos can be prepared without a new wallpaper.
GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1800, () => {
    write();
    pictures();
    return GLib.SOURCE_CONTINUE;
});
globalThis.keep = [watched, shared];     // or they are collected with their signals
new GLib.MainLoop(null, false).run();
