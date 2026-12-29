// Small pieces shared by the lock screen's drawing passes.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';

export function makeSnippet(declarations, code) {
    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
    snippet.set_replace(code);
    return snippet;
}

export function setFloat(pipeline, name, value) {
    const loc = pipeline.get_uniform_location(name);
    if (loc >= 0)
        pipeline.set_uniform_1f(loc, value);
}

export function configureLayer(pipeline, layer, texture) {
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

export function createTarget(context, width, height, logicalWidth, logicalHeight) {
    const {texture, framebuffer, pixelFormat} = allocateOffscreen(context, width, height);
    framebuffer.set_viewport(0, 0, width, height);
    framebuffer.orthographic(0, 0, logicalWidth, logicalHeight, -1, 1);

    const layerPipeline = Cogl.Pipeline.new(context);
    layerPipeline.set_layer_texture(0, texture);

    return {texture, framebuffer, layerPipeline, width, height, pixelFormat};
}

export function addPassNode(parent, target, pipeline, logicalWidth, logicalHeight, name) {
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
