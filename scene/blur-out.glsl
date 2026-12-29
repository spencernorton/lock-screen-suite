// The last upsample, with the zoom, the dimming and a dither to 8 bits.
uniform float step_x;
uniform float step_y;
uniform float level_blend;
uniform float brightness;
uniform float zoom;

void main() {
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
}
