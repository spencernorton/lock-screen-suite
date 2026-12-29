#define v_uv cogl_tex_coord_in[0].xy
// How much of the picture still shows through the air, at half size.
// Marches from the eye to the land, so banks pass behind near trees and in front of far hills.
uniform sampler2D maps, noise;
uniform float time, aspect, wind, horizon, fog, haze, metres, shift;

float puff(vec2 p) {
    return texture(noise, p).r * 0.55 + texture(noise, p * 2.13 + 0.37).g * 0.3 + texture(noise, p * 4.7 + 0.11).b * 0.15;
}

void main() {
    vec2 uv = v_uv;
    vec2 m = texture(maps, uv).rg;
    float far = min(mix((1.0 / max(m.g, 0.02) - 1.0) * metres, 900.0, step(0.5, m.r)), 900.0);
    vec2 ray = vec2((uv.x - 0.5) * aspect + shift, horizon - uv.y) / 1.25;
    float thick = 0.0, near = 2.0;
    const int STEPS = 20;
    for (int i = 0; fog > 0.0 && i < STEPS; i++) {
        float a = near * pow(900.0 / near, float(i) / float(STEPS));
        float b = near * pow(900.0 / near, float(i + 1) / float(STEPS));
        if (a > far)
            break;
        b = min(b, far);
        float z = 0.5 * (a + b);
        float height = 1.7 + ray.y * z;
        vec2 at = vec2(ray.x * z + wind * time, z + time * 0.35);
        // Broad banks with torn edges, thinner with height.
        float bank = puff(at * 0.0021 + height * 0.0012) * 0.65 + puff(at * 0.011 + 0.4 + height * 0.006) * 0.35;
        float low = exp(-max(height, 0.0) / (5.0 + 17.0 * bank));
        thick += (b - a) * fog * low * (0.10 + smoothstep(0.38, 0.68, bank)) * 0.050;
    }
    thick += haze * far * 0.0034 * (0.8 + 0.4 * puff(vec2(uv.x * aspect + shift - wind * time * 0.004, uv.y - time * 0.05) * 0.35));
    // Something of the picture always comes through.
    cogl_color_out = vec4(mix(0.14, 1.0, exp(-thick)));
}
