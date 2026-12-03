// Smooth multi-pass Dual-Kawase pyramid blur for lock-screen wallpapers.
//
// GNOME Shell's built-in Shell.BlurEffect caps MAX_RADIUS at 12 px and jumps
// straight to a single un-mipmapped 4x-8x downscale + bilinear upscale, which
// shows visible square grid artifacts on 4K displays at larger blur radii.
//
// LockBlurEffect replaces that with a true octave pyramid:
//   - 5-tap anti-aliased Kawase downsample (1/2, 1/4, ..., 1/2^N)
//   - 8-tap isotropic SIGGRAPH 2015 Dual-Kawase tent upsample back to native
//     full resolution (1/2^N -> ... -> 1/2 -> 1/1)
//   - Subtle 1-LSB interleaved gradient noise dithering on the final pass to
//     prevent 8-bit gradient banding on dark wallpapers
//   - Cached pyramid reused across clock ticks when ACTOR_DIRTY is clear
//   - Automatic fallback to Shell.BlurEffect if offscreen shaders are unavailable.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {computeKawasePlan, levelSize} from './blurPlan.js';

const DOWNSAMPLE_DECL = `
uniform float halfpixel_x;
uniform float halfpixel_y;
`;

const DOWNSAMPLE_CODE = `
vec2 hp = vec2(halfpixel_x, halfpixel_y);
vec2 uv = cogl_tex_coord_in[0].xy;
vec4 sum = texture2D(cogl_sampler0, uv) * 4.0;
sum += texture2D(cogl_sampler0, uv - hp * 2.0);
sum += texture2D(cogl_sampler0, uv + hp * 2.0);
sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y) * 2.0);
sum += texture2D(cogl_sampler0, uv + vec2(-hp.x, hp.y) * 2.0);
cogl_color_out = sum / 8.0;
`;

const UPSAMPLE_DECL = `
uniform float halfpixel_x;
uniform float halfpixel_y;
uniform float level_blend;
`;

const UPSAMPLE_CODE = `
vec2 hp = vec2(halfpixel_x, halfpixel_y);
vec2 uv = cogl_tex_coord_in[0].xy;
vec4 sum = texture2D(cogl_sampler0, uv + vec2(-hp.x * 2.0, 0.0));
sum += texture2D(cogl_sampler0, uv + vec2(-hp.x, hp.y)) * 2.0;
sum += texture2D(cogl_sampler0, uv + vec2(0.0, hp.y * 2.0));
sum += texture2D(cogl_sampler0, uv + vec2(hp.x, hp.y)) * 2.0;
sum += texture2D(cogl_sampler0, uv + vec2(hp.x * 2.0, 0.0));
sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y)) * 2.0;
sum += texture2D(cogl_sampler0, uv + vec2(0.0, -hp.y * 2.0));
sum += texture2D(cogl_sampler0, uv + vec2(-hp.x, -hp.y)) * 2.0;
vec4 color = sum / 12.0;
if (level_blend < 1.0)
    color = mix(texture2D(cogl_sampler1, uv), color, level_blend);
cogl_color_out = color;
`;

const OUTPUT_DECL = `
uniform float halfpixel_x;
uniform float halfpixel_y;
uniform float level_blend;
uniform float brightness;
`;

const OUTPUT_CODE = `
vec2 hp = vec2(halfpixel_x, halfpixel_y);
vec2 uv = cogl_tex_coord_in[0].xy;
vec4 color;
if (level_blend <= 0.0) {
    color = texture2D(cogl_sampler1, uv);
} else {
    vec4 sum = texture2D(cogl_sampler0, uv + vec2(-hp.x * 2.0, 0.0));
    sum += texture2D(cogl_sampler0, uv + vec2(-hp.x, hp.y)) * 2.0;
    sum += texture2D(cogl_sampler0, uv + vec2(0.0, hp.y * 2.0));
    sum += texture2D(cogl_sampler0, uv + vec2(hp.x, hp.y)) * 2.0;
    sum += texture2D(cogl_sampler0, uv + vec2(hp.x * 2.0, 0.0));
    sum += texture2D(cogl_sampler0, uv + vec2(hp.x, -hp.y)) * 2.0;
    sum += texture2D(cogl_sampler0, uv + vec2(0.0, -hp.y * 2.0));
    sum += texture2D(cogl_sampler0, uv + vec2(-hp.x, -hp.y)) * 2.0;
    color = sum / 12.0;
    if (level_blend < 1.0)
        color = mix(texture2D(cogl_sampler1, uv), color, level_blend);
}
color.rgb *= brightness;
float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
color.rgb = clamp(color.rgb + vec3((ign - 0.5) / 255.0), 0.0, 1.0);
cogl_color_out = color * cogl_color_in.a;
`;

let _downSnippet = null;
let _upSnippet = null;
let _outputSnippet = null;

function makeSnippet(declarations, code) {
    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
    snippet.set_replace(code);
    return snippet;
}

function getSnippets() {
    if (!_downSnippet)
        _downSnippet = makeSnippet(DOWNSAMPLE_DECL, DOWNSAMPLE_CODE);
    if (!_upSnippet)
        _upSnippet = makeSnippet(UPSAMPLE_DECL, UPSAMPLE_CODE);
    if (!_outputSnippet)
        _outputSnippet = makeSnippet(OUTPUT_DECL, OUTPUT_CODE);
    return {down: _downSnippet, up: _upSnippet, output: _outputSnippet};
}

function setFloat(pipeline, name, value) {
    const loc = pipeline.get_uniform_location(name);
    if (loc >= 0)
        pipeline.set_uniform_1f(loc, value);
}

function configureLayer(pipeline, layer, texture) {
    pipeline.set_layer_texture(layer, texture);
    pipeline.set_layer_filters(layer, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    pipeline.set_layer_wrap_mode(layer, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
}

function createTarget(context, width, height, logicalWidth, logicalHeight) {
    const texture = Cogl.Texture2D.new_with_size(context, width, height);
    texture.set_components(Cogl.TextureComponents.RGBA);
    texture.allocate();

    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    framebuffer.allocate();
    framebuffer.set_viewport(0, 0, width, height);
    framebuffer.orthographic(0, 0, logicalWidth, logicalHeight, -1, 1);

    const layerPipeline = Cogl.Pipeline.new(context);
    layerPipeline.set_layer_texture(0, texture);

    return {texture, framebuffer, layerPipeline, width, height};
}

function addPassNode(parent, target, pipeline, logicalWidth, logicalHeight, name) {
    const layerNode = Clutter.LayerNode.new_to_framebuffer(
        target.framebuffer,
        target.layerPipeline
    );
    layerNode.set_name(name);
    parent.add_child(layerNode);

    const pipelineNode = new Clutter.PipelineNode(pipeline);
    pipelineNode.set_name(`${name} sample`);
    pipelineNode.add_rectangle(new Clutter.ActorBox({
        x1: 0, y1: 0, x2: logicalWidth, y2: logicalHeight,
    }));
    layerNode.add_child(pipelineNode);
}

export const LockBlurEffect = GObject.registerClass({
    GTypeName: 'LssDualKawaseBlurEffect',
    Properties: {
        'radius': GObject.ParamSpec.double(
            'radius', null, null,
            GObject.ParamFlags.READWRITE,
            0.0, 400.0, 0.0
        ),
        'brightness': GObject.ParamSpec.double(
            'brightness', null, null,
            GObject.ParamFlags.READWRITE,
            0.0, 1.0, 1.0
        ),
    },
}, class LockBlurEffect extends Clutter.Effect {
    _init(params = {}) {
        this._radius = 0.0;
        this._brightness = 1.0;
        this._context = null;
        this._texWidth = 0;
        this._texHeight = 0;
        this._logicalWidth = 0;
        this._logicalHeight = 0;
        this._passesAllocated = 0;
        this._downTargets = [];
        this._upTargets = [];
        this._downPipelines = [];
        this._upPipelines = [];
        this._outputPipeline = null;
        this._appliedPasses = -1;
        this._appliedBlend = -1;
        this._blurValid = false;
        this._failed = false;
        super._init(params);
    }

    get radius() {
        return this._radius;
    }

    set radius(value) {
        const clamped = Number.isFinite(value) ? Math.min(400.0, Math.max(0.0, value)) : 0.0;
        if (Math.abs(this._radius - clamped) < 1e-4)
            return;
        this._radius = clamped;
        this._blurValid = false;
        if (clamped <= 0.05 && this._brightness >= 0.999)
            this._releaseTargets();
        this.queue_repaint();
        this.notify('radius');
    }

    get brightness() {
        return this._brightness;
    }

    set brightness(value) {
        const clamped = Number.isFinite(value) ? Math.min(1.0, Math.max(0.0, value)) : 1.0;
        if (Math.abs(this._brightness - clamped) < 1e-4)
            return;
        this._brightness = clamped;
        if (this._outputPipeline)
            setFloat(this._outputPipeline, 'brightness', clamped);
        this.queue_repaint();
        this.notify('brightness');
    }

    vfunc_set_actor(actor) {
        if (!actor)
            this._releaseTargets();
        this._blurValid = false;
        super.vfunc_set_actor(actor);
    }

    _releaseTargets() {
        this._downTargets = [];
        this._upTargets = [];
        this._downPipelines = [];
        this._upPipelines = [];
        this._outputPipeline = null;
        this._context = null;
        this._texWidth = 0;
        this._texHeight = 0;
        this._logicalWidth = 0;
        this._logicalHeight = 0;
        this._passesAllocated = 0;
        this._appliedPasses = -1;
        this._appliedBlend = -1;
        this._blurValid = false;
    }

    _ensureTargets(context, texW, texH, logicalW, logicalH, passes) {
        const resized = this._context !== context
            || this._texWidth !== texW
            || this._texHeight !== texH
            || this._logicalWidth !== logicalW
            || this._logicalHeight !== logicalH;

        if (resized) {
            this._releaseTargets();
            this._context = context;
            this._texWidth = texW;
            this._texHeight = texH;
            this._logicalWidth = logicalW;
            this._logicalHeight = logicalH;
        }

        const snippets = getSnippets();

        if (this._downTargets.length === 0) {
            this._downTargets[0] = createTarget(context, texW, texH, logicalW, logicalH);
        }

        for (let level = this._downTargets.length; level <= passes; level++) {
            const w = levelSize(texW, level);
            const h = levelSize(texH, level);
            this._downTargets[level] = createTarget(context, w, h, logicalW, logicalH);

            const src = this._downTargets[level - 1];
            const pipe = Cogl.Pipeline.new(context);
            configureLayer(pipe, 0, src.texture);
            pipe.add_snippet(snippets.down);
            setFloat(pipe, 'halfpixel_x', 0.5 / src.width);
            setFloat(pipe, 'halfpixel_y', 0.5 / src.height);
            this._downPipelines[level] = pipe;
        }

        for (let level = Math.max(1, this._upTargets.length); level < passes; level++) {
            const w = levelSize(texW, level);
            const h = levelSize(texH, level);
            this._upTargets[level] = createTarget(context, w, h, logicalW, logicalH);

            const pipe = Cogl.Pipeline.new(context);
            configureLayer(pipe, 0, this._downTargets[level + 1].texture);
            configureLayer(pipe, 1, this._downTargets[level].texture);
            pipe.add_snippet(snippets.up);
            setFloat(pipe, 'level_blend', 1.0);
            this._upPipelines[level] = pipe;
        }

        if (!this._outputPipeline) {
            const pipe = Cogl.Pipeline.new(context);
            const initialSrc = passes >= 1 ? this._downTargets[1] : this._downTargets[0];
            configureLayer(pipe, 0, initialSrc.texture);
            configureLayer(pipe, 1, this._downTargets[0].texture);
            pipe.add_snippet(snippets.output);
            setFloat(pipe, 'halfpixel_x', 0.5 / initialSrc.width);
            setFloat(pipe, 'halfpixel_y', 0.5 / initialSrc.height);
            setFloat(pipe, 'level_blend', 0.0);
            setFloat(pipe, 'brightness', this._brightness);
            this._outputPipeline = pipe;
        }

        if (passes > this._passesAllocated)
            this._passesAllocated = passes;
    }

    _configureSampling(passes, blend) {
        if (this._appliedPasses === passes && Math.abs(this._appliedBlend - blend) < 1e-4)
            return;

        for (let level = passes - 1; level >= 1; level--) {
            const src = level === passes - 1
                ? this._downTargets[level + 1]
                : this._upTargets[level + 1];
            const pipe = this._upPipelines[level];
            configureLayer(pipe, 0, src.texture);
            setFloat(pipe, 'halfpixel_x', 0.5 / src.width);
            setFloat(pipe, 'halfpixel_y', 0.5 / src.height);
            setFloat(pipe, 'level_blend', level === passes - 1 ? blend : 1.0);
        }

        const outSrc = passes === 0
            ? this._downTargets[0]
            : (passes === 1 ? this._downTargets[1] : this._upTargets[1]);
        configureLayer(this._outputPipeline, 0, outSrc.texture);
        setFloat(this._outputPipeline, 'halfpixel_x', 0.5 / outSrc.width);
        setFloat(this._outputPipeline, 'halfpixel_y', 0.5 / outSrc.height);
        setFloat(this._outputPipeline, 'level_blend', passes === 0 ? 0.0 : (passes === 1 ? blend : 1.0));
        setFloat(this._outputPipeline, 'brightness', this._brightness);

        this._appliedPasses = passes;
        this._appliedBlend = blend;
        this._blurValid = false;
    }

    vfunc_paint_node(node, paintContext, flags) {
        const actor = this.get_actor();
        if (!actor)
            return;

        const logicalW = actor.width;
        const logicalH = actor.height;
        if (logicalW <= 0 || logicalH <= 0)
            return;

        if (this._failed || (this._radius <= 0.05 && this._brightness >= 0.999)) {
            node.add_child(new Clutter.ActorNode(actor, -1));
            this._blurValid = false;
            return;
        }

        let context = null;
        try {
            context = actor.get_context()?.get_backend()?.get_cogl_context()
                ?? paintContext.get_framebuffer()?.get_context()
                ?? this._context;
        } catch {
            context = this._context;
        }
        if (!context) {
            node.add_child(new Clutter.ActorNode(actor, -1));
            return;
        }

        const resourceScale = Math.max(1, actor.get_resource_scale?.() ?? 1);
        const texW = Math.max(1, Math.ceil(logicalW * resourceScale));
        const texH = Math.max(1, Math.ceil(logicalH * resourceScale));
        const {passes, blend} = computeKawasePlan(this._radius * resourceScale, texW, texH);

        try {
            this._ensureTargets(context, texW, texH, logicalW, logicalH, passes);
            this._configureSampling(passes, blend);

            const dirty = (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
            if (!this._blurValid || dirty) {
                const sourceLayer = Clutter.LayerNode.new_to_framebuffer(
                    this._downTargets[0].framebuffer,
                    this._downTargets[0].layerPipeline
                );
                sourceLayer.set_name('LssDualKawase source');
                sourceLayer.add_child(new Clutter.ActorNode(actor, 255));
                node.add_child(sourceLayer);

                for (let level = 1; level <= passes; level++) {
                    addPassNode(
                        node,
                        this._downTargets[level],
                        this._downPipelines[level],
                        logicalW,
                        logicalH,
                        `LssDualKawase down ${level}`
                    );
                }

                for (let level = passes - 1; level >= 1; level--) {
                    addPassNode(
                        node,
                        this._upTargets[level],
                        this._upPipelines[level],
                        logicalW,
                        logicalH,
                        `LssDualKawase up ${level}`
                    );
                }

                this._blurValid = true;
            }

            const opacity = actor.get_paint_opacity() / 255.0;
            const outColor = new Cogl.Color();
            outColor.init_from_4f(opacity, opacity, opacity, opacity);
            this._outputPipeline.set_color(outColor);

            const outNode = new Clutter.PipelineNode(this._outputPipeline);
            outNode.set_name('LssDualKawase output');
            outNode.add_rectangle(new Clutter.ActorBox({
                x1: 0, y1: 0, x2: logicalW, y2: logicalH,
            }));
            node.add_child(outNode);
        } catch (e) {
            console.warn(`[lock-screen-suite] Dual-Kawase blur fallback: ${e}`);
            this._failed = true;
            this._releaseTargets();
            node.add_child(new Clutter.ActorNode(actor, -1));
        }
    }
});

export function createLockBlurEffect() {
    try {
        return new LockBlurEffect({name: 'blur'});
    } catch (e) {
        console.warn(`[lock-screen-suite] LockBlurEffect unavailable, using Shell.BlurEffect: ${e}`);
        return new Shell.BlurEffect({name: 'blur'});
    }
}
