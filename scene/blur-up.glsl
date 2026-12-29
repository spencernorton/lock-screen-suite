// 9-tap isotropic 3x3 B-spline tent filter: [1, 2, 1; 2, 4, 2; 1, 2, 1] / 16.
uniform float step_x;
uniform float step_y;
uniform float level_blend;

void main() {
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
}
