// The face, glint and each hand are separate textures. Only their transforms
// change while the screen is visible. The same drawings run in GTK preferences.
import Cairo from 'cairo';

const TAU = Math.PI * 2;
const ink = (cr, a) => cr.setSourceRGBA(0.015, 0.045, 0.09, a);
const ice = (cr, a) => cr.setSourceRGBA(0.98, 0.993, 1, a);

function fill(cr, x, y, r) {
    cr.arc(x, y, r, 0, TAU);
    cr.fill();
}

function arc(cr, r, w, from = 0, to = TAU) {
    cr.setLineWidth(w);
    cr.arc(0, 0, r, from, to);
    cr.stroke();
}

function stroke(cr, x, top, bottom, width) {
    cr.setLineWidth(width);
    cr.moveTo(x, top);
    cr.lineTo(x, bottom);
    cr.stroke();
}

function plate(cr, crystal, numbers) {
    const rim = new Cairo.RadialGradient(0, 0, 0, 0, 0, 233);
    rim.addColorStopRGBA(0, 0.006, 0.035, 0.07, .22);
    rim.addColorStopRGBA(.76, 0.006, 0.035, 0.07, .16);
    rim.addColorStopRGBA(.95, 0.006, 0.035, 0.07, crystal ? .25 : .08);
    rim.addColorStopRGBA(1, 0.006, 0.035, 0.07, 0);
    cr.setSource(rim);
    fill(cr, 0, 0, 233);
    if (crystal) {
        const glaze = new Cairo.LinearGradient(-140, -218, 135, 219);
        for (const [t, a] of [[0,.33],[.17,.13],[.45,.02],[.70,.01],[.91,.12],[1,.31]])
            glaze.addColorStopRGBA(t, 1, 1, 1, a);
        cr.setSource(glaze);
        fill(cr, 0, 0, 223);
        const edge = new Cairo.RadialGradient(0, 0, 184, 0, 0, 223);
        for (const [t, a] of [[0,0],[.72,.10],[.87,.25],[.92,.04],[1,.29]])
            edge.addColorStopRGBA(t, 1, 1, 1, a);
        cr.setSource(edge);
        fill(cr, 0, 0, 223);
        ice(cr, .38);
        arc(cr, 218.5, 1);
        ice(cr, .58);
        arc(cr, 222, 1.9);
    } else {
        ice(cr, .29);
        arc(cr, 222, 1.55);
    }
    cr.save();
    for (let i = 0; i < 60; i++) {
        const strong = i % 5 === 0;
        const quarter = i % 15 === 0;
        const r = crystal ? 198 : 193;
        const w = crystal ? (quarter ? 4.5 : 3.8) : (quarter ? 6.8 : 4.7);
        const len = quarter && !crystal ? 25 : 16;
        ink(cr, .22);
        if (strong)
            stroke(cr, 0, -r, -r + len, w + 1.5);
        ice(cr, strong ? .98 : .78);
        if (strong)
            stroke(cr, 0, -r, -r + len, w);
        else if (crystal)
            stroke(cr, 0, -r, -r + 6.5, 2);
        else
            fill(cr, 0, -r + 1, 2);
        cr.rotate(TAU / 60);
    }
    cr.restore();
    if (!numbers)
        return;
    cr.selectFontFace('Ubuntu Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
    cr.setFontSize(44);
    for (const [s, x, y] of [['12',0,-148],['3',148,0],['6',0,148],['9',-148,0]]) {
        const metrics = cr.textExtents(s);
        const left = x - metrics.xBearing - metrics.width / 2;
        const top = y - metrics.yBearing - metrics.height / 2;
        ink(cr, .31);
        cr.moveTo(left, top + 1.7);
        cr.showText(s);
        const glass = new Cairo.LinearGradient(0, y - 18, 0, y + 18);
        glass.addColorStopRGBA(0,1,1,1,.99);
        glass.addColorStopRGBA(.67,1,1,1,.79);
        glass.addColorStopRGBA(1,1,1,1,.98);
        cr.setSource(glass);
        cr.moveTo(left, top);
        cr.showText(s);
    }
}

function glint(cr) {
    const glow = new Cairo.RadialGradient(0, -225, 1, 0, -225, 165);
    glow.addColorStopRGBA(0, 1, 1, 1, .27);
    glow.addColorStopRGBA(.51, 1, 1, 1, .085);
    glow.addColorStopRGBA(1, 1, 1, 1, 0);
    cr.setSource(glow);
    fill(cr, 0, 0, 221);
    const gleam = new Cairo.LinearGradient(-120, 0, 120, 0);
    for (const [t, a] of [[0,0],[.3,.55],[.49,1],[.7,.63],[1,0]])
        gleam.addColorStopRGBA(t, 1, 1, 1, a);
    cr.setSource(gleam);
    arc(cr, 221.6, 3, -2.15, -1);
    arc(cr, 217, 1.3, -2.15, -1);
    arc(cr, 220.5, 1.8, 1, 2.15);
}

function seconds(cr, crystal) {
    const r = crystal ? 209 : 222;
    const span = crystal ? .86 : 2.4;
    const count = crystal ? 34 : 86;
    cr.setLineCap(Cairo.LineCap.BUTT);
    for (let i = 0; i < count; i++) {
        const end = -Math.PI / 2 - i * span / count;
        ice(cr, .95 * (1 - i / count) ** 1.7);
        arc(cr, r, crystal ? 2.25 : 3.5, end - span / count - .002, end);
    }
    cr.setLineCap(Cairo.LineCap.ROUND);
    ink(cr, .31);
    stroke(cr, 0, -r + 5, 38, 4);
    ice(cr, .98);
    stroke(cr, 0, -r + 3, 38, 2.2);
    if (crystal) {
        cr.arc(0, 45, 6.5, 0, TAU);
        cr.setLineWidth(2.1);
        cr.stroke();
    } else {
        stroke(cr, 0, 32, 51, 4.6);
    }
    ice(cr, .13);
    fill(cr, 0, -r, crystal ? 8 : 12);
    ice(cr, 1);
    fill(cr, 0, -r, crystal ? 4.4 : 6.8);
}

export function drawLayer(cr, width, height, part, face, numbers) {
    const crystal = face === 'crystal';
    cr.save();
    cr.translate(width / 2, height / 2);
    const scale = Math.min(width, height) / 466;
    cr.scale(scale, scale);
    cr.setLineCap(Cairo.LineCap.ROUND);
    if (part === 'plate') {
        plate(cr, crystal, numbers);
    } else if (part === 'glint') {
        glint(cr);
    } else if (part === 'second') {
        seconds(cr, crystal);
    } else if (part === 'hub') {
        ink(cr, .38);
        fill(cr, 0, 1.5, 11);
        ice(cr, 1);
        fill(cr, 0, 0, 10);
        ink(cr, .74);
        fill(cr, 0, 0, 4.3);
        ice(cr, .96);
        fill(cr, 0, -.6, 1.4);
    } else {
        const hour = part === 'hour';
        const length = hour ? 93 : (numbers ? 123 : 154);
        const w = hour ? 12.4 : 8.4;
        ink(cr, .38);
        stroke(cr, .5, -length + 2, 5, w + 2);
        ice(cr, .97);
        stroke(cr, 0, -length, 4, w);
        if (crystal) {
            ink(cr, .15);
            stroke(cr, w * .21, -length, -9, w * .33);
        }
    }
    cr.restore();
}
