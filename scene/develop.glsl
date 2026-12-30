#define v_uv cogl_tex_coord_in[0].xy
// The wallpaper in this light and this weather. Redrawn only when either changes.
uniform sampler2D before, photo, maps, light_a, light_b, cloudy, wet_day, wet_night, snow_day, snow_night, noise;
uniform float own_a, own_b, own_wet, light_mix, clouds, sunlit, daylight, gloom, settled, snowy, dark, aspect, arrive;
uniform float tint_r, tint_g, tint_b;
#include "clouds.glsl"
float mask, fine, busy;

// How much detail there is at two sizes, from ever smaller copies of a picture.
float uneven(float a, float b, float c, float d) { return abs(a / (c + 0.02) - 1.0) + abs(b / (d + 0.02) - 1.0); }

vec3 look(sampler2D t, float own, vec2 uv) {
    if (own > 0.5)
        return texture(photo, uv).rgb;
    // The looks are half the photo's size. Its finest detail goes back on the land,
    // and empty sky is smoothed so dark gradients do not band.
    // Where the two pictures differ, as with sky in place of a misty hill, the photo's detail has no place.
    vec3 c = texture(t, uv).rgb, even = textureLod(t, uv, 3.0).rgb;
    float has = uneven(lum(textureLod(t, uv, 1.0).rgb), lum(textureLod(t, uv, 2.0).rgb), lum(even), lum(textureLod(t, uv, 4.0).rgb));
    c *= mix(1.0, fine, (1.0 - mask) * smoothstep(0.35, 0.8, (has + 0.004) / (busy + 0.004)));
    float open = smoothstep(0.97, 1.0, textureLod(maps, uv, 5.0).r) * smoothstep(0.05, 0.012, length(c - even));
    return mix(c, even, open);
}

float grain(vec2 p) {
    return texture(noise, p).r * 0.5 + texture(noise, p * 2.7 + 0.31).g * 0.3 + texture(noise, p * 7.1 + 0.67).b * 0.2;
}

void main() {
    vec2 uv = v_uv;
    mask = texture(maps, uv).r;
    vec3 here = texture(photo, uv).rgb + 0.02;
    vec3 around = textureLod(photo, uv, 1.6).rgb + 0.02;
    fine = clamp(dot(here, vec3(0.33)) / dot(around, vec3(0.33)), 0.7, 1.4);
    busy = uneven(lum(textureLod(photo, uv, 2.0).rgb), lum(textureLod(photo, uv, 3.0).rgb), lum(textureLod(photo, uv, 4.0).rgb), lum(textureLod(photo, uv, 5.0).rgb));

    vec3 clear = mix(look(light_a, own_a, uv), look(light_b, own_b, uv), light_mix);
    if (clouds > 0.0) {
        // By day the cloudy picture brings its own blue sky. In any other light only its clouds
        // come along, in the colour of that light.
        vec3 fair = look(cloudy, 0.0, uv);
        float body = cloud(fair), over = grown(body, cloud(textureLod(cloudy, uv, 4.0).rgb), clouds);
        // A photo taken at dawn or dusk was taken for its sky, and keeps it.
        over *= 1.0 - mix(own_a, own_b, light_mix) * smoothstep(0.0, 0.35, daylight) * (1.0 - sunlit);
        // The glow along the horizon stays clear below them.
        over *= mix(1.0, smoothstep(0.55, 1.0, textureLod(maps, uv, 6.5).r), 0.8 * (1.0 - sunlit));
        vec3 lit = mix(fair * vec3(tint_r, tint_g, tint_b), fair, sunlit);
        clear = mix(clear, lit, mix(clouds * sunlit, over * mix(body, 1.0, sunlit * smoothstep(0.6, 1.0, clouds)), mask));
    }
    vec3 wet = mix(look(wet_night, 0.0, uv), look(wet_day, own_wet, uv), daylight) * (1.0 - dark);
    vec3 c = mix(clear, wet, gloom);

    if (snowy > 0.0 || settled > 0.0) {
        float keep = fine;
        fine = mix(1.0, fine, 0.12);
        vec3 white = mix(look(snow_night, 0.0, uv), look(snow_day, 0.0, uv), daylight) * (1.0 - dark);
        fine = keep;
        // What turns white first: high and distant land, then wherever the snowy picture has a cap of
        // snow. Grass tips and lit edges stay bare longest. Drifts get smaller with distance.
        float near = textureLod(maps, uv, 4.0).g;
        float thick = lum(textureLod(snow_day, uv, 2.0).rgb);
        float caps = lum(texture(snow_day, uv).rgb) - lum(textureLod(snow_day, uv, 3.0).rgb);
        float tips = lum(here) - lum(textureLod(photo, uv, 4.0).rgb);
        float away = 1.0 / max(near, 0.08);
        float drift = (grain(vec2((uv.x - 0.5) * aspect, 2.5 - 1.5 * uv.y) * away * 0.6) - 0.5) * smoothstep(0.05, 0.35, near);
        float order = clamp(0.16 + 0.34 * near + 0.45 * (0.7 - thick) - 1.5 * caps + 1.6 * tips + 0.24 * drift, 0.0, 1.0);
        c = mix(c, white, mix(smoothstep(0.0, 0.55, settled * 1.55 - order), snowy, mask));
    }
    cogl_color_out = vec4(mix(texture(before, uv).rgb, c, arrive), 1.0);
}
