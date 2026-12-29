// Render the user's logo directly into its final device-pixel surface.
// Scaling a cached icon after rasterisation softens fine edges on 4K.
import Rsvg from 'gi://Rsvg?version=2.0';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export function addBrandMark(parent, path) {
    if (!path)
        return null;

    let svg;
    try {
        svg = Rsvg.Handle.new_from_file(path);
    } catch {
        return null;
    }
    const mark = new St.DrawingArea({reactive: false, style_class: 'lss-brand'});
    mark.connect('repaint', area => {
        const cr = area.get_context();
        try {
            const [width, height] = area.get_surface_size();
            svg.render_document(cr, new Rsvg.Rectangle({x: 0, y: 0, width, height}));
        } finally {
            cr.$dispose();
        }
    });
    const position = () => {
        const m = Main.layoutManager.primaryMonitor;
        mark.visible = Boolean(m);
        if (!m)
            return;
        const size = Math.round(Math.min(m.width, m.height) * 4 / 45);
        mark.set_size(size, size);
        mark.set_position(m.x + Math.floor((m.width - size) / 2),
            m.y + Math.floor((m.height - size) * .96));
    };
    parent.add_child(mark);
    Main.layoutManager.connectObject('monitors-changed', position, mark);
    position();
    return mark;
}
