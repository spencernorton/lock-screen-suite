// The weather line under the clock: a symbolic icon, the temperature and the
// condition, and with the digital clock today's high and low. What the weather
// looks like is shown in the wallpaper (atmosphere.js).

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {describeWmoCode} from './weatherService.js';

// Symbolic names shipped by both Adwaita and Yaru.
function iconNameForPayload(payload) {
    if (!payload)
        return 'weather-overcast-symbolic';
    const {category} = describeWmoCode(payload.weatherCode);
    const night = payload.isDay === false;
    switch (category) {
        case 'clear':
            return night ? 'weather-clear-night-symbolic' : 'weather-clear-symbolic';
        case 'mostly-clear':
        case 'partly-cloudy':
            return night ? 'weather-few-clouds-night-symbolic' : 'weather-few-clouds-symbolic';
        case 'fog':
            return 'weather-fog-symbolic';
        case 'drizzle':
            return 'weather-showers-scattered-symbolic';
        case 'rain':
            return 'weather-showers-symbolic';
        case 'snow':
            return 'weather-snow-symbolic';
        case 'storm':
            return 'weather-storm-symbolic';
        default:
            return 'weather-overcast-symbolic';
    }
}

export const WeatherWidget = GObject.registerClass(
class WeatherWidget extends St.BoxLayout {
    _init({settings, extensionPath, service}) {
        super._init({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'lss-weather',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        void extensionPath;

        this._settings = settings;
        this._service = service;

        this._icon = new St.Icon({
            icon_name: 'weather-overcast-symbolic',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tempLabel = new St.Label({
            style_class: 'lss-weather-temp',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tempLabel.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
        // As in clockWidget.js: zero allocation slack plus END ellipsize
        // truncates these to "71<ellipsis>". Never elide a self-sized label.
        this._tempLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._labelLabel = new St.Label({
            style_class: 'lss-weather-label',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._labelLabel.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);
        this._labelLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this.add_child(this._icon);
        this.add_child(this._tempLabel);
        this.add_child(this._labelLabel);

        this._settingsHandlers = [
            this._settings.connect('changed::clock-face', () => {
                this._applyStyles();
                this._renderPayload(this._lastPayload);
            }),
            this._settings.connect('changed::weather-enabled', () => this._onEnabledChanged()),
            this._settings.connect('changed::weather-latitude', () => this._onEnabledChanged()),
            this._settings.connect('changed::weather-longitude', () => this._onEnabledChanged()),
            this._settings.connect('changed::weather-font-size', () => this._applyStyles()),
            this._settings.connect('changed::weather-icon-size', () => this._applyStyles()),
        ];

        Main.layoutManager.connectObject('monitors-changed', () => this._applyStyles(), this);
        this._applyStyles();
        this._renderPayload(this._service?.getCachedPayload());
        this._unsubscribe = this._service?.subscribe(p => {
            this._renderPayload(p);
            this._onEnabledChanged();
        });

        // Fetch only if the cached forecast is missing or stale: a widget is
        // rebuilt on every lock.
        this._service?.requestRefresh({ifStale: true});

        this._onEnabledChanged();
        this.connect('destroy', () => this._onDestroy());
    }

    _applyStyles() {
        const fontSize = this._settings.get_int('weather-font-size');
        const iconSize = this._settings.get_int('weather-icon-size');
        this._glass = this._settings.get_string('clock-face') !== 'digital';
        if (this._glass) {
            const sf = St.ThemeContext.get_for_stage(global.stage).scaleFactor;
            const height = (Main.layoutManager.primaryMonitor?.height ?? 1080) / sf;
            const px = Math.max(16, Math.min(fontSize, Math.round(height * .012)));
            const glass = 'color: rgba(250,253,255,0.94); font-weight: 400;' +
                'text-shadow: 0 2px 7px rgba(0,0,0,.5); margin-left: 9px;';
            this._icon.icon_size = Math.min(iconSize, Math.round(px * 1.3));
            this._icon.set_style('color: rgba(250,253,255,0.94);');
            this._tempLabel.set_style(glass + `font-size: ${px}px;`);
            this._labelLabel.set_style(glass + `font-size: ${Math.round(px * .78)}px;`);
            this.set_style(`margin-top: ${Math.max(10, Math.round(height * .008))}px;`);
            return;
        }
        this.set_style(null);
        this._icon.icon_size = iconSize;
        this._icon.set_style('color: #ffffff;');
        this._tempLabel.set_style(
            `font-size: ${fontSize}px;` +
            'font-weight: 500;' +
            'color: #ffffff;' +
            'letter-spacing: 1px;' +
            'text-shadow: 0 1px 6px rgba(0,0,0,0.45);' +
            'margin-left: 10px;'
        );
        this._labelLabel.set_style(
            `font-size: ${Math.max(12, Math.round(fontSize * 0.62))}px;` +
            'color: rgba(255,255,255,0.78);' +
            'text-shadow: 0 1px 4px rgba(0,0,0,0.45);' +
            'margin-left: 12px;'
        );
    }

    // The icon updates in place: no actor is created or destroyed when the
    // condition changes, so there is no timeline to leak and nothing to
    // tear down on a refresh.
    _refreshIcon() {
        this._icon.icon_name = iconNameForPayload(this._lastPayload);
    }

    _renderPayload(payload) {
        this._lastPayload = payload;
        if (!payload) {
            this._tempLabel.text = '—';
            this._labelLabel.text = 'Weather unavailable';
            this._refreshIcon();
            return;
        }
        this._tempLabel.text = (typeof payload.temperature === 'number')
            ? `${Math.round(payload.temperature)}${payload.tempUnit ?? '°'}`
            : '—';
        const {label} = describeWmoCode(payload.weatherCode);
        const hi = typeof payload.tempMax === 'number' ? Math.round(payload.tempMax) : null;
        const lo = typeof payload.tempMin === 'number' ? Math.round(payload.tempMin) : null;
        this._labelLabel.text = (!this._glass && hi !== null && lo !== null)
            ? `${label} · H:${hi}° L:${lo}°`
            : label;
        this._refreshIcon();
    }

    // No place chosen, no weather row: the lock screen never guesses a
    // location, and a placeholder there is noise.
    _onEnabledChanged() {
        this.visible = this._settings.get_boolean('weather-enabled') &&
            (this._service?.hasPlace() ?? false);
    }

    _onDestroy() {
        try { this._unsubscribe?.(); } catch {}
        this._unsubscribe = null;
        for (const id of this._settingsHandlers)
            this._settings.disconnect(id);
        this._settingsHandlers = [];
    }
});
