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

import {addBrandMark} from './brandMark.js';
import {clusterTop} from './dialMath.js';
import {LockClockWidget} from './clockWidget.js';
import {WeatherWidget} from './weatherWidget.js';
import {WeatherService} from './weatherService.js';
import {Atmosphere} from './atmosphere.js';
import {createLockBlurEffect} from './blurEffect.js';
import {LockTransitionsController} from './transitions.js';

const CENTER_PIVOT = new Graphene.Point({x: 0.5, y: 0.5});
const LOCK_AVATAR_SIZE = 104;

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
    }

    enable() {
        // Single shared weather service across all dialogs for the session.
        this._weatherService = new WeatherService(this._settings);
        this._lastPayload = this._weatherService.getCachedPayload();
        this._unsubscribeGrade = this._weatherService.subscribe(p => {
            this._lastPayload = p;
            this._syncWeather();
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

    // The reading or a weather setting changed.
    _syncWeather() {
        for (const dialog of this._liveDialogs) {
            this._applyBackgroundEffectsTo(dialog);
            dialog._lssAtmosphere?.sync();
        }
    }

    _onPromptFocus(dialog, focus) {
        dialog._lssPromptFocus = focus;

        this._applyBackgroundEffectsTo(dialog);
    }

    _applyBackgroundEffectsTo(dialog) {
        if (!dialog?._backgroundGroup)
            return;

        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        const radius = this._settings.get_int('wallpaper-blur-radius');
        const dimPct = this._settings.get_int('wallpaper-dim-percent');
        const focus = dialog._lssPromptFocus ?? {blurDelta: 0, dimDelta: 0};
        const prompt = focus.progress ?? 0;
        // With prepared photos, wallpapers are sharp until the password prompt
        // opens, and at the default dim they show their own light. The user's
        // setting still darkens them.
        const weather = dialog._lssAtmosphere?.prepared ?? false;
        const baseDim = weather
            ? Math.min(90, Math.max(0, 100 - 100 * (100 - dimPct) / 65))
            : dimPct;
        const dim = Math.min(90, baseDim + focus.dimDelta);
        const radiusPx = Math.min(96, radius + focus.blurDelta) * themeContext.scale_factor * (weather ? prompt : 1);

        for (const widget of dialog._backgroundGroup) {
            const effect = widget.get_effect('blur');
            if (!effect)
                continue;

            // Keep the tinted wallpaper source static. Changing a child style
            // during focus would dirty every level of the cached blur pyramid.
            // Apply the extra shading once, in the final sampling pass.
            if (widget._lssDim) {
                const style = `background-color: rgba(0, 0, 0, ${baseDim / 100});`;
                if (widget._lssDim.style !== style)
                    widget._lssDim.set_style(style);
            }
            effect.brightness = (100 - dim) / (widget._lssDim ? 100 - baseDim : 100);
            effect.radius = radiusPx;
            if ('zoom' in effect)
                effect.zoom = focus.scale ?? 1;
        }
        dialog._lssAtmosphere?.setView({prompt, brightness: (100 - dim) / 100, zoom: focus.scale ?? 1});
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
        const showAvatar = getBooleanSafe(this._settings, 'lock-screen-avatar', false);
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
        ourClock.bindPortraitSpacing(avatarWrap, 4);

        dialog._lssBrand = addBrandMark(dialog, this._settings.get_string('lock-screen-logo'));
        dialog._lssClock = ourClock;
        dialog._lssWeather = ourWeather;
        dialog._lssAvatarWrap = avatarWrap;
        dialog._lssAvatarButton = avatarButton;
        dialog._lssAvatarFace = avatarFace;

        const atmosphere = new Atmosphere({
            settings: this._settings,
            service: this._weatherService,
            payload: () => this._lastPayload,
            monitors: Main.layoutManager.monitors,
            backdrops: () => dialog._backgroundGroup.get_children(),
            clockBoxFor: () => {
                const [x, y] = ourClock.get_transformed_position();
                const [width, height] = ourClock.get_transformed_size();
                return width > 40 && height > 20 ? {x, y, width, height} : null;
            },
            fileForMonitor: i => this._wallpaperFileFor(i),
            noise: Gio.File.new_for_path(`${this._extensionPath}/noise.png`),
        });
        dialog._lssAtmosphere = atmosphere;
        this._applyBackgroundEffectsTo(dialog);
        atmosphere.sync();
        clockBox.connectObject('notify::allocation', () => {
            // GNOME places the top edge of the digital clock at one third
            // of the screen. Position the analog group independently
            // so the authentication stack keeps its native allocation.
            const mon = Main.layoutManager.primaryMonitor;
            clockBox.translation_y = ourClock.analog && mon
                ? Math.round(clusterTop(mon.height, clockBox.height) - dialog._stack.y)
                : 0;
            if ((dialog._adjustment?.value ?? 0) <= 0.001) {
                dialog._lssHeroMetrics = null;
                atmosphere.sync();
            }
        }, ourClock);
        Main.layoutManager.connectObject('monitors-changed', () => {
            atmosphere.rebuild({monitors: Main.layoutManager.monitors});
            dialog._lssHeroMetrics = null;
        }, ourClock);

        clockBox.add_style_class_name('lss-cluster');

        this._syncAvatarBadge(dialog);
        this._transitions?.decorateDialog(dialog);

        const destroyId = dialog.connect('destroy', () => {
            dialog._lssAtmosphere?.destroy({backdrops: false});
            dialog._lssAtmosphere = null;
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
            if (dialog._clock)
                dialog._clock.translation_y = 0;
            dialog._lssBrand?.destroy();
            dialog._lssBrand = null;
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
                    dialog._lssAtmosphere?.rebuild();
                } catch (e) {
                    console.warn(`[lock-screen-suite] live bg refresh failed: ${e}`);
                }
            }
            return;
        }
        if (key === 'lock-screen-logo') {
            for (const dialog of this._liveDialogs) {
                dialog._lssBrand?.destroy();
                dialog._lssBrand = addBrandMark(dialog, this._settings.get_string(key));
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
        if (key === 'prompt-backdrop-focus') {
            for (const dialog of this._liveDialogs)
                this._transitions?._setTransitionProgress(dialog, dialog._adjustment.value);
            return;
        }
        if (key === 'wallpaper-blur-radius'
            || key === 'wallpaper-dim-percent'
            || key.startsWith('weather-'))
            this._syncWeather();
    }
}
