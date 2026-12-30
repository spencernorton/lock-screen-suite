// One monitor's desktop on its way in, over its lock screen. GLSL 1.20 and ES 2:
// no early return, premultiplied alpha, and nothing left of the frame at the end.
uniform float aspect, texel_x, texel_y, plane_opacity, scale, offset_x, offset_y, rot_pitch, rot_yaw;
uniform float corner_radius, sheen_strength, sheen_pos, mask_mode, mask_a, mask_b, mask_glow, norm_left, norm_right, primary_cx;

void main() {
    vec2 screen_uv = cogl_tex_coord_in[0].xy;
    vec2 uv = screen_uv;
    float valid = 1.0;
    float depth_shade = 1.0;

    if (abs(rot_pitch) < 0.0005 && abs(rot_yaw) < 0.0005) {
        vec2 p = (screen_uv - vec2(0.5) - vec2(offset_x, offset_y)) / max(scale, 0.01);
        uv = p + vec2(0.5);
    } else {
        float f = 1.65;
        float cp = cos(rot_pitch);
        float sp = sin(rot_pitch);
        float cy = cos(rot_yaw);
        float sy = sin(rot_yaw);

        vec3 u_vec = vec3(cy, 0.0, -sy);
        vec3 v_vec = vec3(sy * sp, cp, cy * sp);
        vec3 n_vec = vec3(sy * cp, -sp, cy * cp);

        vec3 center = vec3(offset_x * aspect, offset_y, -f);
        vec3 ray = vec3((screen_uv.x - 0.5) * aspect, screen_uv.y - 0.5, -f);

        float denom = dot(ray, n_vec);
        if (abs(denom) < 0.0001) {
            valid = 0.0;
        } else {
            float lambda = dot(center, n_vec) / denom;
            if (lambda <= 0.05) {
                valid = 0.0;
            } else {
                vec3 hit = ray * lambda - center;
                float local_x = dot(hit, u_vec) / max(scale * aspect, 0.001);
                float local_y = dot(hit, v_vec) / max(scale, 0.001);
                uv = vec2(local_x + 0.5, local_y + 0.5);
                depth_shade = clamp(1.0 - 0.08 * (1.0 - abs(n_vec.z)), 0.88, 1.0);
            }
        }
    }

    vec4 out_col = vec4(0.0);
    if (valid > 0.5) {
        float card_alpha = 1.0;
        float sdf = -1.0;
        float aa = max(texel_y * 1.5 / max(scale, 0.25), 0.0004);
        if (corner_radius > 0.0001 || abs(rot_pitch) > 0.0005 || abs(rot_yaw) > 0.0005 ||
            scale < 0.9995 || abs(offset_x) > 0.0005 || abs(offset_y) > 0.0005) {
            vec2 centered = (uv - vec2(0.5)) * vec2(aspect, 1.0);
            vec2 half_ext = vec2(0.5 * aspect, 0.5);
            float cr = clamp(corner_radius, 0.0, 0.25);
            vec2 q = abs(centered) - (half_ext - vec2(cr));
            sdf = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - cr;
            card_alpha = 1.0 - smoothstep(-aa, aa, sdf);
        }

        float mask_alpha = 1.0;
        float edge_band = 0.0;
        if (mask_mode > 0.5 && mask_mode < 1.5) {
            float global_x = mix(norm_left, norm_right, screen_uv.x);
            float dist = abs(global_x - primary_cx);
            float feather = max(mask_b, 0.001);
            mask_alpha = 1.0 - smoothstep(mask_a - feather, mask_a + feather, dist);
            float band = 1.0 - abs(2.0 * mask_alpha - 1.0);
            edge_band = band * band * mask_glow;
        } else if (mask_mode >= 1.5 && mask_mode < 2.5) {
            vec2 rp = (screen_uv - vec2(0.5)) * vec2(1.0, 1.0 / max(aspect, 0.25));
            float dist = length(rp);
            float feather = max(mask_b, 0.001);
            mask_alpha = 1.0 - smoothstep(mask_a - feather, mask_a + feather, dist);
            float band = 1.0 - abs(2.0 * mask_alpha - 1.0);
            edge_band = band * band * mask_glow;
        } else if (mask_mode >= 2.5) {
            float feather = max(mask_b, 0.001);
            mask_alpha = smoothstep(mask_a - feather, mask_a + feather, screen_uv.y);
            float shadow_dist = clamp((screen_uv.y - mask_a) / 0.055, 0.0, 1.0);
            depth_shade *= mix(1.0 - 0.22 * mask_glow, 1.0, shadow_dist);
        }

        float coverage = card_alpha * mask_alpha * plane_opacity * cogl_color_in.a;
        if (coverage > 0.001) {
            vec4 tex = texture2D(cogl_sampler0, clamp(uv, vec2(0.0), vec2(1.0)));
            float ta = clamp(tex.a, 0.0, 1.0);
            vec3 rgb = tex.rgb * depth_shade;

            if (sheen_strength > 0.001) {
                float diag = uv.x * 0.65 + uv.y * 0.35;
                float sweep = exp(-pow((diag - sheen_pos) * 4.5, 2.0));
                float rim = smoothstep(-aa * 3.5, -aa * 0.4, sdf) * card_alpha;
                rgb += vec3(0.86, 0.93, 1.0) * ((sweep * 0.16 + rim * 0.32) * sheen_strength * ta);
            }
            if (edge_band > 0.001) {
                rgb += vec3(0.84, 0.92, 1.0) * (edge_band * 0.36 * ta);
            }

            float n1 = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
            float n2 = fract(52.9829189 * fract(dot(gl_FragCoord.xy + vec2(17.0, 31.0), vec2(0.06711056, 0.00583715))));
            float tpdf = (n1 + n2 - 1.0) / 255.0;
            rgb = clamp(rgb + vec3(tpdf * ta), 0.0, ta);
            out_col = vec4(rgb * coverage, ta * coverage);
        }
    }
    cogl_color_out = out_col;
}
