// One-shot GPU desktop snapshot and single-pass 120 Hz transition shader.
//
// Captures a monitor's desktop actor subtree once into a GPU-resident
// Cogl.Texture2D via LayerNode with zero CPU readback, warms the transition
// output pipeline on the same pre-warm paint via a 1x1 scratch FBO, and draws
// a single textured quad per monitor on every animation frame. Never exposes
// raw un-transformed desktop clones if GPU capture or context lookup fails.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {makeSnippet} from './gpuPass.js';
import {part} from './sceneShader.js';

const uniformNames = () => part('transition').declarations.match(/(?<=uniform float )[^;]+/g).join(', ').split(', ');

let _transitionSnippet = null;

function getTransitionSnippet() {
    if (!_transitionSnippet) {
        _transitionSnippet = makeSnippet(part('transition').declarations, part('transition').code);
    }
    return _transitionSnippet;
}

const DEG_TO_RAD = Math.PI / 180;

export const DesktopTransitionEffect = GObject.registerClass({
    GTypeName: 'LssDesktopTransitionEffect',
}, class DesktopTransitionEffect extends Clutter.Effect {
    _init(params = {}) {
        this._context = null;
        this._texture = null;
        this._framebuffer = null;
        this._capturePipeline = null;
        this._outputPipeline = null;
        this._warmTexture = null;
        this._warmFramebuffer = null;
        this._warmCapturePipeline = null;
        this._locs = null;
        this._texWidth = 0;
        this._texHeight = 0;
        this._logicalWidth = 0;
        this._logicalHeight = 0;
        this._captured = false;
        this._warmed = false;
        this._failed = false;
        this._allowActorFallback = false;
        this._failNotifyId = 0;
        this._onFailed = null;
        this._state = {
            planeOpacity: 0.0,
            scale: 1.0,
            offsetX: 0.0,
            offsetY: 0.0,
            pitchDeg: 0.0,
            yawDeg: 0.0,
            cornerRadius: 0.0,
            sheenStrength: 0.0,
            sheenPos: 0.5,
            maskMode: 0,
            maskParamA: 1.0,
            maskParamB: 0.05,
            maskEdgeGlow: 0.0,
            normLeft: 0.0,
            normRight: 1.0,
            primaryCenterNorm: 0.5,
        };
        super._init(params);
    }

    get captured() {
        return this._captured && this._warmed;
    }

    get failed() {
        return this._failed;
    }

    get allowActorFallback() {
        return this._allowActorFallback;
    }

    set allowActorFallback(value) {
        this._allowActorFallback = Boolean(value);
        this.queue_repaint();
    }

    set onFailed(cb) {
        this._onFailed = typeof cb === 'function' ? cb : null;
    }

    get currentState() {
        return this._state;
    }

    setState(state) {
        this._state = state;
        if (this._outputPipeline && this._locs)
            this._applyUniforms();
        this.queue_repaint();
    }

    forceFallback() {
        this._failed = true;
        this._release();
    }

    vfunc_set_actor(actor) {
        if (!actor) {
            if (this._failNotifyId) {
                GLib.source_remove(this._failNotifyId);
                this._failNotifyId = 0;
            }
            this._onFailed = null;
            this._release();
        }
        super.vfunc_set_actor(actor);
    }

    _releaseWarm() {
        this._warmTexture = null;
        this._warmFramebuffer = null;
        this._warmCapturePipeline = null;
    }

    _release() {
        this._releaseWarm();
        this._texture = null;
        this._framebuffer = null;
        this._capturePipeline = null;
        this._outputPipeline = null;
        this._locs = null;
        this._context = null;
        this._texWidth = 0;
        this._texHeight = 0;
        this._logicalWidth = 0;
        this._logicalHeight = 0;
        this._captured = false;
        this._warmed = false;
    }

    _markFailed() {
        this._failed = true;
        this._release();
        if (!this._failNotifyId && this._onFailed) {
            this._failNotifyId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._failNotifyId = 0;
                this._onFailed?.();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _ensureTarget(context, texW, texH, logicalW, logicalH) {
        if (this._context === context &&
            this._texWidth === texW &&
            this._texHeight === texH &&
            this._logicalWidth === logicalW &&
            this._logicalHeight === logicalH &&
            this._outputPipeline) {
            return;
        }

        this._release();
        this._context = context;
        this._texWidth = texW;
        this._texHeight = texH;
        this._logicalWidth = logicalW;
        this._logicalHeight = logicalH;

        const texture = Cogl.Texture2D.new_with_size(context, texW, texH);
        texture.set_components(Cogl.TextureComponents.RGBA);
        texture.allocate();

        const framebuffer = Cogl.Offscreen.new_with_texture(texture);
        framebuffer.allocate();
        framebuffer.set_viewport(0, 0, texW, texH);
        framebuffer.orthographic(0, 0, logicalW, logicalH, -1, 1);

        const zeroColor = new Cogl.Color();
        zeroColor.init_from_4f(0, 0, 0, 0);

        const capturePipeline = Cogl.Pipeline.new(context);
        capturePipeline.set_layer_texture(0, texture);
        capturePipeline.set_color(zeroColor);

        const outputPipeline = Cogl.Pipeline.new(context);
        outputPipeline.set_layer_texture(0, texture);
        outputPipeline.set_layer_filters(
            0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR
        );
        outputPipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        outputPipeline.add_snippet(getTransitionSnippet());

        // Tiny 1x1 scratch FBO used once during pre-warm to compile/bind/draw
        // the transition shader on the GPU without touching visible pixels.
        const warmTexture = Cogl.Texture2D.new_with_size(context, 1, 1);
        warmTexture.set_components(Cogl.TextureComponents.RGBA);
        warmTexture.allocate();
        const warmFramebuffer = Cogl.Offscreen.new_with_texture(warmTexture);
        warmFramebuffer.allocate();
        warmFramebuffer.set_viewport(0, 0, 1, 1);
        warmFramebuffer.orthographic(0, 0, 1, 1, -1, 1);
        const warmCapturePipeline = Cogl.Pipeline.new(context);
        warmCapturePipeline.set_layer_texture(0, warmTexture);
        warmCapturePipeline.set_color(zeroColor);

        const locs = {};
        for (const name of uniformNames())
            locs[name] = outputPipeline.get_uniform_location(name);

        this._texture = texture;
        this._framebuffer = framebuffer;
        this._capturePipeline = capturePipeline;
        this._outputPipeline = outputPipeline;
        this._warmTexture = warmTexture;
        this._warmFramebuffer = warmFramebuffer;
        this._warmCapturePipeline = warmCapturePipeline;
        this._locs = locs;
        this._applyUniforms();
    }

    _setFloat(name, value) {
        const loc = this._locs?.[name] ?? -1;
        if (loc >= 0)
            this._outputPipeline.set_uniform_1f(loc, value);
    }

    _applyUniforms(warmDraw = false) {
        const s = this._state;
        const aspect = this._logicalHeight > 0 ? this._logicalWidth / this._logicalHeight : 1.7778;
        this._setFloat('aspect', aspect);
        this._setFloat('texel_x', this._texWidth > 0 ? 1.0 / this._texWidth : 0.0005);
        this._setFloat('texel_y', this._texHeight > 0 ? 1.0 / this._texHeight : 0.0005);
        if (warmDraw) {
            this._setFloat('plane_opacity', 1.0);
            this._setFloat('scale', 1.0);
            this._setFloat('offset_x', 0.0);
            this._setFloat('offset_y', 0.0);
            this._setFloat('rot_pitch', 0.0);
            this._setFloat('rot_yaw', 0.0);
            this._setFloat('corner_radius', 0.0);
            this._setFloat('sheen_strength', 0.0);
            this._setFloat('sheen_pos', 0.5);
            this._setFloat('mask_mode', 0);
            this._setFloat('mask_a', 1.0);
            this._setFloat('mask_b', 0.05);
            this._setFloat('mask_glow', 0.0);
            this._setFloat('norm_left', 0.0);
            this._setFloat('norm_right', 1.0);
            this._setFloat('primary_cx', 0.5);
            return;
        }
        this._setFloat('plane_opacity', s.planeOpacity ?? 0.0);
        this._setFloat('scale', s.scale ?? 1.0);
        this._setFloat('offset_x', s.offsetX ?? 0.0);
        this._setFloat('offset_y', s.offsetY ?? 0.0);
        this._setFloat('rot_pitch', (s.pitchDeg ?? 0.0) * DEG_TO_RAD);
        this._setFloat('rot_yaw', (s.yawDeg ?? 0.0) * DEG_TO_RAD);
        this._setFloat('corner_radius', s.cornerRadius ?? 0.0);
        this._setFloat('sheen_strength', s.sheenStrength ?? 0.0);
        this._setFloat('sheen_pos', s.sheenPos ?? 0.5);
        this._setFloat('mask_mode', s.maskMode ?? 0);
        this._setFloat('mask_a', s.maskParamA ?? 1.0);
        this._setFloat('mask_b', s.maskParamB ?? 0.05);
        this._setFloat('mask_glow', s.maskEdgeGlow ?? 0.0);
        this._setFloat('norm_left', s.normLeft ?? 0.0);
        this._setFloat('norm_right', s.normRight ?? 1.0);
        this._setFloat('primary_cx', s.primaryCenterNorm ?? 0.5);
    }

    vfunc_paint_node(node, paintContext, _flags) {
        const actor = this.get_actor();
        if (!actor)
            return;

        const logicalW = actor.width;
        const logicalH = actor.height;
        if (logicalW <= 0 || logicalH <= 0)
            return;

        // Never paint raw desktop clones until the caller has explicitly
        // applied safe fallback transforms/opacity outside paint.
        if (this._failed) {
            if (this._allowActorFallback)
                node.add_child(new Clutter.ActorNode(actor, -1));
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
            this._markFailed();
            return;
        }

        const resourceScale = Math.max(1, actor.get_resource_scale?.() ?? 1);
        const texW = Math.max(1, Math.ceil(logicalW * resourceScale));
        const texH = Math.max(1, Math.ceil(logicalH * resourceScale));

        try {
            this._ensureTarget(context, texW, texH, logicalW, logicalH);

            if (!this._captured) {
                const captureLayer = Clutter.LayerNode.new_to_framebuffer(
                    this._framebuffer,
                    this._capturePipeline
                );
                captureLayer.set_name('LssDesktop snapshot capture');
                captureLayer.add_child(new Clutter.ActorNode(actor, 255));
                node.add_child(captureLayer);
                this._captured = true;
            }

            const invisible = (this._state?.planeOpacity ?? 0) <= 0.0005;
            if (invisible) {
                if (!this._warmed && this._warmFramebuffer && this._warmCapturePipeline) {
                    // Execute the actual fragment shader + sampler once into the
                    // 1x1 private scratch FBO so compilation/linking/binding
                    // completes during pre-warm rather than animation frame 1.
                    this._applyUniforms(true);
                    const warmColor = new Cogl.Color();
                    warmColor.init_from_4f(1, 1, 1, 1);
                    this._outputPipeline.set_color(warmColor);

                    const warmLayer = Clutter.LayerNode.new_to_framebuffer(
                        this._warmFramebuffer,
                        this._warmCapturePipeline
                    );
                    warmLayer.set_name('LssDesktop shader warm');
                    const warmQuad = new Clutter.PipelineNode(this._outputPipeline);
                    warmQuad.set_name('LssDesktop shader warm quad');
                    warmQuad.add_rectangle(new Clutter.ActorBox({x1: 0, y1: 0, x2: 1, y2: 1}));
                    warmLayer.add_child(warmQuad);
                    node.add_child(warmLayer);
                    this._warmed = true;
                } else if (this._warmed && this._warmFramebuffer) {
                    this._releaseWarm();
                }
                return;
            }

            this._warmed = true;
            if (this._warmFramebuffer)
                this._releaseWarm();

            this._applyUniforms();

            const opacity = actor.get_paint_opacity() / 255.0;
            const outColor = new Cogl.Color();
            outColor.init_from_4f(opacity, opacity, opacity, opacity);
            this._outputPipeline.set_color(outColor);

            const outNode = new Clutter.PipelineNode(this._outputPipeline);
            outNode.set_name('LssDesktop transition quad');
            outNode.add_rectangle(new Clutter.ActorBox({
                x1: 0, y1: 0, x2: logicalW, y2: logicalH,
            }));
            node.add_child(outNode);
        } catch (e) {
            console.warn(`[lock-screen-suite] Desktop snapshot fallback: ${e}`);
            this._markFailed();
        }
    }
});

export function createDesktopTransitionEffect() {
    try {
        return new DesktopTransitionEffect({name: 'lss-desktop-transition'});
    } catch (e) {
        console.warn(`[lock-screen-suite] DesktopTransitionEffect unavailable: ${e}`);
        return null;
    }
}
