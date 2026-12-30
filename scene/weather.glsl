#define v_uv cogl_tex_coord_in[0].xy
// Everything that moves, drawn over the sharp wallpaper.
uniform sampler2D base, soft, maps, air_tex, sky_tex, noise;
uniform float time, falling, aspect, px, shift, vis, prompt, zoom, brightness;
uniform float air_r, air_g, air_b, metres, wind, drift;
uniform float stars, rain, snow, flash, bolt_x, bolt_seed, bolt, shade, veil;
uniform float clock_on, clock_y;
uniform float step_x, step_y;

const float LENS = 1.25;    // focal length in screen heights, a normal wide lens

// Hash without Sine, copyright (c) 2014 David Hoskins, MIT licence (see NOTICE).
float h1(float n) { n = fract(n * 0.1031); n *= n + 33.33; return fract(n * (n + n)); }
vec4 h4(vec2 p) {
    vec4 q = fract(p.xyxy * vec4(0.1031, 0.1030, 0.0973, 0.1099));
    q += dot(q, q.wzxy + 33.33);
    return fract((q.xxyz + q.yzzw) * q.zywx);
}
#include "clouds.glsl"
// ---- sky ----

float star_layer(vec2 p, float cells, float seed, out vec3 tint) {
    vec2 q = p * cells, id = floor(q);
    vec4 r = h4(id + seed), s = h4(id * 1.7 + seed + 9.1);
    vec2 d = (fract(q) - 0.2 - 0.6 * r.xy) / cells / px;      // in pixels
    float size = pow(r.z, 7.0);
    float wide = 0.62 + 0.75 * size;
    float shine = exp(-dot(d, d) / (2.0 * wide * wide));
    // Air makes them shimmer a little, each in its own time.
    float twinkle = 1.0 + 0.22 * sin(time * (1.1 + 2.3 * s.x) + s.y * 40.0) * sin(time * 0.7 + s.z * 40.0);
    tint = mix(vec3(1.0, 0.86, 0.72), vec3(0.78, 0.87, 1.0), smoothstep(0.05, 0.6, s.w));
    return shine * (0.16 + 1.5 * size) * twinkle * step(r.w, 0.8);
}
vec3 night_sky(vec2 p) {
    vec3 t, c = vec3(0.0);
    vec2 g = vec2(p.x * 0.86 + p.y * 0.51, -p.x * 0.51 + p.y * 0.86);
    // The Milky Way: a leaning band with dust through its middle.
    float across = g.y + 0.10 * (texture(noise, g * 0.13).r - 0.5) + 0.28;
    float cloudy = texture(noise, g * 0.21 + 0.2).g * 0.6 + texture(noise, g * 0.63).b * 0.3 + texture(noise, g * 1.9).r * 0.1;
    float band = exp(-across * across * 26.0);
    float dust = smoothstep(0.42, 0.72, texture(noise, g * vec2(0.17, 0.5) + 0.7).r * 0.7 + cloudy * 0.3) * exp(-across * across * 150.0);
    c += mix(vec3(0.40, 0.46, 0.62), vec3(0.66, 0.56, 0.52), exp(-across * across * 90.0)) * band * cloudy * cloudy * (1.0 - 0.8 * dust) * 0.34;
    c += star_layer(p, 11.0, 3.0, t) * t * 1.15;
    c += star_layer(p, 26.0, 17.0, t) * t * 0.62;
    c += star_layer(p, 58.0, 31.0, t) * t * (0.20 + 0.5 * band);
    c += star_layer(p, 105.0, 47.0, t) * t * (0.05 + 0.42 * band * (1.0 - dust));
    return c;
}

// The clouds in the picture, carried by the wind. Two copies travel half a turn apart. As a copy's
// turn ends its clouds thin out from the edges, as the other's swell from the middle, and wherever
// either has a cloud that cloud is drawn whole: nothing shows double and nothing jumps.
float share(float turn, vec3 k, vec2 to) {
    float weight = 1.0 - abs(2.0 * turn - 1.0);
    float torn = texture(noise, to * vec2(aspect, 1.0) * 3.1).b * 0.6 + texture(noise, to * vec2(aspect, 1.0) * 9.7).r * 0.4;
    float up = k.r * smoothstep(1.0 - 1.6 * weight, 1.6 - 1.6 * weight, 0.50 * k.g + 0.15 * k.r + 0.35 * torn);
    // Nothing is known of the sky behind the land or beyond the frame.
    return (up * up + 0.03 * weight * (1.02 - k.r)) * k.b * k.b * k.b * smoothstep(0.02, 0.0, max(-to.x, to.x - 1.0));
}
vec3 moving_sky(vec2 uv, vec3 still, inout float cover) {
    vec3 at = texture(sky_tex, uv).rgb;
    float turn = time / 64.0 + 0.5 * textureLod(noise, uv * 0.19 + 0.3, 3.0).r;
    float a = fract(turn), b = fract(turn + 0.5);
    vec2 way = vec2(drift, 0.010 * abs(drift)) * (0.35 + 0.65 * smoothstep(0.62, 0.05, uv.y));
    vec2 to_a = uv - way * (a - 0.5), to_b = uv - way * (b - 0.5);
    vec3 in_a = texture(sky_tex, to_a).rgb, in_b = texture(sky_tex, to_b).rgb;
    float s_a = share(a, in_a, to_a), s_b = share(b, in_b, to_b), sum = s_a + s_b + 1e-5;
    vec3 c = (texture(base, to_a).rgb * s_a + texture(base, to_b).rgb * s_b + still * 1e-5) / sum;
    // Where neither copy knows much, the picture stays as it is.
    float sure = at.b * smoothstep(0.0, 0.012, sum);
    cover = mix(cover, (in_a.r * s_a + in_b.r * s_b + at.r * 1e-5) / sum, sure);
    return mix(still, c, sure);
}

// ---- lightning ----

float bolt_line(vec2 p, float seed, float x0, float lean) {
    float y = p.y + 0.5;
    float x = x0 + lean * y + (texture(noise, vec2(seed, y * 0.10)).r - 0.5) * 0.26 + (texture(noise, vec2(seed + 0.3, y * 0.42)).g - 0.5) * 0.055
        + (texture(noise, vec2(seed + 0.6, y * 1.9)).b - 0.5) * 0.016 + (texture(noise, vec2(seed + 0.8, y * 6.0)).r - 0.5) * 0.004;
    return abs(p.x - x);
}

// ---- rain ----

// One depth of rain, z metres away. A drop is only seen as the light it bends: thin, long and faint.
float rain_layer(vec2 p, float z, float seed, float share) {
    float fall = 6.5 * LENS / z;
    p.x += seed * 0.37 - p.y * wind / 9.0;      // p.y grows downwards: a falling drop moves with the wind
    float wide = 0.055 / pow(z, 0.72), tall = min(0.62 / pow(z, 0.62), 0.9);
    float col = floor(p.x / wide), r = h1(col * 7.13 + seed);
    float y = p.y / tall - falling * fall / tall * (0.85 + 0.3 * r) - r * 19.0;
    vec4 k = h4(vec2(col, floor(y)) + seed);
    if (k.y > share)
        return 0.0;
    float x = (fract(p.x / wide) - 0.25 - 0.5 * k.x) * wide;
    float drop = 0.0011 * LENS / z, blur_ = 0.0016 * LENS * abs(1.0 / z - 1.0 / 14.0);
    float size = max(drop + blur_, 0.45 * px);
    if (abs(x) > 2.6 * size)
        return 0.0;
    float along = fract(y), len = 0.16 + 0.30 * k.z;
    float streak = smoothstep(0.0, len * 0.55, along) * smoothstep(len, len * 0.55, along);
    // The last drops of a thinning gust fade rather than vanish.
    return exp(-x * x / (size * size)) * streak * (0.25 + 0.75 * k.w * k.w) * min(1.35 * drop / size, 1.0) * (1.0 - smoothstep(share * 0.75, share, k.y));
}

// Rain comes in curtains, hanging at the slant it falls and blown along by the wind: 0 between them, 1 inside.
float curtain(vec2 p, float scale, float speed) {
    float x = (p.x - p.y * wind / 9.0) * scale - falling * (wind < 0.0 ? -1.0 : 1.0) * (0.35 + 0.10 * abs(wind)) * speed;
    float y = p.y * scale * 0.16 - falling * speed * 0.5;
    return smoothstep(0.34, 0.66, textureLod(noise, vec2(x, y), 1.0).r * 0.65 + textureLod(noise, vec2(x * 2.3 + 0.4, y * 1.7), 1.0).g * 0.35);
}

// ---- snow ----

// One depth of snow, z metres away. Size, blur, speed and streak all follow from the distance,
// as they would through a lens focused on the landscape.
float snow_layer(vec2 p, vec3 gust, float z, float seed, float share) {
    float scale = LENS / z;
    // The same gusts gather the flakes into flurries and leave thinner air between.
    share *= clamp(1.0 + 2.6 * gust.z, 0.45, 1.5);
    float lean = 0.24 * sin(seed * 5.1);
    mat2 tilt = mat2(cos(lean), sin(lean), -sin(lean), cos(lean));
    p = tilt * p;
    vec2 pull = tilt * vec2(wind * 0.30, 0.62) * scale;
    float focus = 0.0040 * LENS * abs(1.0 / z - 1.0 / 14.0);
    float cell = 0.066 * scale + 13.0 * focus + 0.007;
    vec2 q = p - pull * vec2(falling, 0.0);
    // Slow gusts bend the whole curtain, and each flake flutters on its own.
    q = (q + gust.xy * 0.075) / cell;
    float col = floor(q.x), r = h1(col * 3.7 + seed * 11.0);
    float speed = 0.66 + 0.68 * r;
    q.y -= pull.y * falling * speed / cell + r * 31.0;
    vec2 id = vec2(col, floor(q.y));
    vec4 k = h4(id + seed);
    if (k.x > share)
        return 0.0;
    // Most of the cell is empty air: stop before the detail where no flake can reach.
    vec2 away = fract(q) - 0.37 - 0.26 * k.yz;
    if (dot(away, away) > 0.10)
        return 0.0;
    vec4 n = h4(id * 1.31 + seed + 4.0);
    float beat = falling * (0.8 + 1.5 * n.x) + n.y * 6.28;
    vec2 sway = vec2(sin(beat) + 0.4 * sin(beat * 2.3 + 1.0), 0.6 * sin(beat * 1.7));
    vec2 d = (away - 0.07 * sway) * cell;
    // Streaked a little by its own movement while the shutter is open.
    vec2 v = vec2(pull.x + 0.09 * cell * cos(beat) * (0.8 + 1.5 * n.x), pull.y * speed);
    float streak = length(v) / 420.0;
    vec2 dir = normalize(v);
    d -= dir * clamp(dot(d, dir), -streak, streak);
    // Flakes are loose clumps: a few lobes of different sizes, turning as they fall. Most are small.
    float size = (0.0011 + 0.0036 * n.z * n.z * n.z) * scale;
    float turn = beat * 0.35 + n.w * 6.28;
    vec2 e = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * d;
    e.x *= 1.0 + 0.28 * k.w;
    float edge = max(focus, 0.6 * px), wide = size + edge;
    if (dot(e, e) > 7.0 * wide * wide)
        return 0.0;
    vec2 a = e - size * vec2(0.75, 0.45), b = e + size * vec2(0.35, -0.80), f = e + size * vec2(0.55, 0.70);
    float body = 0.80 * exp(-dot(e, e) / (0.55 * wide * wide)) + 0.55 * exp(-dot(a, a) / (0.22 * wide * wide))
        + 0.45 * exp(-dot(b, b) / (0.18 * wide * wide)) + 0.40 * exp(-dot(f, f) / (0.15 * wide * wide));
    // Up close they are not solid: light comes through between the crystals.
    float close = smoothstep(2.0, 7.0, size / px) * smoothstep(1.6, 0.4, edge / size);
    if (close > 0.0)
        body *= mix(1.0, 0.45 + 0.85 * textureLod(noise, e / size * 0.055 + k.xy, 0.0).b, close);
    // The same light spread over a larger, blurred spot is fainter.
    float spread = size / wide;
    return min(body, 1.0) * min(spread * spread * 3.0, 1.0) * (0.5 + 0.5 * n.w) * (1.0 - smoothstep(share * 0.85, share, k.x));
}

void main() {
    vec2 uv = (v_uv - 0.5) / zoom + 0.5;
    vec2 p = vec2((uv.x - 0.5) * aspect + shift, uv.y - 0.5);
    vec4 here = texture(base, uv);
    vec2 m = texture(maps, uv).rg;
    float mask = m.r;
    float z = mix((1.0 / max(m.g, 0.02) - 1.0) * metres, 2000.0, smoothstep(0.3, 0.7, mask));
    vec3 air = vec3(air_r, air_g, air_b);

    vec3 c = here.rgb;
    if (mask > 0.0) {
        float cover = texture(sky_tex, uv).r;
        vec3 sky = drift != 0.0 ? moving_sky(uv, c, cover) : c;
        // Stars only come through where the sky itself is dark enough.
        if (stars > 0.0)
            sky += night_sky(p) * stars * vis * (1.0 - veil * cover) * smoothstep(0.34, 0.06, lum(sky));
        c = mix(c, sky, mask);
    }
    if (shade > 0.0) {
        // The shadows of the clouds cross the land, smaller and slower with distance.
        float near = mix(textureLod(maps, uv, 3.0).g, 0.1, mask), away = 1.0 - near;
        float scale = 0.30 + 0.75 * away * away;
        vec2 at = vec2(p.x + 0.6 * p.y, 1.3 - 1.4 * p.y) * scale * 0.30 - vec2(time * 0.0042 * sign(drift), 0.0);
        float cover = textureLod(noise, at, 2.0).r * 0.7 + textureLod(noise, at * 2.3 + 0.4, 2.0).g * 0.3;
        // Sunlight goes and skylight stays, so bright ground loses the most.
        float dim = smoothstep(0.38, 0.66, cover), land = max(1.0 - mask, rock(c));
        // Snow and water, and whatever mist has given the colour of the air. Shadows there would show as edges.
        float pale = max(smoothstep(0.50, 0.75, lum(c)) * smoothstep(0.14, 0.0, warmth(c)), smoothstep(0.34, 0.16, length(c - air)));
        // Air lies in front of the farthest land, and its shadows fade into it.
        c *= mix(vec3(1.0), mix(vec3(1.05), vec3(0.62, 0.67, 0.74) + 0.22 * (1.0 - lum(c)), dim), shade * land * smoothstep(0.02, 0.22, near) * (1.0 - pale));
    }

    c = mix(air, c, mix(1.0, texture(air_tex, uv).r, vis));

    if (flash > 0.0) {
        // The cloud around the strike lights up. The land is lit by its own daylight picture.
        float dx = p.x - bolt_x;
        vec3 light = vec3(0.62, 0.68, 0.90) * flash * exp(-dx * dx * 3.5) * smoothstep(0.85, -0.1, uv.y) * (0.25 + 0.75 * texture(noise, uv * 0.35 + bolt_seed).r) * 0.55;
        if (bolt > 0.0) {
            float a = bolt_line(p, bolt_seed, bolt_x, 0.04), b = bolt_line(p, bolt_seed + 0.21, bolt_x + 0.01, 0.42);
            float fork = smoothstep(0.16, 0.22, uv.y) * smoothstep(0.52, 0.22, uv.y);
            light += bolt * (exp(-a * a / (1.7 * px * px)) + 0.55 * fork * exp(-b * b / (0.9 * px * px))
                + vec3(0.45, 0.52, 0.95) * (exp(-a * 42.0) * 0.38 + fork * exp(-b * 60.0) * 0.14));
        }
        c += light * mask * vis;
    }

    if (rain > 0.0) {
        // Far off, single drops are lost and a curtain is a paler, softer strip of the land behind it.
        float hung = curtain(p, 0.55, 0.012);
        c = mix(c, air * (1.03 + 0.5 * flash), 0.50 * min(rain, 1.2) * vis * hung * smoothstep(50.0, 420.0, z) * (1.0 - 0.5 * mask));
        // Close by, a gust thins and thickens the drops themselves.
        float gust = 0.55 + 1.15 * curtain(p + 3.7, 0.21, 0.034), share = min(rain * 0.60 * gust, 0.92);
        float wet = 0.0;
        for (int i = 0; i < 7; i++) {
            float far = 1.3 * pow(1.62, float(i));
            wet += (rain_layer(p, far, 3.0 + 7.7 * float(i), share) + rain_layer(p, far * 1.27, 51.0 + 4.3 * float(i), share)) * smoothstep(far * 0.9, far * 1.3, z);
        }
        wet *= 0.36 * (0.72 + 0.34 * gust);
        // Rain carries the light of the sky, so it shows against dark land and fades against bright cloud.
        // Lightning catches every drop in the air.
        c += (air * 1.12 + 0.21 - c * 0.62 + vec3(0.42, 0.46, 0.60) * flash) * wet * vis;
    }
    if (snow > 0.0) {
        float clear_ = 1.0;
        vec3 gust = textureLod(noise, p * 0.21 + vec2(falling * 0.011, -falling * 0.013), 1.0).rgb - 0.5;
        vec3 lull = textureLod(noise, p * 0.17 + vec2(0.4 - falling * 0.012, falling * 0.009), 1.0).gbr - 0.5;
        for (int i = 0; i < 10; i++) {
            float far = 0.8 * pow(1.5, float(i));
            float behind = smoothstep(far * 0.92, far * 1.08, z);
            if (behind <= 0.0)
                continue;
            float share = min((i < 2 ? 0.22 : i < 5 ? 0.55 : 0.75) * snow, 0.92);
            float f = snow_layer(p, i % 2 == 0 ? gust : lull, far, 2.0 + 5.3 * float(i), share);
            if (i > 3)
                f = max(f, snow_layer(p + 0.41, i % 2 == 0 ? lull : gust, far * 1.21, 40.0 + 3.9 * float(i), share));
            clear_ *= 1.0 - f * behind * 0.92;
        }
        // Lit by the sky: white against the trees, almost lost against cloud.
        vec3 flake = min(air * 1.20 + 0.10 + 0.12 * (1.0 - lum(air)), 1.0);
        c = mix(flake, c, mix(1.0, clear_, vis));
    }

    // Hold back the brightest skies around the clock, so wide and soft that it reads as light falling off.
    if (clock_on > 0.0) {
        vec2 d = vec2(p.x - shift, p.y - clock_y) / vec2(1.10, 0.80);
        c *= 1.0 - 0.23 * exp(-dot(d, d) * 1.4) * smoothstep(0.30, 0.70, lum(air)) * (1.0 - prompt);
    }
    if (prompt > 0.0) {
        vec2 o = vec2(step_x, step_y);
        vec3 far = texture(soft, uv).rgb * 0.5 + 0.125 * (texture(soft, uv + o).rgb + texture(soft, uv - o).rgb
            + texture(soft, uv + vec2(o.x, -o.y)).rgb + texture(soft, uv + vec2(-o.x, o.y)).rgb);
        c = mix(c, far, prompt);
    }
    c *= brightness;
    c += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
    cogl_color_out = vec4(clamp(c, 0.0, 1.0), 1.0) * cogl_color_in.a;
}
