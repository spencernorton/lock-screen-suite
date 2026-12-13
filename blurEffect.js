// Optical-smooth multi-pass 16-bit pyramid blur for lock-screen wallpapers.
//
// GNOME Shell's built-in Shell.BlurEffect caps MAX_RADIUS at 12 px and jumps
// straight to a single un-mipmapped 4x-8x downscale + bilinear upscale, which
// shows visible square grid artifacts on 4K displays at larger blur radii.
// Performing an 8-bit 10-pass pyramid also bakes multi-pass contour banding
// into smooth dark skies that single-pass output dithering cannot erase.
//
// LockBlurEffect solves both:
//   - 16-bit half-float intermediate render targets (RGBA_FP_16161616_PRE,
//     with automatic fallback to RGBA_16161616_PRE and 8-bit RGBA) to
//     eliminate multi-pass quantization and chromatic banding
//   - 13-tap anti-aliased Jimenez downsample pyramid (1/2, 1/4, ..., 1/2^N)
//     to prevent shimmering and directional aliasing on fine detail
//   - 9-tap isotropic 3x3 B-spline tent upsample (with center tap) back to
//     native resolution (1/2^N -> ... -> 1/2 -> 1/1)
//   - 2-tap triangular-PDF (TPDF) interleaved gradient noise dithering on the
//     final 8-bit output pass to remove residual quantization error
//   - Split downsample-pyramid cache (_pyramidValid vs _blurValid) so live
//     radius/brightness animations during prompt focus-pull and unlock reveal
//     reuse the captured 4K source at 120 Hz without re-capturing the actor
//   - Automatic fallback to Shell.BlurEffect if offscreen shaders fail.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {computeKawasePlan, levelSize, upsampleFilterScale} from './blurPlan.js';

const DOWNSAMPLE_DECL = `
uniform float texel_x;
uniform float texel_y;
`;

// 13-tap Jimenez (SIGGRAPH 2014) anti-aliased box-tent downsample.
// Weights: center 4/32 + 4 inner 4/32 + 4 axial 2/32 + 4 corner 1/32 = 32/32.
const DOWNSAMPLE_CODE = `
vec2 t = vec2(texel_x, texel_y);
vec2 t2 = t * 2.0;
vec2 uv = cogl_tex_coord_in[0].xy;

vec4 a = texture2D(cogl_sampler0, uv + vec2(-t2.x,  t2.y));
vec4 b = texture2D(cogl_sampler0, uv + vec2(  0.0,  t2.y));
vec4 c = texture2D(cogl_sampler0, uv + vec2( t2.x,  t2.y));

vec4 d = texture2D(cogl_sampler0, uv + vec2(-t2.x,   0.0));
vec4 e = texture2D(cogl_sampler0, uv);
vec4 f = texture2D(cogl_sampler0, uv + vec2( t2.x,   0.0));

vec4 g = texture2D(cogl_sampler0, uv + vec2(-t2.x, -t2.y));
vec4 h = texture2D(cogl_sampler0, uv + vec2(  0.0, -t2.y));
vec4 i = texture2D(cogl_sampler0, uv + vec2( t2.x, -t2.y));

vec4 j = texture2D(cogl_sampler0, uv + vec2(-t.x,  t.y));
vec4 k = texture2D(cogl_sampler0, uv + vec2( t.x,  t.y));
vec4 l = texture2D(cogl_sampler0, uv + vec2(-t.x, -t.y));
vec4 m = texture2D(cogl_sampler0, uv + vec2( t.x, -t.y));

vec4 sum = e * 0.125;
sum += (j + k + l + m) * 0.125;
sum += (b + d + f + h) * 0.0625;
sum += (a + c + g + i) * 0.03125;
cogl_color_out = sum;
`;

const UPSAMPLE_DECL = `
uniform float step_x;
uniform float step_y;
uniform float level_blend;
`;

// 9-tap isotropic 3x3 B-spline tent filter: [1, 2, 1; 2, 4, 2; 1, 2, 1] / 16.
const UPSAMPLE_CODE = `
vec2 d = vec2(step_x, step_y);
vec2 uv = cogl_tex_coord_in[0].xy;

vec4 sum = texture2D(cogl_sampler0, uv) * 4.0;
sum += (texture2D(cogl_sampler0, uv + vec2(-d.x,  0.0)) +
        texture2D(cogl_sampler0, uv + vec2( d.x,  0.0)) +
        texture2D(cogl_sampler0, uv + vec2( 0.0, -d.y)) +
        texture2D(cogl_sampler0, uv + vec2( 0.0,  d.y))) * 2.0;
sum +=  texture2D(cogl_sampler0, uv + vec2(-d.x, -d.y)) +
        texture2D(cogl_sampler0, uv + vec2( d.x, -d.y)) +
        texture2D(cogl_sampler0, uv + vec2(-d.x,  d.y)) +
        texture2D(cogl_sampler0, uv + vec2( d.x,  d.y));

vec4 color = sum * 0.0625;
if (level_blend < 1.0)
    color = mix(texture2D(cogl_sampler1, uv), color, level_blend);
cogl_color_out = color;
`;

const OUTPUT_DECL = `
uniform float step_x;
uniform float step_y;
uniform float level_blend;
uniform float brightness;
uniform float zoom;
`;

const OUTPUT_CODE = `
vec2 d = vec2(step_x, step_y);
vec2 uv = (cogl_tex_coord_in[0].xy - vec2(0.5)) / max(zoom, 1.0) + vec2(0.5);
vec4 color;
if (level_blend <= 0.0) {
    color = texture2D(cogl_sampler1, uv);
} else {
    vec4 sum = texture2D(cogl_sampler0, uv) * 4.0;
    sum += (texture2D(cogl_sampler0, uv + vec2(-d.x,  0.0)) +
            texture2D(cogl_sampler0, uv + vec2( d.x,  0.0)) +
            texture2D(cogl_sampler0, uv + vec2( 0.0, -d.y)) +
            texture2D(cogl_sampler0, uv + vec2( 0.0,  d.y))) * 2.0;
    sum +=  texture2D(cogl_sampler0, uv + vec2(-d.x, -d.y)) +
            texture2D(cogl_sampler0, uv + vec2( d.x, -d.y)) +
            texture2D(cogl_sampler0, uv + vec2(-d.x,  d.y)) +
            texture2D(cogl_sampler0, uv + vec2( d.x,  d.y));
    color = sum * 0.0625;
    if (level_blend < 1.0)
        color = mix(texture2D(cogl_sampler1, uv), color, level_blend);
}
color.rgb *= brightness;
float n1 = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
float n2 = fract(52.9829189 * fract(dot(gl_FragCoord.xy + vec2(17.0, 31.0), vec2(0.06711056, 0.00583715))));
float tpdf = (n1 + n2 - 1.0) / 255.0;
float maxRgb = max(color.a, 0.0);
color.rgb = clamp(color.rgb + vec3(tpdf) * maxRgb, 0.0, maxRgb);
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

function allocateOffscreen(context, width, height) {
    // Prefer 16-bit half-float offscreens so multi-pass accumulation never
    // bakes 8-bit contour steps into dark wallpapers. Fall back cleanly to
    // 16-bit unorm and standard 8-bit RGBA on drivers without FP16 FBOs.
    const candidates = [];
    if (typeof Cogl.Texture2D.new_with_format === 'function') {
        if (Cogl.PixelFormat?.RGBA_FP_16161616_PRE !== undefined)
            candidates.push({label: 'fp16', format: Cogl.PixelFormat.RGBA_FP_16161616_PRE});
        if (Cogl.PixelFormat?.RGBA_16161616_PRE !== undefined)
            candidates.push({label: 'u16', format: Cogl.PixelFormat.RGBA_16161616_PRE});
    }

    for (const candidate of candidates) {
        try {
            const texture = Cogl.Texture2D.new_with_format(
                context, width, height, candidate.format
            );
            texture.allocate();
            const framebuffer = Cogl.Offscreen.new_with_texture(texture);
            framebuffer.allocate();
            return {texture, framebuffer, pixelFormat: candidate.label};
        } catch {
            // Driver/context does not support this high-bit-depth FBO format.
        }
    }

    const texture = Cogl.Texture2D.new_with_size(context, width, height);
    texture.set_components(Cogl.TextureComponents.RGBA);
    texture.allocate();
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    framebuffer.allocate();
    return {texture, framebuffer, pixelFormat: 'u8'};
}

function createTarget(context, width, height, logicalWidth, logicalHeight) {
    const {texture, framebuffer, pixelFormat} = allocateOffscreen(context, width, height);
    framebuffer.set_viewport(0, 0, width, height);
    framebuffer.orthographic(0, 0, logicalWidth, logicalHeight, -1, 1);

    const layerPipeline = Cogl.Pipeline.new(context);
    layerPipeline.set_layer_texture(0, texture);

    return {texture, framebuffer, layerPipeline, width, height, pixelFormat};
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
        'zoom': GObject.ParamSpec.double(
            'zoom', null, null,
            GObject.ParamFlags.READWRITE,
            1.0, 1.5, 1.0
        ),
    },
}, class LockBlurEffect extends Clutter.Effect {
    _init(params = {}) {
        this._radius = 0.0;
        this._brightness = 1.0;
        this._zoom = 1.0;
        this._context = null;
        this._texWidth = 0;
        this._texHeight = 0;
        this._logicalWidth = 0;
        this._logicalHeight = 0;
        this._passesAllocated = 0;
        this._pixelFormat = 'none';
        this._downTargets = [];
        this._upTargets = [];
        this._downPipelines = [];
        this._upPipelines = [];
        this._outputPipeline = null;
        this._appliedPasses = -1;
        this._appliedBlend = -1;
        this._pyramidValid = false;
        this._pyramidLevelsBuilt = 0;
        this._blurValid = false;
        this._failed = false;
        this._retrying = false;
        this._recoveryId = 0;
        this._fallback = null;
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
        // Changing radius only invalidates the cheap upsample/blend pass;
        // _pyramidValid stays true so live blur animations reuse the captured
        // 4K source and downsample levels without re-rendering the actor.
        this._blurValid = false;
        this._changed('radius');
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
        this._changed('brightness');
    }

    get zoom() {
        return this._zoom;
    }

    set zoom(value) {
        const clamped = Number.isFinite(value) ? Math.min(1.5, Math.max(1.0, value)) : 1.0;
        if (Math.abs(this._zoom - clamped) < 1e-4)
            return;
        this._zoom = clamped;
        if (this._outputPipeline)
            setFloat(this._outputPipeline, 'zoom', clamped);
        this._changed('zoom');
    }

    _isNeutral() {
        return this._radius <= 0.05 && this._brightness >= 0.999 && this._zoom <= 1.0005;
    }

    _changed(property) {
        if (this._isNeutral())
            this._releaseTargets();
        this.queue_repaint();
        this.notify(property);
    }

    vfunc_set_actor(actor) {
        if (this._recoveryId) {
            GLib.source_remove(this._recoveryId);
            this._recoveryId = 0;
        }
        if (!actor)
            this._releaseTargets();
        this._pyramidValid = false;
        this._pyramidLevelsBuilt = 0;
        this._blurValid = false;
        super.vfunc_set_actor(actor);
    }

    // Never mutate the actor's effect list while building its paint graph.
    // Retry one lost allocation, then let Shell handle this wallpaper.
    _recover(actor) {
        this._failed = true;
        this._releaseTargets();
        this._recoveryId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._recoveryId = 0;
            if (this.get_actor() !== actor || actor.get_effect('blur') !== this)
                return GLib.SOURCE_REMOVE;
            if (!this._retrying) {
                this._retrying = true;
                this._failed = false;
                this.queue_repaint();
            } else {
                try {
                    const fallback = new Shell.BlurEffect({
                        name: 'blur',
                        radius: Math.round(this._radius),
                        brightness: this._brightness,
                    });
                    actor.remove_effect(this);
                    actor.add_effect_with_name('blur', fallback);
                    this._fallback = fallback;
                } catch (e) {
                    console.warn(`[lock-screen-suite] Shell blur unavailable: ${e}`);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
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
        this._pixelFormat = 'none';
        this._appliedPasses = -1;
        this._appliedBlend = -1;
        this._pyramidValid = false;
        this._pyramidLevelsBuilt = 0;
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
            this._pixelFormat = this._downTargets[0].pixelFormat;
        }

        for (let level = this._downTargets.length; level <= passes; level++) {
            const w = levelSize(texW, level);
            const h = levelSize(texH, level);
            this._downTargets[level] = createTarget(context, w, h, logicalW, logicalH);

            const src = this._downTargets[level - 1];
            const pipe = Cogl.Pipeline.new(context);
            configureLayer(pipe, 0, src.texture);
            pipe.add_snippet(snippets.down);
            setFloat(pipe, 'texel_x', 1.0 / src.width);
            setFloat(pipe, 'texel_y', 1.0 / src.height);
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
            setFloat(pipe, 'step_x', 1.0 / initialSrc.width);
            setFloat(pipe, 'step_y', 1.0 / initialSrc.height);
            setFloat(pipe, 'level_blend', 0.0);
            setFloat(pipe, 'brightness', this._brightness);
            setFloat(pipe, 'zoom', this._zoom);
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
            const scale = upsampleFilterScale(level, passes, blend);
            const pipe = this._upPipelines[level];
            configureLayer(pipe, 0, src.texture);
            setFloat(pipe, 'step_x', scale / src.width);
            setFloat(pipe, 'step_y', scale / src.height);
            setFloat(pipe, 'level_blend', level === passes - 1 ? blend : 1.0);
        }

        const outSrc = passes === 0
            ? this._downTargets[0]
            : (passes === 1 ? this._downTargets[1] : this._upTargets[1]);
        const outScale = upsampleFilterScale(0, passes, blend);
        configureLayer(this._outputPipeline, 0, outSrc.texture);
        setFloat(this._outputPipeline, 'step_x', outScale / outSrc.width);
        setFloat(this._outputPipeline, 'step_y', outScale / outSrc.height);
        setFloat(this._outputPipeline, 'level_blend', passes === 0 ? 0.0 : (passes === 1 ? blend : 1.0));
        setFloat(this._outputPipeline, 'brightness', this._brightness);
        setFloat(this._outputPipeline, 'zoom', this._zoom);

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

        if (this._failed || this._isNeutral()) {
            node.add_child(new Clutter.ActorNode(actor, -1));
            this._pyramidValid = false;
            this._pyramidLevelsBuilt = 0;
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
            let pyramidRebuilt = false;

            if (!this._pyramidValid || dirty) {
                const sourceLayer = Clutter.LayerNode.new_to_framebuffer(
                    this._downTargets[0].framebuffer,
                    this._downTargets[0].layerPipeline
                );
                sourceLayer.set_name('LssBlur source');
                sourceLayer.add_child(new Clutter.ActorNode(actor, 255));
                node.add_child(sourceLayer);

                for (let level = 1; level <= passes; level++) {
                    addPassNode(
                        node,
                        this._downTargets[level],
                        this._downPipelines[level],
                        logicalW,
                        logicalH,
                        `LssBlur down ${level}`
                    );
                }

                this._pyramidValid = true;
                this._pyramidLevelsBuilt = passes;
                pyramidRebuilt = true;
            } else if (passes > this._pyramidLevelsBuilt) {
                // Extend the cached downsample pyramid only for newly required
                // deeper octaves (e.g., when blur deepens on password prompt).
                for (let level = this._pyramidLevelsBuilt + 1; level <= passes; level++) {
                    addPassNode(
                        node,
                        this._downTargets[level],
                        this._downPipelines[level],
                        logicalW,
                        logicalH,
                        `LssBlur down ${level}`
                    );
                }
                this._pyramidLevelsBuilt = passes;
                pyramidRebuilt = true;
            }

            if (!this._blurValid || pyramidRebuilt) {
                for (let level = passes - 1; level >= 1; level--) {
                    addPassNode(
                        node,
                        this._upTargets[level],
                        this._upPipelines[level],
                        logicalW,
                        logicalH,
                        `LssBlur up ${level}`
                    );
                }
                this._blurValid = true;
            }

            const opacity = actor.get_paint_opacity() / 255.0;
            const outColor = new Cogl.Color();
            outColor.init_from_4f(opacity, opacity, opacity, opacity);
            this._outputPipeline.set_color(outColor);

            const outNode = new Clutter.PipelineNode(this._outputPipeline);
            outNode.set_name('LssBlur output');
            outNode.add_rectangle(new Clutter.ActorBox({
                x1: 0, y1: 0, x2: logicalW, y2: logicalH,
            }));
            node.add_child(outNode);
            this._retrying = false;
        } catch (e) {
            console.warn(`[lock-screen-suite] Pyramid blur fallback: ${e}`);
            this._recover(actor);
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
