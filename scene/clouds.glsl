// In the cloudy picture, 0 in blue sky and 1 in cloud. Sunlit rock is warmer than any cloud: 0 again.
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
float warmth(vec3 c) { return (c.r - c.b) / (lum(c) + 0.02); }
float rock(vec3 c) { return smoothstep(0.03, 0.12, warmth(c)); }
float cloud(vec3 c) { return smoothstep(-0.48, -0.06, warmth(c)) * (1.0 - rock(c)); }
// Clouds grow from their thick middles outwards.
float grown(float body, float thick, float clouds) { return smoothstep(0.0, 0.5, clouds * 1.5 - 1.0 + 0.7 * thick + 0.3 * body); }
