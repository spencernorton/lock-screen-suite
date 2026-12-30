import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {exercise, disabled} from './exercise.js';

const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));
const expect = (condition, message) => {
    if (!condition)
        throw new Error(message);
};

const findArrival = () => Main.uiGroup.get_children()
    .find(actor => actor.name === 'lss-desktop-arrival');

const findAllLayers = () => Main.uiGroup.get_children()
    .filter(actor => actor.name === 'lss-desktop-arrival' || actor.name === 'lss-side-backdrop');

const findPlane = layer => layer?.get_children?.()
    .find(c => c.name === 'lss-transition-viewport')
    ?.get_first_child() ?? null;

export default class RuntimeProbe extends Extension {
    enable() {
        if (this._started)
            return;
        this._started = true;

        this._startup = {
            scaled: 0,
            exposed: 0,
            covered: 0,
            above: 0,
            activeMonitors: new Set(),
            capturedMonitors: new Set(),
            tilted: false,
            landed: false,
            failedEffects: 0,
            late: false,
        };
        // On a busy computer Shell can begin its own entrance before the extension
        // has loaded. The extension must then leave that entrance alone.
        const uuid = GLib.getenv('RUNTIME_EXTENSION_UUID');
        this._stateId = Main.extensionManager.connect('extension-state-changed', (manager, {uuid: changed, state}) => {
            if (changed !== uuid || state !== 1)
                return;
            manager.disconnect(this._stateId);
            this._stateId = 0;
            const {uiGroup} = Main;
            this._startup.late = !Main.layoutManager._startingUp ||
                Boolean(uiGroup.get_transition('scale-x')) && (uiGroup.scale_x !== 0.75 || uiGroup.opacity !== 0);
        });
        this._paintId = global.stage.connect('after-paint', () => {
            const group = Main.uiGroup;
            const seen = this._startup;
            if (!group.mapped || group.opacity === 0)
                return;
            if (group.scale_x !== 1 || group.scale_y !== 1 || group.opacity !== 255)
                seen.scaled++;
            const layer = findArrival();
            if (!layer?.mapped) {
                if (!seen.landed)
                    seen.exposed++;
                return;
            }
            if (layer.get_next_sibling() !== global.top_window_group)
                seen.above++;
            if (!seen.tilted && layer.opacity !== 255)
                seen.exposed++;

            const layers = findAllLayers();
            let primaryPlane = null;
            for (const monLayer of layers) {
                const plane = findPlane(monLayer);
                if (!plane?.mapped)
                    continue;
                if (monLayer === layer)
                    primaryPlane = plane;
                const fx = plane._lssTransitionEffect;
                const st = plane._lssAnimState;
                if (fx?.failed)
                    seen.failedEffects++;
                if (fx?.captured)
                    seen.capturedMonitors.add(plane._lssMonitorIndex);
                if (st && st.planeOpacity > 0.15)
                    seen.activeMonitors.add(plane._lssMonitorIndex);
            }
            if (!primaryPlane) {
                seen.covered++;
            } else {
                const st = primaryPlane._lssAnimState;
                if (st && st.planeOpacity > 0.2) {
                    seen.tilted ||= st.pitchDeg > 15 && st.scale < 0.75;
                    seen.landed ||= seen.tilted && st.pitchDeg < 8 && st.scale > 0.9;
                }
            }
        });
        const run = () => this.runChecks()
            .then(() => console.log('RUNTIME-ACCEPTANCE result: pass'))
            .catch(error => console.log(`RUNTIME-ACCEPTANCE result: fail: ${error}\n${error.stack}`))
            .finally(() => {
                this._stopWatching();
                console.log('RUNTIME-ACCEPTANCE done');
            });
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', run, this);
        else
            run();
    }

    _stopWatching() {
        if (this._stateId)
            Main.extensionManager.disconnect(this._stateId);
        this._stateId = 0;
        if (this._paintId)
            global.stage.disconnect(this._paintId);
        this._paintId = 0;
        if (this._chrome) {
            Main.layoutManager.removeChrome(this._chrome);
            this._chrome.destroy();
            this._chrome = null;
        }
    }

    disable() {
        this._stopWatching();
        Main.layoutManager.disconnectObject(this);
    }

    // The desktop flying in once the session has started.
    async _checkArrival(monitorCount) {
        if (this._startup.late) {
            this._stopWatching();
            expect(!findArrival(), 'Arrival covered an entrance that had begun');
            console.log('RUNTIME-ACCEPTANCE the extension loaded after the entrance had begun and left it alone');
            return;
        }
        let tilted = false;
        let approached = false;
        for (let i = 0; i < 180; i++) {
            await wait(20);
            const layer = findArrival();
            if (!layer && approached)
                break;
            if (!layer)
                continue;
            expect(!layer.reactive, 'Arrival intercepted desktop input');
            const plane = findPlane(layer);
            if (!plane?.mapped)
                continue;
            if (GLib.access('/run/systemd/seats', 0) >= 0)
                expect(Main.screenShield?._loginSession?.Active === true,
                    'Descent began before the desktop session was active');
            if (!this._chrome) {
                this._chrome = new Clutter.Actor({width: 1, height: 1, reactive: false});
                Main.layoutManager.addChrome(this._chrome);
            }
            const st = plane._lssAnimState;
            if (st && st.planeOpacity > 0.2) {
                tilted ||= st.pitchDeg > 15 && st.scale < 0.75;
                approached ||= tilted && st.pitchDeg < 8 && st.scale > 0.85;
            }
        }
        this._stopWatching();
        const {scaled, exposed, covered, above, landed, activeMonitors, capturedMonitors, failedEffects} = this._startup;
        expect(!scaled && !exposed, `Desktop revealed before Dive (scaled=${scaled}, exposed=${exposed})`);
        expect(!above, `Desktop chrome appeared above the arrival on ${above} paints`);
        expect(covered && landed, 'No continuous wallpaper-to-desktop handoff');
        expect(tilted && approached, 'No visible dive after startup');
        expect(failedEffects === 0, `DesktopTransitionEffect failed ${failedEffects} time(s)`);
        expect(capturedMonitors.size === monitorCount,
            `Captured ${capturedMonitors.size}/${monitorCount} monitor GPU snapshots`);
        expect(activeMonitors.size === monitorCount,
            `Animated ${activeMonitors.size}/${monitorCount} monitors during arrival`);
    }

    async runChecks() {
        const uuid = GLib.getenv('RUNTIME_EXTENSION_UUID');
        const manager = Main.extensionManager;
        const extension = () => manager.lookup(uuid);
        const state = async expected => {
            for (let i = 0; i < 50; i++) {
                if (extension()?.state === expected)
                    return;
                if (extension()?.state === 3 && extension()?.error)
                    throw new Error(`Extension failed: ${extension().error}`);
                await wait(100);
            }
            throw new Error(`Extension state ${extension()?.state}, expected ${expected}: ${extension()?.error}`);
        };
        await state(1);

        const monitorCount = Main.layoutManager.monitors.length;
        if (global.settings.settings_schema.has_key('start-in-overview'))
            await this._checkArrival(monitorCount);
        else
            console.log('RUNTIME-ACCEPTANCE this Shell starts in the overview, which keeps its own entrance');
        expect(findAllLayers().length === 0, 'Arrival layers survived completion');

        const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        desktop.set_boolean('enable-animations', false);
        Main.overview.hide();
        await exercise(extension().stateObj, {wait, expect, phase: 'initial'});
        manager.disableExtension(uuid);
        await state(2);
        await disabled({wait, expect});
        manager.enableExtension(uuid);
        await state(1);
        await exercise(extension().stateObj, {wait, expect, phase: 'reenabled'});
        expect(!findArrival(), 'Arrival replayed on extension enable');
        console.log(
            `RUNTIME-ACCEPTANCE ${uuid}: ${monitorCount} monitor(s) animated & GPU-captured, ` +
            'loaded, exercised, disabled and exercised again'
        );
    }
}
