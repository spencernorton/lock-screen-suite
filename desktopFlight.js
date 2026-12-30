// Multi-monitor 120 Hz GPU-accelerated desktop transition engine shared
// between screen unlock and fresh session sign-in.
//
// Captures each ready monitor's desktop once into a GPU texture via
// DesktopTransitionEffect, pre-warms both capture and output shader behind
// the opaque blurred wallpaper before starting the timeline, and drives every
// monitor in lockstep with whole-operation exception/timeout safety.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createDesktopTransitionEffect} from './desktopEffect.js';
import {monitorLayoutMetrics, monitorTransitionState} from './transitionMath.js';

// Include window drop shadows extending up to 96 logical px across monitor seams.
const SHADOW_MARGIN_PX = 96;

function collectDesktopSources() {
    const sources = [];
    for (const child of global.window_group.get_children()) {
        if (child === Main.layoutManager._backgroundGroup)
            sources.push(...child.get_children());
        else if (child.get_meta_window?.() && child.mapped)
            sources.push(child);
    }
    if (Main.layoutManager.panelBox)
        sources.push(Main.layoutManager.panelBox);
    for (const child of Main.uiGroup.get_children()) {
        if (['xdockContainer', 'dashtodockContainer'].includes(child.name))
            sources.push(child);
    }
    return sources;
}

function addMonitorDesktop(plane, monitor, sources) {
    let hasBackground = false;
    const bgGroup = Main.layoutManager._backgroundGroup;
    for (const source of sources) {
        if (!source?.visible || source.width < 1 || source.height < 1)
            continue;
        const [x, y] = source.get_transformed_position();
        const [width, height] = source.get_transformed_size();
        const isWindow = Boolean(source.get_meta_window?.());
        const pad = isWindow ? SHADOW_MARGIN_PX : 0;
        if (x - pad >= monitor.x + monitor.width || x + width + pad <= monitor.x ||
            y - pad >= monitor.y + monitor.height || y + height + pad <= monitor.y)
            continue;
        plane.add_child(new Clutter.Clone({
            source,
            width,
            height,
            x: x - monitor.x,
            y: y - monitor.y,
            reactive: false,
        }));
        if (bgGroup?.contains(source))
            hasBackground = true;
    }
    return hasBackground;
}

function findDialogBackdrop(bgChildren, monitor, index) {
    for (const child of bgChildren) {
        if (Math.abs(child.x - monitor.x) <= 2 && Math.abs(child.y - monitor.y) <= 2)
            return child;
    }
    return bgChildren[index] ?? null;
}

function hasMonitorAbove(monitors, target) {
    for (const other of monitors) {
        if (other === target)
            continue;
        const horizOverlap = other.x < target.x + target.width && other.x + other.width > target.x;
        if (horizOverlap && other.y + other.height <= target.y + 2)
            return true;
    }
    return false;
}

function applyFallbackTransform(plane, monitor, state) {
    plane.set_pivot_point(0.5, 0.5);
    plane.set({
        scale_x: state.scale,
        scale_y: state.scale,
        translation_x: monitor.width * state.offsetX,
        translation_y: monitor.height * state.offsetY,
        opacity: Math.round(255 * state.planeOpacity),
    });
}

export function startFlight(dialog, group, style, duration, onComplete) {
    return animateAllMonitors({dialog, group, entries: null, style, duration, onComplete});
}

export function startArrival(entries, style, duration, onComplete) {
    const primary = entries.find(e => e.isPrimary) ?? entries[0];
    return animateAllMonitors({
        dialog: null,
        group: primary?.layer ?? null,
        entries,
        style,
        duration,
        onComplete,
    });
}

function animateAllMonitors({dialog, group, entries, style, duration, onComplete}) {
    const layout = Main.layoutManager;
    const monitors = layout.monitors ?? [];
    if (!monitors.length || !group)
        throw new Error('No monitors available for transition');

    const safeDuration = Math.max(16, Math.round(duration));
    const primaryIndex = layout.primaryIndex ?? 0;
    const metrics = monitorLayoutMetrics(monitors, primaryIndex);
    const sources = collectDesktopSources();
    const dialogBgChildren = dialog?._backgroundGroup?.get_children?.() ?? [];

    const prompt = dialog?._promptBox ?? null;
    const menu = dialog?._menuButtons ?? null;
    const brand = dialog?._lssBrand ?? null;
    const menuOpacity = menu?.opacity ?? 255;
    const brandOpacity = brand?.opacity ?? 255;
    const promptState = prompt ? {
        opacity: prompt.opacity,
        scaleX: prompt.scale_x,
        scaleY: prompt.scale_y,
        translationY: prompt.translation_y,
        pivot: prompt.get_pivot_point(),
    } : null;
    const groupOpacity = group.opacity;

    const lanes = [];
    const watchedDestroyActors = [];
    const entryByMonitor = new Map((entries ?? []).map(e => [e.monitorIndex, e]));

    let timeline = null;
    let prewarmPaintId = 0;
    let prewarmTimerId = 0;
    let timeoutId = 0;
    let done = false;
    let started = false;
    let currentProgress = 0;
    let builtLaneCount = 0;

    let frameCount = 0;
    let firstFrameUs = 0;
    let lastFrameUs = 0;
    let maxGapUs = 0;

    function activateLaneFallback(lane) {
        if (done)
            return;
        const state = monitorTransitionState(currentProgress, style, lane.meta);
        applyFallbackTransform(lane.plane, lane.monitor, state);
        if (lane.effect)
            lane.effect.allowActorFallback = true;
    }

    function buildLanes() {
        let primaryReady = false;
        for (let i = 0; i < monitors.length; i++) {
            const monitor = monitors[i];
            const meta = metrics[i];
            const arrivalEntry = entryByMonitor.get(i) ?? null;

            const viewport = new Clutter.Actor({
                name: 'lss-transition-viewport',
                x: dialog ? monitor.x : 0,
                y: dialog ? monitor.y : 0,
                width: monitor.width,
                height: monitor.height,
                clip_to_allocation: true,
                reactive: false,
                layout_manager: new Clutter.FixedLayout(),
            });
            const plane = new Clutter.Actor({
                name: 'lss-transition-plane',
                width: monitor.width,
                height: monitor.height,
                clip_to_allocation: true,
                reactive: false,
                layout_manager: new Clutter.FixedLayout(),
            });

            const hasBg = addMonitorDesktop(plane, monitor, sources);
            if (meta.isPrimary)
                primaryReady = hasBg;
            // Require a valid desktop wallpaper on every lane so a secondary
            // monitor never freezes an empty/wallpaper-less snapshot.
            if (!hasBg) {
                viewport.destroy();
                continue;
            }

            const effect = createDesktopTransitionEffect();
            if (effect)
                plane.add_effect(effect);
            else
                plane.opacity = 0;
            plane._lssTransitionEffect = effect;
            plane._lssMonitorIndex = i;
            viewport.add_child(plane);

            let backdropWidget = null;
            let backdropEffect = null;
            let initialZoom = 1.0;
            let initialTransY = 0;
            let allowBackdropSlide = false;
            if (dialog) {
                backdropWidget = findDialogBackdrop(dialogBgChildren, monitor, i);
                const fx = backdropWidget?.get_effect?.('blur') ?? null;
                if (fx && !fx._failed && 'zoom' in fx) {
                    backdropEffect = fx;
                    initialZoom = fx.zoom;
                }
                initialTransY = backdropWidget?.translation_y ?? 0;
                // Dialog backdrops are not individually wrapped in a stationary
                // clip container; skip vertical slide translation if another
                // monitor sits directly above this one.
                allowBackdropSlide = !hasMonitorAbove(monitors, monitor);
                dialog.insert_child_above(viewport, dialog._backgroundGroup);
            } else if (arrivalEntry?.layer) {
                backdropWidget = arrivalEntry.backdrop ?? arrivalEntry.layer.get_first_child();
                const fx = backdropWidget?.get_effect?.('blur') ?? null;
                if (fx && !fx._failed && 'zoom' in fx) {
                    backdropEffect = fx;
                    initialZoom = fx.zoom;
                }
                initialTransY = backdropWidget?.translation_y ?? 0;
                // sessionFlight wraps each monitor backdrop in a stationary
                // monitor-clipped layer.
                allowBackdropSlide = true;
                arrivalEntry.layer.add_child(viewport);
            } else {
                viewport.destroy();
                continue;
            }

            const lane = {
                index: i,
                monitor,
                meta,
                viewport,
                plane,
                effect,
                backdropWidget,
                backdropEffect,
                initialZoom,
                initialTransY,
                allowBackdropSlide,
            };
            if (effect)
                effect.onFailed = () => activateLaneFallback(lane);
            lanes.push(lane);
        }

        builtLaneCount = lanes.length;
        if (!primaryReady || lanes.length === 0)
            throw new Error('Desktop is not ready');
    }

    function applyFrame(progress) {
        currentProgress = progress;
        let primaryState = null;
        for (const lane of lanes) {
            const state = monitorTransitionState(progress, style, lane.meta);
            if (lane.meta.isPrimary)
                primaryState = state;
            lane.plane._lssAnimState = state;

            if (lane.effect && !lane.effect.failed) {
                lane.effect.setState(state);
            } else {
                applyFallbackTransform(lane.plane, lane.monitor, state);
                if (lane.effect && !lane.effect.allowActorFallback)
                    lane.effect.allowActorFallback = true;
            }

            if (lane.backdropEffect && !lane.backdropEffect._failed)
                lane.backdropEffect.zoom = lane.initialZoom * state.backdropZoom;

            if (lane.backdropWidget && lane.allowBackdropSlide) {
                const targetY = lane.initialTransY + lane.monitor.height * state.backdropOffsetY;
                if (Math.abs(lane.backdropWidget.translation_y - targetY) > 0.25)
                    lane.backdropWidget.translation_y = targetY;
            }
        }

        const ps = primaryState ?? monitorTransitionState(progress, style, metrics[0]);
        if (prompt?.visible) {
            prompt.set_pivot_point(0.5, 0.5);
            prompt.set({
                opacity: Math.round(promptState.opacity * ps.promptOpacity / 255),
                scale_x: ps.promptScale,
                scale_y: ps.promptScale,
                translation_y: ps.promptOffset * (layout.primaryMonitor?.height ?? 1080),
            });
        }
        if (brand)
            brand.opacity = Math.round(brandOpacity * ps.promptOpacity / 255);
        if (menu)
            menu.opacity = Math.round(menuOpacity * ps.promptOpacity / 255);
    }

    function clearPrewarm() {
        if (prewarmPaintId) {
            global.stage.disconnect(prewarmPaintId);
            prewarmPaintId = 0;
        }
        if (prewarmTimerId) {
            GLib.source_remove(prewarmTimerId);
            prewarmTimerId = 0;
        }
    }

    function dispose(complete) {
        if (done)
            return;
        done = true;
        clearPrewarm();
        if (timeoutId) {
            GLib.source_remove(timeoutId);
            timeoutId = 0;
        }
        timeline?.stop();
        timeline = null;

        const primaryLane = lanes.find(l => l.meta.isPrimary) ?? lanes[0];
        if (primaryLane?.viewport) {
            Main.layoutManager.disconnectObject(primaryLane.viewport);
            St.Settings.get().disconnectObject(primaryLane.viewport);
            for (const watched of watchedDestroyActors.splice(0))
                watched.disconnectObject(primaryLane.viewport);
        }

        for (const lane of lanes.splice(0)) {
            if (lane.effect)
                lane.effect.onFailed = null;
            if (lane.backdropEffect && !lane.backdropEffect._failed)
                lane.backdropEffect.zoom = lane.initialZoom;
            if (lane.backdropWidget)
                lane.backdropWidget.translation_y = lane.initialTransY;
            lane.viewport.destroy();
        }

        group.opacity = groupOpacity;
        if (brand)
            brand.opacity = brandOpacity;
        if (menu)
            menu.opacity = menuOpacity;
        if (prompt && promptState) {
            prompt.set_pivot_point(promptState.pivot[0], promptState.pivot[1]);
            prompt.set({
                opacity: promptState.opacity,
                scale_x: promptState.scaleX,
                scale_y: promptState.scaleY,
                translation_y: promptState.translationY,
            });
        }

        if (complete) {
            if (frameCount > 0 && firstFrameUs > 0 && lastFrameUs >= firstFrameUs) {
                const elapsedMs = Math.round((lastFrameUs - firstFrameUs) / 1000);
                const maxGapMs = Math.round(maxGapUs / 100) / 10;
                const mode = dialog ? 'unlock' : 'arrival';
                console.log(
                    `[lock-screen-suite] ${mode} ${style}: ${frameCount} frames ` +
                    `across ${builtLaneCount}/${monitors.length} monitor(s) in ${elapsedMs} ms (max gap ${maxGapMs} ms)`
                );
            }
            onComplete();
        }
    }

    const finish = () => dispose(true);
    const cancel = () => dispose(false);

    function beginTimeline(fromTimeout = false) {
        if (done || started)
            return;
        started = true;
        clearPrewarm();

        try {
            if (fromTimeout) {
                // Never trigger a cold FBO capture mid-flight on any lane that
                // failed to paint during the pre-warm window.
                for (const lane of lanes) {
                    if (lane.effect && !lane.effect.captured && !lane.effect.failed) {
                        lane.effect.forceFallback();
                        activateLaneFallback(lane);
                    }
                }
            }

            const primaryLane = lanes.find(l => l.meta.isPrimary) ?? lanes[0];
            if (!primaryLane)
                return finish();

            timeline = new Clutter.Timeline({
                actor: primaryLane.viewport,
                duration: safeDuration,
            });
            timeline.connect('new-frame', () => {
                if (done)
                    return;
                try {
                    const now = GLib.get_monotonic_time();
                    if (!firstFrameUs)
                        firstFrameUs = now;
                    else
                        maxGapUs = Math.max(maxGapUs, now - lastFrameUs);
                    lastFrameUs = now;
                    frameCount++;
                    applyFrame(timeline.get_progress());
                } catch {
                    finish();
                }
            });
            timeline.connect('completed', () => {
                try {
                    applyFrame(1);
                } catch {
                    // Ignore final paint errors during teardown.
                }
                finish();
            });

            if (timeoutId)
                GLib.source_remove(timeoutId);
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, safeDuration + 350, () => {
                timeoutId = 0;
                finish();
                return GLib.SOURCE_REMOVE;
            });

            applyFrame(0);
            timeline.start();
        } catch (error) {
            console.warn(`[lock-screen-suite] Transition timeline failed: ${error}`);
            finish();
        }
    }

    try {
        buildLanes();
        const primaryLane = lanes.find(l => l.meta.isPrimary) ?? lanes[0];
        Main.layoutManager.connectObject('monitors-changed', finish, primaryLane.viewport);
        St.Settings.get().connectObject('notify::enable-animations', finish, primaryLane.viewport);

        const destroyTargets = dialog ? [dialog] : (entries ?? []).map(e => e.layer).filter(Boolean);
        if (!destroyTargets.includes(group))
            destroyTargets.push(group);
        for (const actor of destroyTargets) {
            actor.connectObject('destroy', cancel, primaryLane.viewport);
            watchedDestroyActors.push(actor);
        }

        // Whole-operation watchdog active before asynchronous pre-warm starts
        // so no async error or stalled stage paint can ever strand the user.
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, safeDuration + 600, () => {
            timeoutId = 0;
            finish();
            return GLib.SOURCE_REMOVE;
        });

        applyFrame(0);

        const needsPrewarm = lanes.some(l => l.effect && !l.effect.failed && !l.effect.captured);
        if (needsPrewarm) {
            prewarmPaintId = global.stage.connect('after-paint', () => {
                if (done || started)
                    return;
                const allReady = lanes.every(
                    l => !l.effect || l.effect.failed || l.effect.captured
                );
                if (allReady)
                    beginTimeline(false);
            });
            prewarmTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                prewarmTimerId = 0;
                beginTimeline(true);
                return GLib.SOURCE_REMOVE;
            });
            for (const lane of lanes)
                lane.plane.queue_redraw();
        } else {
            beginTimeline(false);
        }
    } catch (error) {
        cancel();
        throw error;
    }

    return {
        finish,
        cancel,
        get laneCount() {
            return builtLaneCount;
        },
        get frames() {
            return frameCount;
        },
    };
}
