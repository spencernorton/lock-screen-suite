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

import {addPassNode, configureLayer, createTarget, makeSnippet, setFloat} from './gpuPass.js';
import {computeKawasePlan, levelSize, upsampleFilterScale} from './blurPlan.js';
import {part} from './sceneShader.js';

let _downSnippet = null;
let _upSnippet = null;
let _outputSnippet = null;

function getSnippets() {
    const snippet = name => makeSnippet(part(name).declarations, part(name).code);
    _downSnippet ??= snippet('blur-down');
    _upSnippet ??= snippet('blur-up');
    _outputSnippet ??= snippet('blur-out');
    return {down: _downSnippet, up: _upSnippet, output: _outputSnippet};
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
        this._scene = null;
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
        this._finished = null;
        this._finishPipeline = null;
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

    // The wallpaper with its light and weather, or null for the wallpaper alone.
    // The renderer keeps its own cached picture, so moving weather never
    // touches the actor or the blur.
    setScene(renderer) {
        if (renderer === this._scene) {
            if (renderer)
                this.queue_repaint();
            return;
        }
        this._scene?.release();
        this._scene = renderer;
        this._sourceChanged();
        if (this._isNeutral())
            this._releaseTargets();
        this.queue_repaint();
    }

    // The blur starts from the captured wallpaper, or from the scene's picture.
    _sourceChanged() {
        this._pyramidValid = false;
        this._pyramidLevelsBuilt = 0;
        this._blurValid = false;
        this._pyramidSource = null;
    }

    _isNeutral() {
        return !this._scene && this._radius <= 0.05 && this._brightness >= 0.999 && this._zoom <= 1.0005;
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
        this._finished = null;
        this._finishPipeline = null;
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
        this._pyramidSource = null;
        this._scene?.release();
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

        // The blur as it would show without weather, for the weather to fall over.
        if (this._scene?.plain && passes >= 1 && !this._finishPipeline) {
            this._finished = createTarget(context, texW, texH, logicalW, logicalH);
            const pipe = Cogl.Pipeline.new(context);
            configureLayer(pipe, 0, this._downTargets[1].texture);
            configureLayer(pipe, 1, this._downTargets[0].texture);
            pipe.add_snippet(snippets.output);
            this._finishPipeline = pipe;
            this._appliedPasses = -1;       // give it the sampling below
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
        const finish = (pipe, brightness, zoom) => {
            configureLayer(pipe, 0, outSrc.texture);
            setFloat(pipe, 'step_x', outScale / outSrc.width);
            setFloat(pipe, 'step_y', outScale / outSrc.height);
            setFloat(pipe, 'level_blend', passes === 0 ? 0.0 : (passes === 1 ? blend : 1.0));
            setFloat(pipe, 'brightness', brightness);
            setFloat(pipe, 'zoom', zoom);
        };
        finish(this._outputPipeline, this._brightness, this._zoom);
        // The weather dims and zooms for itself.
        if (this._finishPipeline)
            finish(this._finishPipeline, 1.0, 1.0);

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
        const scene = this._scene;
        const {passes, blend} = computeKawasePlan(this._radius * resourceScale, texW, texH);

        try {
            this._ensureTargets(context, texW, texH, logicalW, logicalH, passes);
            this._configureSampling(passes, blend);

            const dirty = (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
            const captured = !this._pyramidValid || dirty;
            let pyramidRebuilt = false;

            if (captured) {
                const sourceLayer = Clutter.LayerNode.new_to_framebuffer(
                    this._downTargets[0].framebuffer,
                    this._downTargets[0].layerPipeline
                );
                sourceLayer.set_name('LssBlur source');
                sourceLayer.add_child(new Clutter.ActorNode(actor, 255));
                node.add_child(sourceLayer);
                this._pyramidValid = true;
                this._pyramidLevelsBuilt = 0;
                pyramidRebuilt = true;
            }
            if (scene?.addPasses(node, context, this._downTargets[0], logicalW, logicalH, captured)) {
                this._pyramidLevelsBuilt = 0;
                pyramidRebuilt = true;
            }
            const source = scene ? scene.base : this._downTargets[0];
            if (passes >= 1 && this._pyramidSource !== source.texture) {
                this._pyramidSource = source.texture;
                configureLayer(this._downPipelines[1], 0, source.texture);
                this._pyramidLevelsBuilt = 0;
            }

            // Build only the levels that are missing, such as the deeper
            // ones the blur needs as the password prompt opens.
            for (let level = this._pyramidLevelsBuilt + 1; level <= passes; level++) {
                addPassNode(
                    node,
                    this._downTargets[level],
                    this._downPipelines[level],
                    logicalW,
                    logicalH,
                    `LssBlur down ${level}`
                );
                this._pyramidLevelsBuilt = level;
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
                if (scene?.plain && passes >= 1)
                    addPassNode(node, this._finished, this._finishPipeline, logicalW, logicalH, 'LssBlur finish');
                this._blurValid = true;
            }

            const opacity = actor.get_paint_opacity() / 255.0;
            const outColor = new Cogl.Color();
            outColor.init_from_4f(opacity, opacity, opacity, opacity);
            let output = this._outputPipeline;
            if (scene) {
                const soft = passes === 0 ? source : scene.plain ? this._finished
                    : passes === 1 ? this._downTargets[1] : this._upTargets[1];
                output = scene.output(soft.texture, 1 / soft.width, 1 / soft.height);
            }
            output.set_color(outColor);

            const outNode = new Clutter.PipelineNode(output);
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
