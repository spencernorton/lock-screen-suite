#define v_uv cogl_tex_coord_in[0].xy
// What the moving clouds need to know about the picture, at an eighth of its size.
// r: cloud here, g: how thick it is, b: safely inside the sky.
uniform sampler2D base, maps, cloudy;
uniform float clouds, cloudy_on, gloom, aspect;
#include "clouds.glsl"
float stands_out(vec3 c) { return warmth(c) + 0.8 * lum(c); }

void main() {
    vec2 uv = v_uv;
    // The picture's own clouds stand out against the sky around them.
    vec3 here = vec3(0.0), thick = vec3(0.0), wide = vec3(0.0);
    for (int i = 0; i < 24; i++) {
        float n = float(i) + 0.5, a = n * 2.399963;
        vec2 way = vec2(cos(a) / aspect, sin(a)) * sqrt(n / 24.0);
        vec2 p0 = uv + way * 0.006, p1 = uv + way * 0.030, p2 = uv + way * 0.16;
        vec3 c0 = texture(base, p0).rgb, c1 = texture(base, p1).rgb, c2 = texture(base, p2).rgb;
        here += vec3(stands_out(c0), lum(c0), 1.0) * (0.001 + texture(maps, p0).r);
        thick += vec3(stands_out(c1), lum(c1), 1.0) * (0.001 + texture(maps, p1).r);
        wide += vec3(stands_out(c2), lum(c2), 1.0) * (0.001 + texture(maps, p2).r * lum(c2));    // more sky than rock
    }
    here /= here.z; thick /= thick.z; wide /= wide.z;
    vec2 own = smoothstep(-0.25, 0.25, vec2(here.x, thick.x) - wide.x);
    vec2 body = vec2(cloud(textureLod(cloudy, uv, 2.5).rgb), cloud(textureLod(cloudy, uv, 5.0).rgb));
    body *= grown(body.x, body.y, clouds);
    // A re-lit picture can show a peak where the photo had mist, so its land is told by its colour too.
    float open = 0.0;
    for (int i = 0; i < 20; i++) {
        float n = float(i) + 0.5, a = n * 2.399963;
        vec2 at = uv + vec2(cos(a) / aspect, sin(a)) * sqrt(n / 20.0) * 0.011;
        vec3 c = textureLod(cloudy, at, 1.0).rgb;
        float bright = smoothstep(0.64 + 0.14 * gloom, 0.78 + 0.12 * gloom, lum(texture(base, at).rgb) / wide.y);
        float airy = max(smoothstep(-0.20, -0.35, warmth(c)), smoothstep(0.52, 0.64, lum(c))) * (1.0 - rock(c));
        open += smoothstep(0.85, 1.0, textureLod(maps, at, 1.0).r) * mix(bright, airy, cloudy_on) / 20.0;
    }
    open = smoothstep(0.70, 0.98, open);
    cogl_color_out = vec4(mix(own, body, cloudy_on * smoothstep(0.0, 0.3, clouds)), open, 1.0);
}
