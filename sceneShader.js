// How the lock screen draws, as plain files in scene/: the shaders and the weather
// tables, so a settings app can draw its preview with the same files and show what
// the lock screen does. Raise `format` in scene.json when a file needs something
// from its reader that it did not need before.
//
// A prepared wallpaper (see sceneLibrary.js) is drawn in four passes: DEVELOP
// blends the photo's re-lit versions for the light and weather and SKY finds the
// clouds in the result, both redrawn only when those change. FOG works out how
// far the eye reaches at half size, and WEATHER adds everything that moves.
//
// Pictures are bound in the order each pass names its samplers. TRANSITION brings the
// desktop in after unlocking, and the BLUR passes are for the password prompt.
//
// The files are read once, when the extension loads. One that cannot be read
// stops only what draws with it.

import GLib from 'gi://GLib';

const read = name => {
    const [path] = GLib.filename_from_uri(GLib.Uri.resolve_relative(import.meta.url, `scene/${name}`, GLib.UriFlags.NONE));
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
};

// Cogl wants the functions and the body of main() apart.
function shader(name) {
    const text = read(`${name}.glsl`).replace(/^#include "(.+)"$/m, (_line, part) => read(part));
    const [declarations, code] = text.split('\nvoid main() {\n');
    return {declarations, code: code.slice(0, code.lastIndexOf('}'))};
}

const parts = {};
function keep(name, load) {
    try {
        parts[name] = {value: load(name)};
    } catch (error) {
        parts[name] = {error};
    }
}
for (const name of ['develop', 'sky', 'fog', 'weather', 'transition', 'blur-down', 'blur-up', 'blur-out'])
    keep(name, shader);
keep('tables', () => JSON.parse(read('scene.json')));

/** A shader by the name of its file, or the 'tables'. Throws when it could not be read. */
export function part(name) {
    const {value, error} = parts[name];
    if (error)
        throw new Error(`scene/ ${name}: ${error}`);
    return value;
}
