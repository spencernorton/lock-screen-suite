// Smooth lock-screen, profile-picture -> password-entry, and desktop-reveal
// animations plus lock-screen notification suppression for GNOME Shell 48-50.
// Patches UnlockDialog and ScreenShield cleanly while active and restores
// every prototype, actor property, and MessageTray state on disable().

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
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

// A paint failure can replace the effect halfway through a transition.
function timelineBlur({effect}) {
    return effect?._failed ? effect._fallback : effect;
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

function getAuthWidgets(dialog) {
    const prompt = dialog?._authPrompt;
    const userWidget = prompt?._userWell?.get_child?.() ?? null;
    return {
        prompt,
        userWidget,
        avatar: userWidget?._avatar ?? null,
        label: userWidget?._label ?? null,
        mainBox: prompt?._mainBox ?? null,
        message: prompt?._message ?? null,
    };
}

/**
 * Sum un-transformed allocation Y offsets from `actor` up to `ancestor`.
 * Returns null if `actor` has not yet been allocated inside `ancestor`.
 */
function allocationOffsetY(actor, ancestor) {
    if (!actor || !ancestor)
        return null;
    let y = 0;
    let cur = actor;
    let hops = 0;
    while (cur && cur !== ancestor && hops < 12) {
        const box = cur.get_allocation_box?.();
        if (!box)
            return null;
        y += box.y1;
        cur = cur.get_parent?.();
        hops++;
    }
    return cur === ancestor ? y : null;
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

        this._notifSettings = null;
        this._notifSettingsChangedId = 0;
        this._sessionModeId = 0;
        this._holdingBannerBlock = false;
        this._bannerBlockedBefore = false;
        this._bannerReleaseTimeoutId = 0;
        this._unlockInFlight = false;

        this._pendingIdleIds = new Set();
        this._trackedDialogs = new Set();
        this._unlockGeneration = 0;
        this._enabled = false;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            this._notifSettingsChangedId = this._notifSettings.connect('changed::show-in-lock-screen', () => {
                for (const dialog of this._trackedDialogs)
                    this.syncNotifications(dialog);
            });
        } catch {
            this._notifSettings = null;
        }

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

        if (Main.sessionMode) {
            this._sessionModeId = Main.sessionMode.connect('updated', () => {
                this._onSessionModeUpdated();
            });
            this._onSessionModeUpdated();
        }
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._unlockGeneration++;
        this._unlockInFlight = false;

        if (this._sessionModeId && Main.sessionMode) {
            try { Main.sessionMode.disconnect(this._sessionModeId); } catch {}
            this._sessionModeId = 0;
        }

        if (this._notifSettingsChangedId && this._notifSettings) {
            try { this._notifSettings.disconnect(this._notifSettingsChangedId); } catch {}
            this._notifSettingsChangedId = 0;
        }
        this._notifSettings = null;

        this._releaseBannerBlockImmediate();

        for (const id of this._pendingIdleIds) {
            try { GLib.source_remove(id); } catch {}
        }
        this._pendingIdleIds.clear();

        for (const dialog of [...this._trackedDialogs])
            this.teardownDialog(dialog);
        this._trackedDialogs.clear();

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

    // ---- Lock-Screen Notification Suppression ----

    _shouldHideNotifications() {
        if (getBooleanSafe(this._settings, 'hide-notifications', true))
            return true;
        try {
            if (this._notifSettings && !this._notifSettings.get_boolean('show-in-lock-screen'))
                return true;
        } catch {}
        return false;
    }

    _onSessionModeUpdated() {
        const locked = Main.sessionMode?.currentMode === 'unlock-dialog' ||
            Main.screenShield?.locked === true;
        if (locked) {
            this._acquireBannerBlock();
        } else if (!this._unlockInFlight) {
            this._scheduleBannerRelease();
        }
    }

    _acquireBannerBlock() {
        if (this._bannerReleaseTimeoutId) {
            try { GLib.source_remove(this._bannerReleaseTimeoutId); } catch {}
            this._bannerReleaseTimeoutId = 0;
        }

        const tray = Main.messageTray;
        if (!tray)
            return;

        if (!this._holdingBannerBlock) {
            this._holdingBannerBlock = true;
            this._bannerBlockedBefore = Boolean(tray._bannerBlocked);
        }

        // Dismiss any active desktop banner immediately so it never lingers on
        // top of the lock screen or reappears stale hours later on unlock.
        try {
            if (tray._banner &&
                (tray._notificationState === MessageTray.State.SHOWING ||
                 tray._notificationState === MessageTray.State.SHOWN)) {
                tray._hideNotification?.(false);
            }
        } catch {}

        try {
            tray.bannerBlocked = true;
        } catch {}
    }

    _scheduleBannerRelease(delayMs = BASE_DURATIONS.bannerReleaseDelay) {
        if (!this._holdingBannerBlock)
            return;
        if (this._bannerReleaseTimeoutId) {
            try { GLib.source_remove(this._bannerReleaseTimeoutId); } catch {}
            this._bannerReleaseTimeoutId = 0;
        }

        const waitMs = Math.max(0, Number.isFinite(delayMs) ? delayMs : 180);
        this._bannerReleaseTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, waitMs, () => {
            this._bannerReleaseTimeoutId = 0;
            const stillLocked = Main.sessionMode?.currentMode === 'unlock-dialog' ||
                Main.screenShield?.locked === true ||
                this._unlockInFlight;
            if (!stillLocked)
                this._releaseBannerBlockImmediate();
            return GLib.SOURCE_REMOVE;
        });
    }

    _releaseBannerBlockImmediate() {
        if (this._bannerReleaseTimeoutId) {
            try { GLib.source_remove(this._bannerReleaseTimeoutId); } catch {}
            this._bannerReleaseTimeoutId = 0;
        }
        if (!this._holdingBannerBlock)
            return;
        this._holdingBannerBlock = false;
        try {
            if (Main.messageTray)
                Main.messageTray.bannerBlocked = this._bannerBlockedBefore;
        } catch {}
    }

    _patchNotificationsBox(dialog) {
        const box = dialog?._notificationsBox;
        if (!box || box._lssPatched)
            return;
        box._lssPatched = true;
        box._lssOrigUpdateVisibility = box._updateVisibility;
        box._lssOrigWakeUp = box._wakeUpScreenForSource;

        const self = this;
        box._updateVisibility = function () {
            if (self._shouldHideNotifications()) {
                if (this._notificationBox)
                    this._notificationBox.visible = false;
                this.visible = false;
                return;
            }
            box._lssOrigUpdateVisibility.call(this);
        };

        if (typeof box._lssOrigWakeUp === 'function') {
            box._wakeUpScreenForSource = function (source) {
                if (self._shouldHideNotifications())
                    return;
                box._lssOrigWakeUp.call(this, source);
            };
        }

        this.syncNotifications(dialog);
    }

    _unpatchNotificationsBox(dialog) {
        const box = dialog?._notificationsBox;
        if (!box || !box._lssPatched)
            return;
        if (box._lssOrigUpdateVisibility)
            box._updateVisibility = box._lssOrigUpdateVisibility;
        if (box._lssOrigWakeUp)
            box._wakeUpScreenForSource = box._lssOrigWakeUp;
        box._lssOrigUpdateVisibility = null;
        box._lssOrigWakeUp = null;
        box._lssPatched = false;
        try {
            box._updateVisibility();
        } catch {}
    }

    syncNotifications(dialog) {
        if (!dialog)
            return;
        const box = dialog._notificationsBox;
        if (box) {
            try {
                box._updateVisibility();
            } catch {}
        }
        if (Main.sessionMode?.currentMode === 'unlock-dialog' || Main.screenShield?.locked)
            this._acquireBannerBlock();
    }

    // ---- Dialog Decoration & Teardown ----

    decorateDialog(dialog) {
        if (!dialog)
            return;
        this._trackedDialogs.add(dialog);
        dialog._promptBox?.add_style_class_name('lss-prompt-styled');
        this._patchNotificationsBox(dialog);

        if (Main.sessionMode?.currentMode === 'unlock-dialog' || Main.screenShield?.locked)
            this._acquireBannerBlock();

        if (!dialog._lssTransDestroyId) {
            dialog._lssTransDestroyId = dialog.connect('destroy', () => {
                this._trackedDialogs.delete(dialog);
                if (!this._unlockInFlight &&
                    Main.sessionMode?.currentMode !== 'unlock-dialog' &&
                    !Main.screenShield?.locked) {
                    this._scheduleBannerRelease();
                }
            });
        }

        if (dialog._authPrompt)
            this._enhanceAuthPrompt(dialog);

        const progress = dialog._adjustment?.value ?? 0;
        this._setTransitionProgress(dialog, progress);
    }

    teardownDialog(dialog) {
        if (!dialog)
            return;
        this._trackedDialogs.delete(dialog);
        try {
            if (dialog._lssTransDestroyId) {
                dialog.disconnect(dialog._lssTransDestroyId);
                dialog._lssTransDestroyId = 0;
            }
            this._unpatchNotificationsBox(dialog);
            dialog._promptBox?.remove_style_class_name('lss-prompt-styled');
            dialog._lssHeroMetrics = null;

            for (const actor of [dialog._clock, dialog._lssClock, dialog._lssWeather, dialog._promptBox]) {
                if (!actor)
                    continue;
                actor.remove_all_transitions();
                actor.opacity = 255;
                actor.translation_y = 0;
                actor.scale_x = 1;
                actor.scale_y = 1;
            }
            if (dialog._clock?._hint)
                dialog._clock._hint.opacity = 255;

            const {avatar, label, mainBox, message} = getAuthWidgets(dialog);
            for (const actor of [avatar, label, mainBox, message]) {
                if (!actor)
                    continue;
                actor.remove_all_transitions();
                actor.opacity = 255;
                actor.translation_x = 0;
                actor.translation_y = 0;
                actor.scale_x = 1;
                actor.scale_y = 1;
            }
            avatar?.remove_style_class_name('lss-auth-verifying');
            avatar?.remove_style_class_name('lss-auth-success');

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

    // ---- Clock <-> Profile Picture -> Password Prompt ----

    _speed() {
        return getStringSafe(this._settings, 'animation-speed', 'smooth');
    }

    _style() {
        return resolveStyle(getStringSafe(this._settings, 'unlock-animation-style', 'reveal'));
    }

    _backdropFocusEnabled() {
        return getBooleanSafe(this._settings, 'prompt-backdrop-focus', true);
    }

    _heroAvatarEnabled(dialog) {
        return getBooleanSafe(this._settings, 'lock-screen-avatar', true) &&
            Boolean(dialog?._lssAvatarWrap?.visible);
    }

    _measureHeroMetrics(dialog) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
        const badgeFace = dialog?._lssAvatarFace;
        const stack = dialog?._stack;
        if (!badgeFace || !stack)
            return null;

        const [, fy] = badgeFace.get_transformed_position();
        const [fw, fh] = badgeFace.get_transformed_size();
        if (!Number.isFinite(fy) || !Number.isFinite(fw) || !Number.isFinite(fh) || fw <= 0 || fh <= 0)
            return null;

        const badgeCenterY = fy + fh / 2;
        const badgeSize = fw;

        let [, stackY] = stack.get_transformed_position();
        if (!Number.isFinite(stackY)) {
            const mon = Main.layoutManager?.primaryMonitor;
            stackY = mon ? Math.floor(mon.height / 3) : 0;
        }

        // AuthPrompt's vertical UserWidget styles its circular Avatar at
        // 160 * scaleFactor once mapped; before first CSS style pass its width
        // is GNOME's default 64px, so ignore unstyled widths below 100 * sf.
        const {avatar} = getAuthWidgets(dialog);
        let targetSize = 160 * sf;
        let avOffsetY = 0;
        if (avatar) {
            const [aw] = avatar.get_size();
            if (Number.isFinite(aw) && aw >= 100 * sf) {
                targetSize = aw;
                const offset = allocationOffsetY(avatar, stack);
                if (Number.isFinite(offset) && offset >= 0)
                    avOffsetY = offset;
            }
        }

        const targetCenterY = stackY + avOffsetY + targetSize / 2;
        const deltaY = badgeCenterY - targetCenterY;
        if (!Number.isFinite(deltaY) || targetSize <= 0)
            return null;

        return {
            avatarStartScale: badgeSize / targetSize,
            avatarDeltaY: deltaY,
        };
    }

    _showPrompt(dialog) {
        // Capture resting badge screen geometry BEFORE _ensureAuthPrompt or
        // adjustment ease changes anything.
        if ((dialog._adjustment?.value ?? 0) <= 0.001) {
            const metrics = this._measureHeroMetrics(dialog);
            if (metrics)
                dialog._lssHeroMetrics = metrics;
        }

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
        // Apply frame-0 state immediately before the ease ticks so AuthPrompt
        // never flashes at opacity 255 for one frame on creation.
        this._setTransitionProgress(dialog, dialog._adjustment.value);
        dialog._adjustment.ease(1, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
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
        const heroAvatar = this._heroAvatarEnabled(dialog);

        if (heroAvatar && progress <= 0.001) {
            const measured = this._measureHeroMetrics(dialog);
            if (measured)
                dialog._lssHeroMetrics = measured;
        } else if (heroAvatar && !dialog._lssHeroMetrics) {
            const measured = this._measureHeroMetrics(dialog);
            if (measured)
                dialog._lssHeroMetrics = measured;
        }

        const metrics = dialog._lssHeroMetrics ?? {
            avatarStartScale: 0.45,
            avatarDeltaY: 120 * scaleFactor,
        };

        const state = promptTransitionState(progress, scaleFactor, {
            backdropFocus: this._backdropFocusEnabled(),
            heroAvatar,
            avatarStartScale: metrics.avatarStartScale,
            avatarDeltaY: metrics.avatarDeltaY,
        });

        dialog._promptBox.visible = state.promptVisible;
        dialog._clock.visible = state.clockVisible;

        if (dialog._otherUserButton) {
            dialog._otherUserButton.set({
                reactive: progress > 0,
                can_focus: progress > 0,
            });
        }

        // Keep dialog._clock container neutral so _lssAvatarWrap preserves exact
        // layout coordinates for the shared-element handoff; animate the clock,
        // weather, and hint actors cleanly out of the way before the avatar peaks.
        dialog._clock.set({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
        });

        const clockParts = [];
        if (dialog._lssClock)
            clockParts.push(dialog._lssClock);
        if (dialog._lssWeather)
            clockParts.push(dialog._lssWeather);
        if (clockParts.length === 0) {
            if (dialog._clock._time)
                clockParts.push(dialog._clock._time);
            if (dialog._clock._date)
                clockParts.push(dialog._clock._date);
        }

        for (const part of clockParts) {
            part.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
            part.set({
                opacity: state.clockOpacity,
                scale_x: state.clockScale,
                scale_y: state.clockScale,
                translation_y: state.clockTranslationY,
            });
        }

        if (dialog._clock._hint)
            dialog._clock._hint.opacity = heroAvatar ? 0 : state.hintOpacity;

        if (dialog._lssAvatarWrap) {
            dialog._lssAvatarWrap.opacity = heroAvatar ? state.badgeOpacity : 0;
            if (dialog._lssAvatarButton)
                dialog._lssAvatarButton.reactive = heroAvatar && progress <= 0.001;
        }

        dialog._promptBox.set({
            opacity: state.promptOpacity,
            scale_x: state.promptScale,
            scale_y: state.promptScale,
            translation_y: state.promptTranslationY,
        });

        // Drive AuthPrompt's individual elements: shared-element profile avatar,
        // username label, glass password pill, and hint/error message.
        const {prompt, avatar, label, mainBox, message} = getAuthWidgets(dialog);
        if (prompt) {
            if (prompt._userWell) {
                prompt._userWell.set({
                    opacity: 255,
                    translation_y: 0,
                });
            }
            if (avatar) {
                avatar.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                avatar.set({
                    opacity: state.avatarOpacity,
                    scale_x: state.avatarScale,
                    scale_y: state.avatarScale,
                    translation_y: state.avatarTranslationY,
                });
            }
            if (label) {
                label.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                label.set({
                    opacity: state.nameOpacity,
                    scale_x: state.nameScale,
                    scale_y: state.nameScale,
                    translation_y: state.nameTranslationY,
                });
            }
            if (mainBox) {
                mainBox.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                mainBox.set({
                    opacity: state.inputOpacity,
                    scale_x: state.inputScaleX,
                    scale_y: state.inputScaleY,
                    translation_y: state.inputTranslationY,
                });
            }
            if (message && message.text) {
                message.opacity = Math.min(255, state.inputOpacity);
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

    // ---- AuthPrompt feedback (verifying glow, spinner, damped-spring shake) ----

    _enhanceAuthPrompt(dialog) {
        const prompt = dialog._authPrompt;
        if (!prompt || prompt._lssEnhanced)
            return;
        prompt._lssEnhanced = true;

        const self = this;

        // Re-apply pivots and transition state whenever AuthPrompt rebuilds its
        // UserWidget inside setUser() (e.g. on initial reset or retry).
        if (typeof prompt.setUser === 'function') {
            const origSetUser = prompt.setUser.bind(prompt);
            prompt.setUser = function (user) {
                origSetUser(user);
                const {avatar, label} = getAuthWidgets(dialog);
                avatar?.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                label?.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                if (dialog._adjustment)
                    self._setTransitionProgress(dialog, dialog._adjustment.value);
            };
        }

        // Faster, smooth spinner reveal (~160 ms instead of stock 1000 ms) plus
        // a subtle verifying ring highlight on the profile picture.
        if (typeof prompt.startSpinning === 'function') {
            prompt.startSpinning = function () {
                const {avatar} = getAuthWidgets(dialog);
                avatar?.add_style_class_name('lss-auth-verifying');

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

        if (typeof prompt.stopSpinning === 'function') {
            const origStop = prompt.stopSpinning.bind(prompt);
            prompt.stopSpinning = function () {
                const {avatar} = getAuthWidgets(dialog);
                avatar?.remove_style_class_name('lss-auth-verifying');
                origStop();
            };
        }

        // Replace linear wrong-password wiggle with a damped spring + brief error rim.
        const origFailed = prompt._onVerificationFailed?.bind(prompt);
        if (origFailed) {
            prompt._onVerificationFailed = function (userVerifier, serviceName, canRetry) {
                const wasQuerying = this._queryingService === serviceName;
                const {avatar} = getAuthWidgets(dialog);
                avatar?.remove_style_class_name('lss-auth-verifying');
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

        // Ensure freshly created widgets inherit the current transition frame.
        if (dialog._adjustment)
            this._setTransitionProgress(dialog, dialog._adjustment.value);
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
            const {avatar, label, mainBox, message} = getAuthWidgets(dialog);
            let called = false;
            const done = () => {
                if (called)
                    return;
                called = true;
                onComplete();
            };

            // Give the profile picture a brief, confident lift & subtle ring gleam
            // while the name and password pill tuck smoothly away before the
            // optical desktop reveal begins.
            if (avatar) {
                avatar.remove_style_class_name('lss-auth-verifying');
                avatar.add_style_class_name('lss-auth-success');
                avatar.remove_all_transitions();
                avatar.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                avatar.ease({
                    opacity: 0,
                    scale_x: 1.055,
                    scale_y: 1.055,
                    translation_y: -14 * scaleFactor,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onStopped: done,
                });
            }

            for (const actor of [label, mainBox, message]) {
                if (!actor)
                    continue;
                actor.remove_all_transitions();
                actor.ease({
                    opacity: 0,
                    scale_x: 0.96,
                    scale_y: 0.96,
                    translation_y: -10 * scaleFactor,
                    duration: Math.max(16, Math.round(duration * 0.85)),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }

            if (!avatar) {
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
            }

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
        // Hold MessageTray banners blocked BEFORE popMode('unlock-dialog') so
        // queued notifications never flash at top-center over the lock screen
        // before user-mode notification extensions finish re-enabling.
        this._acquireBannerBlock();

        const animOn = animationsEnabled();
        if (!animate || shield._isGreeter || !animOn || !shield._dialog) {
            this._origContinueDeactivate.call(shield, animate);
            this._scheduleBannerRelease();
            return;
        }

        const style = this._style();
        const speed = this._speed();
        const gen = ++this._unlockGeneration;
        this._unlockInFlight = true;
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
            if (!this._enabled || gen !== this._unlockGeneration || !shield._lockDialogGroup) {
                this._unlockInFlight = false;
                this._scheduleBannerRelease();
                return;
            }

            const group = shield._lockDialogGroup;
            let completed = false;
            const finishUnlock = () => {
                if (completed)
                    return;
                completed = true;
                this._unlockInFlight = false;
                stopTimeline(shield);
                group.remove_all_transitions();
                group.opacity = 255;
                group.translation_y = 0;
                shield._completeDeactivate();
                this._scheduleBannerRelease();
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
            const targetRadiusFactor = style === 'fade' ? 0.45 : 0.06;
            const targetZoom = style === 'reveal' ? 1.042 : 1.0;
            runBlurTimeline(shield, duration, progress => {
                const eased = easeOutCubic(progress);
                for (const item of startStates) {
                    const effect = timelineBlur(item);
                    if (!effect)
                        continue;
                    if (item.radius > 0.1) {
                        effect.radius = item.radius * (1 - eased * (1 - targetRadiusFactor));
                    }
                    if (item.brightness < 0.999) {
                        effect.brightness = item.brightness + (1.0 - item.brightness) * eased * 0.65;
                    }
                    if ('zoom' in effect && style === 'reveal') {
                        effect.zoom = item.zoom + (targetZoom - item.zoom) * eased;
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
        this._unlockInFlight = false;
        stopTimeline(shield);
        this._acquireBannerBlock();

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
                    const effect = timelineBlur(item);
                    if (!effect)
                        continue;
                    if (item.targetRadius > 1.0)
                        effect.radius = item.targetRadius * (0.15 + 0.85 * eased);
                    if ('zoom' in effect)
                        effect.zoom = 1.032 - 0.032 * eased;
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
                const effect = timelineBlur(item);
                if (effect) {
                    if (item.targetRadius > 0)
                        effect.radius = item.targetRadius;
                    if ('zoom' in effect)
                        effect.zoom = 1.0;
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
