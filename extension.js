// Lock Screen Suite — entry point.
//
// Lifecycle:
//   enable()  → load settings, install UnlockDialog patches, hook live dialog if any.
//   disable() → uninstall patches, restore live dialog if any.

import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {LockScreenCustomizer} from './lockScreen.js';
import {installSessionFlight} from './sessionFlight.js';

// Before 3.0 every clock was digital. Whoever had styled it keeps it.
const DIGITAL_ONLY = ['clock-24h', 'clock-font-weight', 'clock-color', 'clock-letter-spacing'];
function keepStyledClock(settings) {
    const chosen = key => settings.get_user_value(key) !== null;
    if (!chosen('clock-face') && DIGITAL_ONLY.some(chosen))
        settings.set_string('clock-face', 'digital');
}

export default class LockScreenSuiteExtension extends Extension {
    enable() {
        if (GLib.getenv('GNOME_SHELL_DEV_HARNESS') === '1')
            return;
        this._settings = this.getSettings();
        keepStyledClock(this._settings);
        this._customizer = new LockScreenCustomizer({
            settings: this._settings,
            extensionPath: this.path,
        });
        this._customizer.enable();
        this._restoreStartup = installSessionFlight(this._settings);
    }

    disable() {
        this._restoreStartup?.();
        this._restoreStartup = null;
        this._customizer?.disable();
        this._customizer = null;
        this._settings = null;
    }
}
