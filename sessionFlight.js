// Prepare per-monitor 16-bit blurred backdrops while the startup UI is still
// transparent. GNOME completes its own startup and display registration as
// usual, then all connected monitors animate into the live desktop together
// once extensions finish loading and the frame clock is active.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createLockBlurEffect} from './blurEffect.js';
import {startArrival} from './desktopFlight.js';
import {
    resolveStyle,
    scaleDuration,
    styleDuration,
} from './transitionMath.js';

const STABLE_US = 80 * 1000;
let claimed = false;

function makeLayer(settings, layout, index) {
    const {x, y, width, height} = layout.monitors[index];
    const source = layout._bgManagers[index]?.backgroundActor;
    if (!source)
        throw new Error(`Monitor ${index} wallpaper is not ready`);

    const isPrimary = index === layout.primaryIndex;
    const layer = new St.Widget({
        name: isPrimary ? 'lss-desktop-arrival' : 'lss-side-backdrop',
        x,
        y,
        width,
        height,
        reactive: false,
        clip_to_allocation: true,
        style: 'background-color: #111923;',
    });
    const backdrop = new Clutter.Clone({
        source,
        width,
        height,
        reactive: false,
    });
    const scale = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
    const blur = createLockBlurEffect();
    blur.radius = settings.get_int('wallpaper-blur-radius') * scale;
    blur.brightness = 1 - settings.get_int('wallpaper-dim-percent') / 100;
    backdrop.add_effect_with_name('blur', blur);
    layer.add_child(backdrop);
    return {monitorIndex: index, isPrimary, layer, backdrop};
}

export function installSessionFlight(settings) {
    const layout = Main.layoutManager;
    const style = resolveStyle(settings.get_string('unlock-animation-style'));
    const group = layout.uiGroup;
    if (claimed || !layout._startingUp || layout._startInOverview || Main.sessionMode.isGreeter)
        return null;

    claimed = true;
    const st = St.Settings.get();
    const signals = [];
    const entries = [];
    let primaryLayer = null;
    let flight = null;
    let settle = null;
    let timeout = 0;
    let done = false;

    const listen = (obj, event, cb) => signals.push([obj, obj.connect(event, cb)]);
    const finish = () => {
        if (done)
            return;
        done = true;
        for (const [obj, id] of signals.splice(0))
            obj.disconnect(id);
        if (timeout) {
            GLib.source_remove(timeout);
            timeout = 0;
        }
        settle?.stop();
        flight?.cancel();
        for (const entry of entries.splice(0))
            entry.layer.destroy();
        settle = null;
        flight = null;
        primaryLayer = null;
    };
    const blocked = () => !st.enable_animations || Main.sessionMode.isGreeter ||
        Main.sessionMode.isLocked || Main.screenShield?.locked || Main.overview.visible;

    const raise = () => {
        // Later startup handlers (e.g. dock/panel addChrome) can restack
        // chrome above our layers. Keep all monitor overlays immediately below
        // global.top_window_group on every paint until handoff completes.
        if (!primaryLayer || global.top_window_group.get_parent() !== group)
            return;
        if (primaryLayer.get_next_sibling() !== global.top_window_group)
            group.set_child_below_sibling(primaryLayer, global.top_window_group);
        let above = primaryLayer;
        for (const entry of entries) {
            if (entry.layer === primaryLayer)
                continue;
            if (entry.layer.get_next_sibling() !== above)
                group.set_child_below_sibling(entry.layer, above);
            above = entry.layer;
        }
    };

    const prepare = () => {
        // Once the user has seen the native entrance, never cover it again.
        if (done || blocked() || !layout._startingUp || !layout.primaryMonitor || layout._startInOverview ||
            group.opacity !== 0 || group.scale_x !== 0.75 || group.scale_y !== 0.75)
            return finish();
        try {
            // Create a clipped 16-bit blurred layer for every monitor before
            // exposing uiGroup so the blur pyramids build on the first startup
            // paint prior to startup-complete and the desktop transition.
            const primaryEntry = makeLayer(settings, layout, layout.primaryIndex);
            primaryLayer = primaryEntry.layer;
            entries.push(primaryEntry);
            group.insert_child_below(primaryLayer, global.top_window_group);

            for (const monitor of layout.monitors) {
                if (monitor.index === layout.primaryIndex)
                    continue;
                const sideEntry = makeLayer(settings, layout, monitor.index);
                entries.push(sideEntry);
                group.insert_child_below(sideEntry.layer, primaryLayer);
            }

            listen(layout, 'monitors-changed', finish);
            listen(Main.sessionMode, 'updated', () => {
                if (blocked())
                    finish();
            });
            listen(st, 'notify::enable-animations', finish);
            listen(Main.overview, 'showing', finish);
            if (Main.screenShield)
                listen(Main.screenShield, 'locked-changed', finish);
            listen(global.stage, 'before-paint', raise);

            // Never strand a layer if startup, logind or the frame clock stalls.
            timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 7000, () => {
                timeout = 0;
                finish();
                return GLib.SOURCE_REMOVE;
            });

            // Cancel only Shell's stock 0.75 -> 1 startup zoom under the
            // opaque blurred backdrops; its promise resolves normally.
            for (const key of ['scale-x', 'scale-y', 'opacity'])
                group.remove_transition(key);
            group.set({scale_x: 1, scale_y: 1, opacity: 255});
        } catch (error) {
            finish();
            console.warn('Could not prepare desktop arrival: ' + error.message);
        }
    };

    const start = async () => {
        if (!primaryLayer || blocked())
            return finish();

        // Yield immediately on deliberate input. Only the event type matters.
        listen(global.stage, 'captured-event', (_stage, event) => {
            switch (event.type()) {
            case Clutter.EventType.BUTTON_PRESS:
            case Clutter.EventType.TOUCH_BEGIN:
            case Clutter.EventType.SCROLL:
            case Clutter.EventType.KEY_PRESS:
                finish();
                break;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Wait for startup extensions (e.g. dock) offstage so the captured
        // desktop includes the dock and startup work cannot hitch the motion.
        try {
            await Main.extensionManager._initializationPromise;
        } catch {
            // A failed extension must not hold up the desktop.
        }
        if (done || !primaryLayer || blocked())
            return finish();

        try {
            const hasSeat = GLib.access('/run/systemd/seats', 0) >= 0;
            let readyAt = 0;
            let previous = 0;
            let frames = 0;
            settle = new Clutter.Timeline({actor: primaryLayer, duration: 1000, repeat_count: -1});
            settle.connect('new-frame', () => {
                if (done || flight)
                    return;
                const active = Main.screenShield?._loginSession?.Active;
                if (!primaryLayer.mapped || active === false || (hasSeat && active !== true)) {
                    frames = 0;
                    return;
                }
                const now = GLib.get_monotonic_time();
                if (!frames || now - previous > STABLE_US) {
                    frames = 0;
                    readyAt = now + STABLE_US;
                }
                previous = now;
                if (++frames < 3 || now < readyAt)
                    return;
                if (blocked())
                    return finish();
                settle.stop();
                if (timeout) {
                    GLib.source_remove(timeout);
                    timeout = 0;
                }
                try {
                    const liveStyle = resolveStyle(settings.get_string('unlock-animation-style'));
                    const duration = scaleDuration(
                        styleDuration(liveStyle),
                        settings.get_string('animation-speed'),
                        true
                    );
                    flight = startArrival(entries, liveStyle, duration, finish);
                    console.log(
                        `[lock-screen-suite] Active desktop started ${liveStyle} ` +
                        `across ${entries.length} monitor(s) (${duration} ms)`
                    );
                } catch (error) {
                    finish();
                    console.warn('Could not animate desktop arrival: ' + error.message);
                }
            });
            settle.start();
        } catch (error) {
            finish();
            console.warn('Could not start desktop arrival: ' + error.message);
        }
    };

    listen(layout, 'startup-complete', start);
    if (group.get_transition('scale-x'))
        prepare();
    else
        listen(layout, 'startup-prepared', prepare);
    return finish;
}
