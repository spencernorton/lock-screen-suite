// 13-tap Jimenez (SIGGRAPH 2014) anti-aliased box-tent downsample.
// Weights: center 4/32 + 4 inner 4/32 + 4 axial 2/32 + 4 corner 1/32 = 32/32.
uniform float texel_x;
uniform float texel_y;

void main() {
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
}
