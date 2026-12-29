import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {drawLayer} from './dialArt.js';
import {dialAngles, dialSize, dialSpacing, sunlight} from './dialMath.js';
import {screenOn} from './screen.js';

export const AnalogClock = GObject.registerClass(
class AnalogClock extends St.Widget {
    _init(settings, weatherAvailable = false) {
        super._init({
            style_class: 'lss-analog',
            x_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });
        this._settings = settings;
        // A cached forecast can be there without coordinates.
        this._weatherAvailable = weatherAvailable;
        this._theme = St.ThemeContext.get_for_stage(global.stage);
        this._layers = {};
        for (const part of ['plate', 'glint', 'hour', 'minute', 'second', 'hub']) {
            const layer = new St.DrawingArea({x_expand: true, y_expand: true});
            layer.set_pivot_point(.5, .5);
            layer.connect('repaint', area => {
                const cr = area.get_context();
                try {
                    const [w, h] = area.get_surface_size();
                    drawLayer(cr, w, h, part, this.face, this.numbers);
                } finally {
                    cr.$dispose();
                }
            });
            this._layers[part] = layer;
            this.add_child(layer);
        }
        // Only rotate cached artwork on the compositor's frame clock.
        this._sweep = new Clutter.Timeline({
            actor: this._layers.second, duration: 60000, repeat_count: -1,
        });
        this._sweep.connect('new-frame', () => {
            this._layers.second.rotation_angle_z = (Date.now() % 60000) * .006;
        });
        this.connect('notify::mapped', () => this.sync());
        this._theme.connectObject('notify::scale-factor', () => this.configure(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this.configure(), this);
        St.Settings.get().connectObject('notify::enable-animations', () => this.sync(), this);
        this.connect('destroy', () => {
            this._disposed = true;
            this._sweep.stop();
        });
        this.configure();
    }

    configure() {
        const s = this._settings;
        this.face = s.get_string('clock-face');
        this.visible = this.face !== 'digital';
        if (!this.visible)
            return;
        this.numbers = s.get_boolean(this.face === 'crystal'
            ? 'crystal-show-numbers' : 'orbit-show-numbers');
        this._layers.glint.visible = this.face === 'crystal';
        this._layers.second.visible = s.get_boolean('clock-show-seconds');
        const hasPlace = ['weather-latitude', 'weather-longitude']
            .every(key => s.get_user_value(key) !== null);
        this._lat = hasPlace ? s.get_double('weather-latitude') : null;
        this._lon = hasPlace ? s.get_double('weather-longitude') : null;
        const monitor = Main.layoutManager.primaryMonitor;
        const sf = this._theme.scaleFactor;
        const w = (monitor?.width ?? 1280) / sf;
        const h = (monitor?.height ?? 800) / sf;
        this.spacing = dialSpacing(h);
        const reserve = 20 + (s.get_boolean('lock-screen-avatar') ? 104 + this.spacing.portraitGap : 42) +
            (s.get_boolean('clock-show-date') ? 42 + this.spacing.dateGap : 0) +
            (s.get_boolean('weather-enabled') && (hasPlace || this._weatherAvailable)
                ? 20 + Math.max(s.get_int('weather-icon-size'),
                    Math.min(s.get_int('weather-font-size'), h * .012) * 1.35) : 0);
        this.diameter = dialSize(w, h, s.get_int('clock-font-size'), reserve);
        this.set_size(this.diameter * sf, this.diameter * sf);
        for (const layer of Object.values(this._layers))
            layer.queue_repaint();
        this.sync();
    }

    sync() {
        if (this._disposed)
            return;
        const visible = this.visible && this.mapped && screenOn() &&
            this.get_parent()?.opacity > 0;
        if (visible && !this._active)
            this.update(new Date());
        this._active = visible;
        if (!visible)
            this._layers.glint.remove_all_transitions();
        if (visible && this._layers.second.visible && St.Settings.get().enable_animations) {
            if (!this._sweep.is_playing())
                this._sweep.start();
        } else {
            this._sweep.pause();
        }
    }

    update(now) {
        if (this._disposed || !this.visible)
            return;
        const {hour, minute, second} = dialAngles(now);
        this._layers.hour.rotation_angle_z = hour;
        this._layers.minute.rotation_angle_z = minute;
        if (!this._sweep.is_playing())
            this._layers.second.rotation_angle_z = second;
        if (this.face !== 'crystal')
            return;
        const light = this.lightAt?.(now) ?? sunlight(now, this._lat, this._lon);
        const gleam = this._layers.glint;
        // A sub-degree interpolation on the cached reflection, independent
        // of the seconds hand. Snap on wake and when reduced motion is on.
        if (this._active && gleam.mapped && screenOn() && St.Settings.get().enable_animations &&
            Math.abs(light.rotation - gleam.rotation_angle_z) < .4 &&
            light.rotation !== gleam.rotation_angle_z) {
            gleam.ease({rotation_angle_z: light.rotation, opacity: light.opacity,
                duration: 850, mode: Clutter.AnimationMode.LINEAR});
        } else {
            gleam.remove_all_transitions();
            gleam.rotation_angle_z = light.rotation;
            gleam.opacity = light.opacity;
        }
    }
});
