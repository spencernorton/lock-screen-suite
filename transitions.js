// Smooth lock-screen, password-prompt, and desktop-reveal animations for
// GNOME Shell 48-50. Patches UnlockDialog and ScreenShield cleanly while
// active and restores every prototype and actor property on disable().

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as UnlockDialogModule from 'resource:///org/gnome/shell/ui/unlockDialog.js';

import {
    BASE_DURATIONS,
    dampedShakeKeyframes,
    easeOutCubic,
    promptTransitionState,
    resolveStyle,
    scaleDuration,
} from './transitionMath.js';

const CENTER_PIVOT = new Graphene.Point({x: 0.5, y: 0.5});

function animationsEnabled() {
    try {
        return St.Settings.get().enable_animations !== false;
    } catch {
        return true;
    }
}

function getStringSafe(settings, key, fallback) {
    try {
        return settings.get_string(key);
    } catch {
        return fallback;
    }
}

function getBooleanSafe(settings, key, fallback) {
    try {
        return settings.get_boolean(key);
    } catch {
        return fallback;
    }
}

function stopTimeline(holder, prop = '_lssBlurTimeline') {
    const tl = holder?.[prop];
    if (!tl)
        return;
    try {
        tl.stop();
    } catch {}
    holder[prop] = null;
}

function runBlurTimeline(holder, durationMs, onFrame, onDone) {
    stopTimeline(holder);
    if (durationMs <= 0) {
        try { onFrame(1); } catch {}
        try { onDone?.(); } catch {}
        return;
    }

    const timeline = new Clutter.Timeline({duration: durationMs});
    holder._lssBlurTimeline = timeline;
    timeline.connect('new-frame', () => {
        try {
            onFrame(timeline.get_progress());
        } catch {}
    });
    timeline.connect('stopped', (_tl, finished) => {
        if (holder._lssBlurTimeline === timeline)
            holder._lssBlurTimeline = null;
        if (finished) {
            try { onFrame(1); } catch {}
        }
        try { onDone?.(finished); } catch {}
    });
    timeline.start();
}

export class LockTransitionsController {
    constructor({settings, onBackdropFocus}) {
        this._settings = settings;
        this._onBackdropFocus = onBackdropFocus;

        this._origShowPrompt = null;
        this._origShowClock = null;
        this._origSetTransitionProgress = null;
        this._origEnsureAuthPrompt = null;
        this._origDialogFinish = null;

        this._shieldProto = null;
        this._origContinueDeactivate = null;
        this._origResetLockScreen = null;

        this._pendingIdleIds = new Set();
        this._unlockGeneration = 0;
        this._enabled = false;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        const self = this;
        const dialogProto = UnlockDialogModule.UnlockDialog.prototype;
        this._origShowPrompt = dialogProto._showPrompt;
        this._origShowClock = dialogProto._showClock;
        this._origSetTransitionProgress = dialogProto._setTransitionProgress;
        this._origEnsureAuthPrompt = dialogProto._ensureAuthPrompt;
        this._origDialogFinish = dialogProto.finish;

        dialogProto._showPrompt = function () {
            self._showPrompt(this);
        };

        dialogProto._showClock = function () {
            self._showClock(this);
        };

        dialogProto._setTransitionProgress = function (progress) {
            self._setTransitionProgress(this, progress);
        };

        dialogProto._ensureAuthPrompt = function () {
            self._origEnsureAuthPrompt.call(this);
            self._enhanceAuthPrompt(this);
        };

        dialogProto.finish = function (onComplete) {
            self._finishDialog(this, onComplete);
        };

        if (Main.screenShield) {
            const shieldProto = Object.getPrototypeOf(Main.screenShield);
            if (shieldProto && typeof shieldProto._continueDeactivate === 'function') {
                this._shieldProto = shieldProto;
                this._origContinueDeactivate = shieldProto._continueDeactivate;
                this._origResetLockScreen = shieldProto._resetLockScreen;

                shieldProto._continueDeactivate = function (animate) {
                    self._continueDeactivate(this, animate);
                };

                if (typeof this._origResetLockScreen === 'function') {
                    shieldProto._resetLockScreen = function (params) {
                        self._resetLockScreen(this, params);
                    };
                }
            }
        }
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._unlockGeneration++;

        for (const id of this._pendingIdleIds) {
            try { GLib.source_remove(id); } catch {}
        }
        this._pendingIdleIds.clear();

        if (Main.screenShield) {
            stopTimeline(Main.screenShield);
            if (Main.screenShield._lockDialogGroup) {
                Main.screenShield._lockDialogGroup.remove_all_transitions();
                Main.screenShield._lockDialogGroup.opacity = 255;
            }
        }

        const dialogProto = UnlockDialogModule.UnlockDialog.prototype;
        if (this._origShowPrompt)
            dialogProto._showPrompt = this._origShowPrompt;
        if (this._origShowClock)
            dialogProto._showClock = this._origShowClock;
        if (this._origSetTransitionProgress)
            dialogProto._setTransitionProgress = this._origSetTransitionProgress;
        if (this._origEnsureAuthPrompt)
            dialogProto._ensureAuthPrompt = this._origEnsureAuthPrompt;
        if (this._origDialogFinish)
            dialogProto.finish = this._origDialogFinish;

        if (this._shieldProto) {
            if (this._origContinueDeactivate)
                this._shieldProto._continueDeactivate = this._origContinueDeactivate;
            if (this._origResetLockScreen)
                this._shieldProto._resetLockScreen = this._origResetLockScreen;
        }

        this._origShowPrompt = null;
        this._origShowClock = null;
        this._origSetTransitionProgress = null;
        this._origEnsureAuthPrompt = null;
        this._origDialogFinish = null;
        this._shieldProto = null;
        this._origContinueDeactivate = null;
        this._origResetLockScreen = null;
    }

    decorateDialog(dialog) {
        if (!dialog)
            return;
        dialog._promptBox?.add_style_class_name('lss-prompt-styled');
        if (dialog._authPrompt)
            this._enhanceAuthPrompt(dialog);
        // Re-apply initial state cleanly at current adjustment progress.
        const progress = dialog._adjustment?.value ?? 0;
        this._setTransitionProgress(dialog, progress);
    }

    teardownDialog(dialog) {
        if (!dialog)
            return;
        try {
            dialog._promptBox?.remove_style_class_name('lss-prompt-styled');
            if (dialog._clock) {
                dialog._clock.translation_y = 0;
                dialog._clock.scale_x = 1;
                dialog._clock.scale_y = 1;
            }
            if (dialog._promptBox) {
                dialog._promptBox.translation_y = 0;
                dialog._promptBox.scale_x = 1;
                dialog._promptBox.scale_y = 1;
            }
            if (dialog._backgroundGroup) {
                for (const widget of dialog._backgroundGroup) {
                    widget.remove_all_transitions();
                    const effect = widget.get_effect('blur');
                    if (effect && 'zoom' in effect)
                        effect.zoom = 1.0;
                }
            }
        } catch {}
    }

    // ---- Clock <-> Password Prompt ----

    _speed() {
        return getStringSafe(this._settings, 'animation-speed', 'smooth');
    }

    _style() {
        return resolveStyle(getStringSafe(this._settings, 'unlock-animation-style', 'reveal'));
    }

    _backdropFocusEnabled() {
        return getBooleanSafe(this._settings, 'prompt-backdrop-focus', true);
    }

    _showPrompt(dialog) {
        dialog._ensureAuthPrompt();
        if (dialog._activePage === dialog._promptBox)
            return;

        dialog._activePage = dialog._promptBox;
        const animOn = animationsEnabled();
        const duration = scaleDuration(BASE_DURATIONS.promptOpen, this._speed(), animOn);
        if (duration <= 0) {
            dialog._adjustment.remove_transition('value');
            dialog._adjustment.value = 1;
            return;
        }
        dialog._adjustment.ease(1, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        });
    }

    _showClock(dialog) {
        if (dialog._activePage === dialog._clock)
            return;

        dialog._activePage = dialog._clock;
        const animOn = animationsEnabled();
        const duration = scaleDuration(BASE_DURATIONS.promptClose, this._speed(), animOn);
        if (duration <= 0) {
            dialog._adjustment.remove_transition('value');
            dialog._adjustment.value = 0;
            dialog._maybeDestroyAuthPrompt();
            return;
        }
        dialog._adjustment.ease(0, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => dialog._maybeDestroyAuthPrompt(),
        });
    }

    _setTransitionProgress(dialog, progress) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const state = promptTransitionState(progress, scaleFactor, {
            backdropFocus: this._backdropFocusEnabled(),
        });

        dialog._promptBox.visible = state.promptVisible;
        dialog._clock.visible = state.clockVisible;

        if (dialog._otherUserButton) {
            dialog._otherUserButton.set({
                reactive: progress > 0,
                can_focus: progress > 0,
            });
        }

        dialog._clock.set({
            opacity: state.clockOpacity,
            scale_x: state.clockScale,
            scale_y: state.clockScale,
            translation_y: state.clockTranslationY,
        });

        dialog._promptBox.set({
            opacity: state.promptOpacity,
            scale_x: state.promptScale,
            scale_y: state.promptScale,
            translation_y: state.promptTranslationY,
        });

        // Subtle internal stagger on AuthPrompt's user header and input pill.
        const authPrompt = dialog._authPrompt;
        if (authPrompt) {
            if (authPrompt._userWell) {
                authPrompt._userWell.set({
                    opacity: state.userOpacity,
                    translation_y: state.userTranslationY,
                });
            }
            if (authPrompt._mainBox) {
                authPrompt._mainBox.set({
                    opacity: state.inputOpacity,
                    translation_y: state.inputTranslationY,
                });
            }
        }

        if (dialog._menuButtons) {
            dialog._menuButtons.set({
                opacity: state.menuOpacity,
                scale_x: state.menuScale,
                scale_y: state.menuScale,
            });
        }

        this._onBackdropFocus?.(dialog, {
            progress,
            blurDelta: state.backdropBlurDelta,
            dimDelta: state.backdropDimDelta,
            scale: state.backdropScale,
        });
    }

    // ---- AuthPrompt feedback (responsive spinner + damped-spring shake) ----

    _enhanceAuthPrompt(dialog) {
        const prompt = dialog._authPrompt;
        if (!prompt || prompt._lssEnhanced)
            return;
        prompt._lssEnhanced = true;

        const self = this;

        // Faster, smooth spinner reveal (~160ms instead of stock 1000ms).
        if (typeof prompt.startSpinning === 'function') {
            prompt.startSpinning = function () {
                const spinner = this._spinner;
                if (!spinner)
                    return;
                const oldActor = this._defaultButtonWellActor;
                if (oldActor && oldActor !== spinner) {
                    oldActor.remove_all_transitions();
                    oldActor.opacity = 0;
                }
                spinner.remove_all_transitions();
                spinner.play();
                const animOn = animationsEnabled();
                const delay = scaleDuration(BASE_DURATIONS.spinnerDelay, self._speed(), animOn);
                const duration = scaleDuration(BASE_DURATIONS.spinnerFade, self._speed(), animOn);
                if (duration <= 0) {
                    spinner.opacity = 255;
                } else {
                    spinner.opacity = 0;
                    spinner.ease({
                        opacity: 255,
                        delay,
                        duration,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                }
                this._defaultButtonWellActor = spinner;
            };
        }

        // Replace linear wrong-password wiggle with a damped spring + brief error rim.
        const origFailed = prompt._onVerificationFailed?.bind(prompt);
        if (origFailed) {
            prompt._onVerificationFailed = function (userVerifier, serviceName, canRetry) {
                const wasQuerying = this._queryingService === serviceName;
                origFailed(userVerifier, serviceName, canRetry);
                if (wasQuerying && this._entry)
                    self._dampedShakeEntry(this._entry);
            };
        }

        // Clear error rim as soon as typing resumes.
        for (const entry of [prompt._passwordEntry, prompt._textEntry]) {
            if (!entry?.clutter_text)
                continue;
            entry.clutter_text.connectObject('text-changed', () => {
                entry.remove_style_class_name('lss-auth-error');
            }, prompt);
        }
    }

    _dampedShakeEntry(entry) {
        entry.remove_all_transitions();
        entry.translation_x = 0;
        entry.add_style_class_name('lss-auth-error');

        const frames = dampedShakeKeyframes(13, this._speed(), animationsEnabled());
        const step = index => {
            if (index >= frames.length || !entry.get_stage?.()) {
                entry.translation_x = 0;
                return;
            }
            const {offsetPx, durationMs} = frames[index];
            if (durationMs <= 0) {
                entry.translation_x = offsetPx;
                step(index + 1);
                return;
            }
            entry.ease({
                translation_x: offsetPx,
                duration: durationMs,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => step(index + 1),
            });
        };
        step(0);
    }

    _finishDialog(dialog, onComplete) {
        const proceed = () => {
            const animOn = animationsEnabled();
            const duration = scaleDuration(BASE_DURATIONS.authSuccessBeat, this._speed(), animOn);
            const promptBox = dialog._promptBox;
            if (!promptBox || !promptBox.visible || duration <= 0) {
                onComplete();
                return;
            }
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            let called = false;
            const done = () => {
                if (called)
                    return;
                called = true;
                onComplete();
            };
            promptBox.remove_all_transitions();
            promptBox.ease({
                opacity: 0,
                scale_x: 0.985,
                scale_y: 0.985,
                translation_y: -12 * scaleFactor,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: done,
            });
            if (dialog._menuButtons) {
                dialog._menuButtons.ease({
                    opacity: 0,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        };

        if (this._origDialogFinish)
            this._origDialogFinish.call(dialog, proceed);
        else
            proceed();
    }

    // ---- ScreenShield Lock-In & Desktop Reveal ----

    _scheduleIdle(fn) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pendingIdleIds.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._pendingIdleIds.add(id);
        return id;
    }

    _continueDeactivate(shield, animate) {
        const animOn = animationsEnabled();
        if (!animate || shield._isGreeter || !animOn || !shield._dialog) {
            this._origContinueDeactivate.call(shield, animate);
            return;
        }

        const style = this._style();
        const speed = this._speed();
        const gen = ++this._unlockGeneration;
        stopTimeline(shield);

        // Preserve stock ScreenShield state-machine & modal teardown order.
        shield._lockDialogGroup.remove_all_transitions();
        shield._showPointer?.();
        shield._lockScreenState = MessageTray.State.HIDDEN;
        shield._lockScreenGroup?.hide();

        if (Main.sessionMode.currentMode === 'unlock-dialog')
            Main.sessionMode.popMode('unlock-dialog');

        shield.emit('wake-up-screen');

        if (shield._dialog && !shield._isGreeter)
            shield._dialog.popModal();

        if (shield._grab) {
            Main.popModal(shield._grab);
            shield._grab = null;
        }

        shield._longLightbox?.lightOff();
        shield._shortLightbox?.lightOff();

        // Hide dialog chrome immediately while keeping the blurred backdrop
        // opaque across the synchronous sessionMode extension re-enable burst,
        // then start the visual reveal on the next frame so frame 1 is smooth.
        const dialog = shield._dialog;
        if (dialog?._clock)
            dialog._clock.opacity = 0;
        if (dialog?._promptBox)
            dialog._promptBox.opacity = 0;
        if (dialog?._lssAtmosphere)
            dialog._lssAtmosphere.opacity = 0;

        this._scheduleIdle(() => {
            if (!this._enabled || gen !== this._unlockGeneration || !shield._lockDialogGroup)
                return;

            const group = shield._lockDialogGroup;
            let completed = false;
            const finishUnlock = () => {
                if (completed)
                    return;
                completed = true;
                stopTimeline(shield);
                group.remove_all_transitions();
                group.opacity = 255;
                group.translation_y = 0;
                shield._completeDeactivate();
            };

            if (style === 'slide') {
                const duration = scaleDuration(BASE_DURATIONS.unlockSlide, speed, true);
                group.ease({
                    translation_y: -global.screen_height,
                    opacity: 140,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_EXPO,
                    onStopped: finishUnlock,
                });
                return;
            }

            const baseMs = style === 'fade' ? BASE_DURATIONS.unlockFade : BASE_DURATIONS.unlockReveal;
            const duration = scaleDuration(baseMs, speed, true);

            const bgWidgets = dialog?._backgroundGroup
                ? dialog._backgroundGroup.get_children()
                : [];
            const startStates = bgWidgets.map(widget => {
                const effect = widget.get_effect('blur');
                return {
                    widget,
                    effect,
                    radius: effect?.radius ?? 0,
                    brightness: effect?.brightness ?? 1.0,
                    zoom: (effect && 'zoom' in effect) ? effect.zoom : 1.0,
                };
            });

            // Smoothly unblur and subtly zoom in UV space (strictly clipped to
            // each monitor) using LockBlurEffect's cached downsample pyramid
            // while crossfading the shield away into the ready desktop.
            const targetRadiusFactor = style === 'fade' ? 0.45 : 0.08;
            const targetZoom = style === 'reveal' ? 1.038 : 1.0;
            runBlurTimeline(shield, duration, progress => {
                const eased = easeOutCubic(progress);
                for (const item of startStates) {
                    if (!item.effect || item.effect._failed)
                        continue;
                    if (item.radius > 0.1) {
                        item.effect.radius = item.radius * (1 - eased * (1 - targetRadiusFactor));
                    }
                    if (item.brightness < 0.999) {
                        item.effect.brightness = item.brightness + (1.0 - item.brightness) * eased * 0.65;
                    }
                    if ('zoom' in item.effect && style === 'reveal') {
                        item.effect.zoom = item.zoom + (targetZoom - item.zoom) * eased;
                    }
                }
            });

            group.ease({
                opacity: 0,
                duration,
                mode: style === 'fade'
                    ? Clutter.AnimationMode.EASE_OUT_CUBIC
                    : Clutter.AnimationMode.EASE_OUT_EXPO,
                onStopped: finishUnlock,
            });
        });
    }

    _resetLockScreen(shield, params) {
        this._unlockGeneration++;
        stopTimeline(shield);

        const animOn = animationsEnabled();
        const style = this._style();
        if (!params?.animateLockScreen || shield._isGreeter || !animOn || style === 'slide') {
            if (shield._lockDialogGroup)
                shield._lockDialogGroup.opacity = 255;
            this._origResetLockScreen.call(shield, params);
            return;
        }

        if (shield._lockScreenState !== MessageTray.State.HIDDEN)
            return;

        shield._lockScreenGroup?.show();
        shield._lockScreenState = MessageTray.State.SHOWING;

        const fadeToBlack = params.fadeToBlack;
        const speed = this._speed();
        const duration = scaleDuration(BASE_DURATIONS.lockIn, speed, true);
        const group = shield._lockDialogGroup;
        const dialog = shield._dialog;

        group.remove_all_transitions();
        group.translation_y = 0;
        group.opacity = 0;

        const bgWidgets = dialog?._backgroundGroup
            ? dialog._backgroundGroup.get_children()
            : [];
        const targets = bgWidgets.map(widget => {
            const effect = widget.get_effect('blur');
            const targetRadius = effect?.radius ?? 0;
            if (style === 'reveal' && effect && !effect._failed) {
                if ('zoom' in effect)
                    effect.zoom = 1.032;
                if (targetRadius > 1.0)
                    effect.radius = Math.max(1.0, targetRadius * 0.15);
            }
            return {widget, effect, targetRadius};
        });

        if (style === 'reveal' && dialog?._clock) {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            dialog._clock.translation_y = 18 * scaleFactor;
            dialog._clock.ease({
                translation_y: 0,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        if (style === 'reveal') {
            runBlurTimeline(shield, duration, progress => {
                const eased = easeOutCubic(progress);
                for (const item of targets) {
                    if (!item.effect || item.effect._failed)
                        continue;
                    if (item.targetRadius > 1.0)
                        item.effect.radius = item.targetRadius * (0.15 + 0.85 * eased);
                    if ('zoom' in item.effect)
                        item.effect.zoom = 1.032 - 0.032 * eased;
                }
            });
        }

        let shown = false;
        const onLockShown = () => {
            if (shown)
                return;
            shown = true;
            group.opacity = 255;
            for (const item of targets) {
                if (item.effect && !item.effect._failed) {
                    if (item.targetRadius > 0)
                        item.effect.radius = item.targetRadius;
                    if ('zoom' in item.effect)
                        item.effect.zoom = 1.0;
                }
            }
            shield._lockScreenShown({fadeToBlack, animateFade: true});
        };

        group.ease({
            opacity: 255,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: onLockShown,
        });

        if (shield._isGreeter)
            shield._dialog?.activate();
        else
            shield._dialog?.grab_key_focus();
    }
}
