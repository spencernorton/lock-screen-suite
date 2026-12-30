// Prepared wallpapers on disk, written by another program: one folder per
// photo, and index.json says which folder belongs to which file:
//   index.json               {"format": 1, "photos": {"/path/of/photo.jpg":
//                            {"pack": "<hex id>", "size": bytes, "mtime": seconds}}}
//   packs/<id>/meta.json     see below
//   packs/<id>/photo.avif    the photo as a 16:9 screen shows it
//   packs/<id>/<look>.avif   the same view as each of the other looks: day, cloudy,
//                            dawn, dusk, night, overcast, overcast-night, snow, snow-night
//   packs/<id>/maps.avif     red: 1 where there is sky. Green: 1 / (1 + distance) of the
//                            land, with its median distance as 1, and 0 in the sky
// meta.json:
//   format    1
//   kind      'landscape'. Any other kind is shown as it is
//   own       the look the photo itself has; it needs no picture of its own
//   sky       how much of the picture is sky, 0 to 1
//   near      distance of the nearest land in the same measure, taken to be nine metres
//   horizon   height of the farthest land in the picture, 0 at the top to 1 at the bottom
//   air       for every look, the colour of the far air: [red, green, blue], each 0 to 1

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

const HOME = GLib.build_filenamev([GLib.get_user_data_dir(), 'living-wallpaper']);
const FORMAT = 1;
const AT_ONCE = 3;

function readJson(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return null;
    }
}

export class SceneLibrary {
    constructor() {
        this._photos = null;
        this._packs = new Map();
        this._images = new Map();
        this._queue = [];
        this._loading = 0;
        this._round = 0;        // goes up when everything so far is let go
    }

    /** Read the index again, as when the screen locks. */
    refresh() {
        this._photos = null;
        this._packs.clear();
    }

    _read() {
        if (!this._photos) {
            const index = readJson(GLib.build_filenamev([HOME, 'index.json']));
            this._photos = index?.format === FORMAT ? index.photos ?? {} : {};
        }
        return this._photos;
    }

    /** Whether any photo is prepared here. */
    get empty() {
        return Object.keys(this._read()).length === 0;
    }

    /** The prepared pack for a picture file, or null when there is none for it as it is now. */
    find(path) {
        if (!path)
            return null;
        const entry = this._read()[path];
        if (!entry || !/^[0-9a-f]+$/.test(entry.pack))
            return null;
        if (!this._packs.has(path))
            this._packs.set(path, this._load(path, entry));
        return this._packs.get(path);
    }

    _load(path, entry) {
        try {
            const info = Gio.File.new_for_path(path)
                .query_info('standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_size() !== entry.size || info.get_attribute_uint64('time::modified') !== entry.mtime)
                return null;
        } catch {
            return null;
        }
        const folder = GLib.build_filenamev([HOME, 'packs', entry.pack]);
        const meta = readJson(GLib.build_filenamev([folder, 'meta.json']));
        return meta?.format === FORMAT && meta.kind === 'landscape' ? {folder, meta} : null;
    }

    /**
     * A picture as a GPU texture, null while it loads, or false when it cannot
     * be read. Mutter's own wallpaper loader decodes it off the main thread. `ready` is called when
     * it arrives. Handing a 4K picture to the GPU takes a frame or two, so
     * they come a few at a time instead of all at once under the moving clock.
     */
    texture(file, ready) {
        const path = file.get_path();
        if (!this._images.has(path)) {
            this._images.set(path, null);
            this._queue.push({file, path, ready});
            this._next();
        }
        const image = this._images.get(path);
        if (!image?.is_loaded())
            return null;
        return image.get_success() ? image.get_texture() : false;
    }

    _next() {
        if (this._loading >= AT_ONCE || this._queue.length === 0)
            return;
        this._loading++;
        const {file, path, ready} = this._queue.shift();
        const image = Meta.BackgroundImageCache.get_default().load(file);
        this._images.set(path, image);
        const arrived = () => {
            this._loading--;
            this._next();
            ready();
        };
        if (image.is_loaded()) {
            arrived();
            return;
        }
        const round = this._round;
        const id = image.connect('loaded', () => {
            image.disconnect(id);
            // Mutter hands out the same image again while it loads, so ask for the round.
            if (round === this._round)
                arrived();
        });
    }

    /** Let go of the pictures, so the GPU memory is free while the desktop is in use. */
    release() {
        this._images.clear();
        this._queue = [];
        this._loading = 0;
        this._round++;
    }
}

// Which picture is on each monitor. Wallpaper Suite spans one picture made of
// several over all monitors and keeps the list; otherwise it is the system
// wallpaper, when that is a single picture filling each screen.
export class PhotoFinder {
    constructor(own) {
        this._own = own;
        const suite = 'org.gnome.shell.extensions.wallpaper-suite';
        this._suite = Gio.SettingsSchemaSource.get_default().lookup(suite, true)
            ? new Gio.Settings({schema_id: suite}) : null;
        this._system = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    }

    // GNOME's lock screen shows the desktop's wallpaper, in dark style the dark one.
    get _uri() {
        const dark = this._interface.get_string('color-scheme') === 'prefer-dark';
        return this._system.get_string(dark ? 'picture-uri-dark' : 'picture-uri');
    }

    /** The picture file on a monitor, whatever its shape. With several in one it is the whole picture. */
    fileFor(index) {
        return this._own(index) ?? Gio.File.new_for_uri(this._uri);
    }

    pathFor(index, monitor) {
        // shortcut: packs are cut for 16:9; other shapes show the photo as it is
        if (Math.abs(monitor.width / monitor.height - 16 / 9) > 0.02)
            return null;
        const own = this._own(index);
        if (own)
            return own.get_path();
        const uri = this._uri;
        const options = this._system.get_string('picture-options');
        if (options === 'zoom')
            return Gio.File.new_for_uri(uri).get_path();
        if (options !== 'spanned' || !this._suite || !uri.includes('/wallpaper-suite/'))
            return null;
        const place = `${monitor.width}x${monitor.height}+${monitor.x}+${monitor.y}`;
        const fill = this._suite.get_value('monitor-modes').deepUnpack()[place] ?? 'zoom';
        return fill === 'zoom' ? this._suite.get_value('monitor-assignments').deepUnpack()[place] ?? null : null;
    }
}
