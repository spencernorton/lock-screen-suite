// Draws one monitor's wallpaper with its weather inside the lock screen's blur
// effect: the effect captures the wallpaper, asks this for the passes in
// between, and paints the pipeline it gets back.

import Cogl from 'gi://Cogl';

import {addPassNode, createTarget, makeSnippet, setFloat} from './gpuPass.js';
import {part} from './sceneShader.js';

const {LINEAR, LINEAR_MIPMAP_LINEAR} = Cogl.PipelineFilter;
const {CLAMP_TO_EDGE, REPEAT} = Cogl.PipelineWrapMode;
const AIR_S = 1 / 16;
const snippets = new Map();

// A pipeline whose samplers are named in the shader, in layer order.
class Pass {
    constructor(context, {declarations, code}) {
        this.pipeline = Cogl.Pipeline.new(context);
        this._names = declarations.match(/uniform sampler2D ([^;]+);/)[1].split(', ');
        if (!snippets.has(code))
            snippets.set(code, makeSnippet(declarations, code));
        this._snippet = snippets.get(code);
        this._textures = {};
        this._ready = false;
    }

    // Every sampler has to be bound before the first use.
    bind(textures) {
        this._names.forEach((name, layer) => {
            const texture = textures[name];
            if (!texture || this._textures[name] === texture)
                return;
            this._textures[name] = texture;
            // Drawn targets have no smaller copies; pictures do.
            const drawn = ['before', 'base', 'soft', 'air_tex', 'sky_tex'].includes(name);
            this.pipeline.set_layer_texture(layer, texture);
            this.pipeline.set_layer_filters(layer, drawn ? LINEAR : LINEAR_MIPMAP_LINEAR, LINEAR);
            this.pipeline.set_layer_wrap_mode(layer, name === 'noise' ? REPEAT : CLAMP_TO_EDGE);
        });
        if (!this._ready) {
            this._ready = true;
            this.pipeline.add_snippet(this._snippet);
            this._names.forEach((name, layer) => {
                const at = this.pipeline.get_uniform_location(name);
                if (at >= 0)
                    this.pipeline.set_uniform_1i(at, layer);
            });
        }
    }

    set(values) {
        for (const name in values)
            setFloat(this.pipeline, name, values[name]);
    }
}

const closeEnough = (a, b) => a && Object.keys(b).every(name => Math.abs(a[name] - b[name]) < 0.002);

const same = (a, b) => a && Object.keys({...a, ...b}).every(name => a[name] === b[name]);

export class SceneRenderer {
    constructor() {
        this._scene = null;
        this.release();
    }

    /**
     * What to draw next. `scene` holds the textures by sampler name and the
     * values for each pass; see Atmosphere. `plain` draws the weather over the
     * captured wallpaper, with the user's own blur, instead of a prepared photo.
     */
    update(scene) {
        this._scene = scene;
    }

    get base() {
        return this._base;
    }

    /** Whether this is weather in front of an ordinary wallpaper. */
    get plain() {
        return Boolean(this._scene?.plain);
    }

    release() {
        this._context = this._base = this._sky = this._air = null;
        this._develop = this._clouds = this._fog = this._output = null;
        this._drawn = this._skyFor = null;      // what the picture and its clouds were last drawn for
    }

    // Adds the passes before the last one. `captured` says that the wallpaper in
    // `before` is new. True when the picture itself changed.
    addPasses(node, context, before, logicalW, logicalH, captured) {
        const {textures, develop, fog, weather, shift, plain, still} = this._scene;
        const {width, height} = before;
        if (this._context !== context || this._base?.width !== width || this._base?.height !== height) {
            this.release();
            this._context = context;
            this._base = createTarget(context, width, height, logicalW, logicalH);
            this._sky = createTarget(context, Math.ceil(width / 8), Math.ceil(height / 8), logicalW, logicalH);
            this._air = createTarget(context, Math.ceil(width / 2), Math.ceil(height / 2), logicalW, logicalH);
            this._develop = new Pass(context, part('develop'));
            this._clouds = new Pass(context, part('sky'));
            this._fog = new Pass(context, part('fog'));
            this._output = new Pass(context, part('weather'));
            this._clear = false;
            this._airAt = -1;
        }
        const aspect = logicalW / logicalH, {maps, noise} = textures;
        // Against what was drawn, not the frame before: snow settles too slowly to see in one frame.
        const developed = (plain && captured) || !closeEnough(this._drawn?.develop, develop) || !same(this._drawn.textures, textures);
        if (developed) {
            this._develop.bind({...Object.fromEntries(DEVELOP_SLOTS.map(name => [name, maps])), ...textures, before: before.texture});
            this._develop.set({...develop, aspect});
            addPassNode(node, this._base, this._develop.pipeline, logicalW, logicalH, 'LssScene develop');
            this._drawn = {develop, textures};
            // Snow on the ground changes nothing in the sky.
            const sky = {...develop, settled: 0};
            if (!closeEnough(this._skyFor?.sky, sky) || !same(this._skyFor.textures, textures)) {
                this._clouds.bind({base: this._base.texture, maps, cloudy: textures.cloudy ?? maps});
                this._clouds.set({clouds: develop.clouds, cloudy_on: textures.cloudy ? 1 : 0, gloom: develop.gloom, aspect});
                addPassNode(node, this._sky, this._clouds.pipeline, logicalW, logicalH, 'LssScene clouds');
                this._skyFor = {sky, textures};
            }
        }
        // Clear air needs drawing only once, and fog moves too slowly to need every frame.
        // With reduced motion its time stands still, and only the weather itself can change it.
        const clear = fog.fog <= 0 && fog.haze <= 0;
        const age = Math.abs(fog.time - this._airAt);
        const other = still && !closeEnough(this._airFor, fog);
        if (clear ? !this._clear : developed || age >= AIR_S || other || this._clear) {
            this._airAt = fog.time;
            this._airFor = fog;
            this._fog.bind({maps, noise});
            this._fog.set({...fog, aspect, shift});
            addPassNode(node, this._air, this._fog.pipeline, logicalW, logicalH, 'LssScene air');
            this._clear = clear;
        }
        this._output.set({...weather, aspect, shift, px: 1 / height});
        return developed;
    }

    output(soft, stepX, stepY) {
        this._output.bind({
            base: this._scene.plain ? soft : this._base.texture, soft, maps: this._scene.textures.maps,
            air_tex: this._air.texture, sky_tex: this._sky.texture, noise: this._scene.textures.noise,
        });
        this._output.set({step_x: stepX, step_y: stepY});
        return this._output.pipeline;
    }
}

const DEVELOP_SLOTS = ['photo', 'light_a', 'light_b', 'cloudy', 'wet_day', 'wet_night', 'snow_day', 'snow_night'];
