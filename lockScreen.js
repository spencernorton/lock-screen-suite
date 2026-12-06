// Patches GNOME Shell's UnlockDialog and ScreenShield to inject per-monitor
// wallpapers, optical-smooth 16-bit pyramid blur, custom clock and weather,
// a shared-element lock-screen profile picture transition, refined password &
// desktop-reveal animations, and lock-screen notification suppression.
//
// Everything is restored cleanly in disable().

import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as UnlockDialogModule from 'resource:///org/gnome/shell/ui/unlockDialog.js';

import {LockClockWidget} from './clockWidget.js';
import {WeatherWidget} from './weatherWidget.js';
import {WeatherService} from './weatherService.js';
import {AtmosphereGroup, clearSkyCache, conditionGrade} from './atmosphere.js';
import {createLockBlurEffect} from './blurEffect.js';
import {LockTransitionsController} from './transitions.js';

// Marker property attached to background actors we built so we can tell them
// apart from upstream ones in _applyBackgroundEffectsTo.
const OUR_BG_MARKER = '_lssCustomBg';
const CENTER_PIVOT = new Graphene.Point({x: 0.5, y: 0.5});
const LOCK_AVATAR_SIZE = 72;

function getBooleanSafe(settings, key, fallback) {
    try {
        return settings.get_boolean(key);
    } catch {
        return fallback;
    }
}

export class LockScreenCustomizer {
    constructor({settings, extensionPath}) {
        this._settings = settings;
        this._extensionPath = extensionPath;
        this._origCreateBackground = null;
        this._origUpdateBackgroundEffects = null;
        this._origInit = null;
        this._transitions = null;
        this._liveDialogs = new Set();
        this._weatherService = null;
        this._settingsChangedId = 0;
        this._lastPayload = null;
        this._unsubscribeGrade = null;
        this._screensaverSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.screensaver'});
    }

    enable() {
        // Single shared weather service across all dialogs for the session.
        this._weatherService = new WeatherService(this._settings);
        this._lastPayload = this._weatherService.getCachedPayload();
        this._unsubscribeGrade = this._weatherService.subscribe(p => {
            this._lastPayload = p;
            for (const dialog of this._liveDialogs)
                this._applyBackgroundEffectsTo(dialog);
        });

        const proto = UnlockDialogModule.UnlockDialog.prototype;
        this._origCreateBackground = proto._createBackground;
        this._origUpdateBackgroundEffects = proto._updateBackgroundEffects;
        this._origInit = proto._init;

        const self = this;

        proto._createBackground = function (monitorIndex) {
            self._createBackgroundFor(this, monitorIndex);
        };

        proto._updateBackgroundEffects = function () {
            self._applyBackgroundEffectsTo(this);
        };

        proto._init = function (parentActor) {
            self._origInit.call(this, parentActor);
            try {
                self._customizeDialog(this);
            } catch (e) {
                console.error(`[lock-screen-suite] customize failed: ${e}\n${e.stack}`);
            }
        };

        this._transitions = new LockTransitionsController({
            settings: this._settings,
            onBackdropFocus: (dialog, focus) => {
                this._onPromptFocus(dialog, focus);
            },
        });
        this._transitions.enable();

        this._settingsChangedId = this._settings.connect('changed', (_s, key) => {
            this._onSettingChanged(key);
        });

        // If a dialog is already live (e.g. extension re-enabled mid-session
        // while locked), retro-fit it.
        const existing = Main.screenShield?._dialog;
        if (existing && existing instanceof UnlockDialogModule.UnlockDialog) {
            try {
                this._customizeDialog(existing);
                // Force backgrounds to rebuild via our path.
                existing._updateBackgrounds?.();
            } catch (e) {
                console.error(`[lock-screen-suite] retrofit failed: ${e}`);
            }
        }
    }

    disable() {
        const proto = UnlockDialogModule.UnlockDialog.prototype;
        if (this._origCreateBackground)
            proto._createBackground = this._origCreateBackground;
        if (this._origUpdateBackgroundEffects)
            proto._updateBackgroundEffects = this._origUpdateBackgroundEffects;
        if (this._origInit)
            proto._init = this._origInit;
        this._origCreateBackground = null;
        this._origUpdateBackgroundEffects = null;
        this._origInit = null;

        try { this._unsubscribeGrade?.(); } catch {}
        this._unsubscribeGrade = null;

        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }

        // Tear down live dialogs while this._transitions is still available so
        // prompt styles, actor transforms, and notificationsBox hooks restore cleanly.
        for (const dialog of [...this._liveDialogs])
            this._teardownDialog(dialog);
        this._liveDialogs.clear();

        this._transitions?.disable();
        this._transitions = null;

        this._weatherService?.destroy();
        this._weatherService = null;
        clearSkyCache();
    }

    // ---- background construction ----

    // The custom wallpaper file for a monitor, or null for the system one.
    _wallpaperFileFor(monitorIndex) {
        const uri = this._wallpaperUriFor(monitorIndex);
        if (!uri)
            return null;
        try {
            const file = Gio.File.new_for_uri(uri);
            return file.query_exists(null) ? file : null;
        } catch {
            return null;
        }
    }

    _fallbackWallpaperFile() {
        try {
            const uri = this._screensaverSettings.get_string('picture-uri');
            return uri ? Gio.File.new_for_uri(uri) : null;
        } catch {
            return null;
        }
    }

    _createBackgroundFor(dialog, monitorIndex) {
        const file = this._wallpaperFileFor(monitorIndex);

        if (!file) {
            // No override -> fall back to upstream behaviour (uses the
            // org.gnome.desktop.screensaver picture-uri wallpaper), but swap
            // upstream's single-downscale Shell.BlurEffect for our smooth
            // 16-bit pyramid blur. Track the newly added child explicitly so
            // child reordering by other extensions never skips monitors.
            const before = new Set(dialog._backgroundGroup?.get_children?.() ?? []);
            this._origCreateBackground.call(dialog, monitorIndex);
            const after = dialog._backgroundGroup?.get_children?.() ?? [];
            const added = after.filter(c => !before.has(c));
            const targets = added.length > 0
                ? added
                : [dialog._backgroundGroup?.get_last_child?.()].filter(Boolean);

            for (const widget of targets) {
                widget.clip_to_allocation = true;
                widget.set_pivot_point(CENTER_PIVOT.x, CENTER_PIVOT.y);
                if (!widget._lssReplacedBlur) {
                    widget.remove_effect_by_name('blur');
                    widget.add_effect_with_name('blur', createLockBlurEffect());
                    widget._lssReplacedBlur = true;
                }
            }
            this._applyBackgroundEffectsTo(dialog);
            return;
        }

        const monitor = Main.layoutManager.monitors[monitorIndex];

        const bg = new St.Widget({
            style_class: 'screen-shield-background',
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            clip_to_allocation: true,
            pivot_point: CENTER_PIVOT,
            effect: createLockBlurEffect(),
        });
        bg[OUR_BG_MARKER] = true;

        // Background image. St supports background-image: url(...) via librsvg/pixbuf.
        // GFile.get_path() handles both file:// and local paths.
        const path = file.get_path();
        const safePath = path.replace(/"/g, '\\"');
        bg.set_style(
            `background-image: url("${safePath}");` +
            // St centres a background by default and rejects the keyword form
            // of background-position, so none is set.
            'background-size: cover;'
        );

        // Dim shade overlay — a separate child so dim is independent of the
        // BlurEffect's brightness (which we still use for blur tuning).
        const dim = new St.Widget({
            x: 0, y: 0,
            width: monitor.width,
            height: monitor.height,
            style_class: 'lss-dim-overlay',
        });
        bg.add_child(dim);
        bg._lssDim = dim;

        // Track with a stub object so _updateBackgrounds()'s cleanup loop
        // (`this._bgManagers[i].destroy()`) doesn't blow up.
        dialog._bgManagers.push({destroy: () => {}, _lssCustom: true});
        dialog._backgroundGroup.add_child(bg);

        this._applyBackgroundEffectsTo(dialog);
    }

    _onPromptFocus(dialog, focus) {
        const progress = focus?.progress ?? 0;
        dialog._lssAtmosphere?.setPromptProgress(progress);
        dialog._lssPromptFocus = focus;

        if (dialog._backgroundGroup && focus) {
            const z = focus.scale ?? 1.0;
            for (const widget of dialog._backgroundGroup) {
                const effect = widget.get_effect('blur');
                if (effect && 'zoom' in effect)
                    effect.zoom = z;
            }
        }
        this._applyBackgroundEffectsTo(dialog);
    }

    _applyBackgroundEffectsTo(dialog) {
        if (!dialog?._backgroundGroup)
            return;

        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        const radius = this._settings.get_int('wallpaper-blur-radius');
        const dimPct = this._settings.get_int('wallpaper-dim-percent');
        const weatherActive = this._settings.get_boolean('weather-enabled')
            || this._settings.get_boolean('weather-atmosphere');
        // Weather grading adjusts the user's own blur and dim only while
        // weather features are enabled so stale cached data never darkens
        // a weather-off lock screen.
        const grade = (weatherActive && this._settings.get_boolean('weather-grading'))
            ? conditionGrade(this._lastPayload, dialog._lssAtmosphere?.getSkies())
            : {dimDelta: 0, radiusMul: 1, tint: [0, 0, 0]};
        const focus = dialog._lssPromptFocus ?? {blurDelta: 0, dimDelta: 0};
        const effDim = Math.min(90, Math.max(0, dimPct + grade.dimDelta + (focus.dimDelta ?? 0)));
        const baseRadius = Math.max(0, radius * grade.radiusMul);
        const effRadius = baseRadius > 0
            ? Math.min(96, baseRadius + (focus.blurDelta ?? 0))
            : Math.min(96, focus.blurDelta ?? 0);
        const [tr, tg, tb] = grade.tint;

        for (const widget of dialog._backgroundGroup) {
            const effect = widget.get_effect('blur');
            if (effect) {
                effect.set({
                    // Keep blur effect's brightness near full — we use a
                    // separate dim overlay so it composes cleanly with custom
                    // backgrounds.
                    brightness: 1.0,
                    radius: effRadius * themeContext.scale_factor,
                });
            }
            if (widget._lssDim) {
                const alpha = Math.min(1, Math.max(0, effDim / 100));
                widget._lssDim.set_style(
                    `background-color: rgba(${tr}, ${tg}, ${tb}, ${alpha.toFixed(3)});`
                );
            } else if (widget[OUR_BG_MARKER] !== true) {
                // Upstream-built background. We can't add a dim overlay safely
                // (the BackgroundManager owns its children), so fall back to
                // dimming via the BlurEffect brightness.
                if (effect) {
                    effect.set({
                        brightness: 1.0 - (effDim / 100),
                    });
                }
            }
        }
    }

    _wallpaperUriFor(monitorIndex) {
        // Settings are 1-indexed, monitors 0-indexed.
        const key = `wallpaper-monitor-${monitorIndex + 1}`;
        try {
            const v = this._settings.get_string(key);
            if (!v) return null;
            if (v.startsWith('file://') || v.startsWith('/'))
                return v.startsWith('/') ? `file://${v}` : v;
            return v;
        } catch {
            return null;
        }
    }

    // ---- resting lock-screen profile picture badge ----

    _createLockAvatarBadge(dialog) {
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        let user = dialog._user ?? null;
        if (!user) {
            try {
                const um = AccountsService.UserManager.get_default();
                user = um.get_user(GLib.get_user_name());
            } catch {}
        }

        const face = new St.Bin({
            style_class: 'lss-lock-avatar',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: false,
            y_expand: false,
        });

        const button = new St.Button({
            style_class: 'lss-lock-avatar-button',
            child: face,
            reactive: true,
            track_hover: true,
            can_focus: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            pivot_point: CENTER_PIVOT,
        });

        const wrap = new St.Bin({
            style_class: 'lss-lock-avatar-wrap',
            child: button,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const updateFace = () => {
            const sf = themeContext.scaleFactor || 1;
            const px = Math.round(LOCK_AVATAR_SIZE * sf);
            face.set_size(px, px);

            let iconFile = null;
            try {
                iconFile = user?.get_icon_file?.() ?? null;
                if (iconFile && !GLib.file_test(iconFile, GLib.FileTest.EXISTS))
                    iconFile = null;
            } catch {
                iconFile = null;
            }

            if (iconFile) {
                const safePath = iconFile.replace(/"/g, '\\"');
                face.child = null;
                face.add_style_class_name('lss-lock-avatar-photo');
                face.set_style(
                    `background-image: url("${safePath}");` +
                    'background-size: cover;'
                );
            } else {
                face.remove_style_class_name('lss-lock-avatar-photo');
                face.set_style(null);
                face.child = new St.Icon({
                    icon_name: 'avatar-default-symbolic',
                    icon_size: Math.round(LOCK_AVATAR_SIZE * 0.56),
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
            }
        };

        button.connect('clicked', () => {
            dialog._showPrompt?.();
        });
        button.connect('notify::hover', () => {
            const animOn = St.Settings.get().enable_animations !== false;
            const target = button.hover ? 1.07 : 1.0;
            button.remove_all_transitions();
            if (!animOn) {
                button.set_scale(target, target);
                return;
            }
            button.ease({
                scale_x: target,
                scale_y: target,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });

        themeContext.connectObject('notify::scale-factor', updateFace, wrap);
        if (user) {
            user.connectObject(
                'notify::is-loaded', updateFace,
                'changed', updateFace,
                wrap
            );
        }

        updateFace();
        return {wrap, button, face};
    }

    _syncAvatarBadge(dialog) {
        if (!dialog?._lssAvatarWrap)
            return;
        const showAvatar = getBooleanSafe(this._settings, 'lock-screen-avatar', true);
        dialog._lssAvatarWrap.visible = showAvatar;
        if (dialog._clock?._hint) {
            if (showAvatar)
                dialog._clock._hint.hide();
            else
                dialog._clock._hint.show();
        }
        dialog._lssHeroMetrics = null;
        if (dialog._adjustment)
            this._transitions?._setTransitionProgress(dialog, dialog._adjustment.value);
    }

    // ---- per-dialog customisations (clock + weather + avatar + transitions) ----

    _customizeDialog(dialog) {
        if (dialog._lssCustomized)
            return;
        dialog._lssCustomized = true;
        this._liveDialogs.add(dialog);
        this._weatherService?.setActive(true);

        const clockBox = dialog._clock;
        if (!clockBox)
            return;

        if (clockBox._time) clockBox._time.hide();
        if (clockBox._date) clockBox._date.hide();

        const ourClock = new LockClockWidget(this._settings);
        const ourWeather = new WeatherWidget({
            settings: this._settings,
            extensionPath: this._extensionPath,
            service: this._weatherService,
        });
        const {wrap: avatarWrap, button: avatarButton, face: avatarFace} =
            this._createLockAvatarBadge(dialog);

        clockBox.insert_child_at_index(ourClock, 0);
        clockBox.insert_child_at_index(ourWeather, 1);
        clockBox.insert_child_at_index(avatarWrap, 2);

        dialog._lssClock = ourClock;
        dialog._lssWeather = ourWeather;
        dialog._lssAvatarWrap = avatarWrap;
        dialog._lssAvatarButton = avatarButton;
        dialog._lssAvatarFace = avatarFace;

        const atmosphere = new AtmosphereGroup({
            settings: this._settings,
            service: this._weatherService,
            monitors: Main.layoutManager.monitors,
            primaryIndex: Main.layoutManager.primaryIndex,
            clockBoxFor: () => {
                try {
                    const [x, y] = clockBox.get_transformed_position();
                    const [w, h] = clockBox.get_transformed_size();
                    return w > 40 && h > 20 ? {x, y, width: w, height: h} : null;
                } catch {
                    return null;
                }
            },
            fileForMonitor: i => this._wallpaperFileFor(i),
            fallbackFile: this._fallbackWallpaperFile(),
            onGradeDirty: () => this._applyBackgroundEffectsTo(dialog),
        });
        dialog.insert_child_above(atmosphere, dialog._backgroundGroup);
        dialog._lssAtmosphere = atmosphere;
        clockBox.connectObject('notify::allocation', () => {
            atmosphere.syncClockBox();
            if ((dialog._adjustment?.value ?? 0) <= 0.001)
                dialog._lssHeroMetrics = null;
        }, atmosphere);
        Main.layoutManager.connectObject('monitors-changed', () => {
            atmosphere.rebuild(Main.layoutManager.monitors,
                Main.layoutManager.primaryIndex);
            dialog._lssHeroMetrics = null;
        }, atmosphere);

        clockBox.add_style_class_name('lss-cluster');

        this._syncAvatarBadge(dialog);
        this._transitions?.decorateDialog(dialog);

        const destroyId = dialog.connect('destroy', () => {
            this._liveDialogs.delete(dialog);
            if (this._liveDialogs.size === 0)
                this._weatherService?.setActive(false);
        });
        dialog._lssDestroyId = destroyId;
    }

    _teardownDialog(dialog) {
        try {
            if (dialog._lssDestroyId) {
                dialog.disconnect(dialog._lssDestroyId);
                dialog._lssDestroyId = 0;
            }
            this._transitions?.teardownDialog(dialog);
            dialog._lssPromptFocus = null;
            dialog._lssClock?.destroy();
            dialog._lssWeather?.destroy();
            dialog._lssAvatarWrap?.destroy();
            dialog._lssAtmosphere?.destroy();
            dialog._lssClock = null;
            dialog._lssWeather = null;
            dialog._lssAvatarWrap = null;
            dialog._lssAvatarButton = null;
            dialog._lssAvatarFace = null;
            dialog._lssAtmosphere = null;
            if (dialog._backgroundGroup) {
                for (const widget of dialog._backgroundGroup) {
                    if (widget._lssReplacedBlur) {
                        widget.remove_effect_by_name('blur');
                        widget.add_effect_with_name('blur', new Shell.BlurEffect({name: 'blur'}));
                        widget._lssReplacedBlur = false;
                    }
                }
            }
            if (dialog._clock) {
                dialog._clock.remove_style_class_name('lss-cluster');
                dialog._clock._time?.show();
                dialog._clock._date?.show();
                dialog._clock._hint?.show();
            }
            dialog._lssCustomized = false;
        } catch (e) {
            console.warn(`[lock-screen-suite] teardown error: ${e}`);
        }
    }

    _onSettingChanged(key) {
        if (key.startsWith('wallpaper-monitor-')) {
            for (const dialog of this._liveDialogs) {
                try {
                    dialog._updateBackgrounds?.();
                    dialog._lssAtmosphere?.setFallbackFile(this._fallbackWallpaperFile());
                    dialog._lssAtmosphere?.rebuild();
                } catch (e) {
                    console.warn(`[lock-screen-suite] live bg refresh failed: ${e}`);
                }
            }
            return;
        }
        if (key === 'lock-screen-avatar') {
            for (const dialog of this._liveDialogs)
                this._syncAvatarBadge(dialog);
            return;
        }
        if (key === 'hide-notifications') {
            for (const dialog of this._liveDialogs)
                this._transitions?.syncNotifications(dialog);
            return;
        }
        if (key === 'wallpaper-blur-radius'
            || key === 'wallpaper-dim-percent'
            || key === 'weather-grading'
            || key === 'weather-enabled'
            || key === 'weather-atmosphere'
            || key === 'prompt-backdrop-focus') {
            for (const dialog of this._liveDialogs)
                this._applyBackgroundEffectsTo(dialog);
        }
    }
}
