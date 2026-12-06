// Pure-JS choreography and timing math for lock-screen transitions.
// Kept free of gi:// imports so unit tests can exercise it directly under Node.

export const UNLOCK_STYLES = Object.freeze(['reveal', 'fade', 'slide']);

export const SPEED_MULTIPLIERS = Object.freeze({
    snappy: 0.72,
    smooth: 1.0,
    relaxed: 1.38,
});

export const BASE_DURATIONS = Object.freeze({
    promptOpen: 360,
    promptClose: 290,
    authSuccessBeat: 130,
    spinnerDelay: 160,
    spinnerFade: 180,
    unlockReveal: 410,
    unlockFade: 320,
    unlockSlide: 360,
    lockIn: 340,
});

export function clamp(value, min = 0, max = 1) {
    if (!Number.isFinite(value))
        return min;
    return Math.min(max, Math.max(min, value));
}

export function smoothstep(edge0, edge1, x) {
    if (edge1 <= edge0)
        return x >= edge1 ? 1 : 0;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

export function easeOutCubic(t) {
    const c = 1 - clamp(t, 0, 1);
    return 1 - c * c * c;
}

export function resolveStyle(style) {
    return UNLOCK_STYLES.includes(style) ? style : 'reveal';
}

export function speedMultiplier(speedKey) {
    return SPEED_MULTIPLIERS[speedKey] ?? SPEED_MULTIPLIERS.smooth;
}

export function scaleDuration(baseMs, speedKey = 'smooth', animationsEnabled = true) {
    if (!animationsEnabled)
        return 0;
    const base = Number.isFinite(baseMs) ? Math.max(0, baseMs) : 0;
    if (base === 0)
        return 0;
    return Math.max(16, Math.round(base * speedMultiplier(speedKey)));
}

/**
 * Compute per-element transforms for the Clock <-> Password Prompt transition.
 * `progress` is 0 at the clock screen and 1 at the password prompt (driven by
 * UnlockDialog's adjustment ease or swipe tracker).
 */
export function promptTransitionState(progress, scaleFactor = 1, {backdropFocus = true} = {}) {
    const p = clamp(progress, 0, 1);
    const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;

    // Clock exits smoothly over the first 68% of progress with a restrained
    // lift and gentle depth recession (no harsh 0.3x collapse).
    const clockExit = smoothstep(0.0, 0.68, p);
    const clockOpacity = Math.round(255 * (1 - clockExit));
    const clockScale = 1.0 - 0.06 * clockExit;
    const clockTranslationY = -36 * clockExit * sf;

    // Prompt rises calmly from +26px and 0.96x scale, overlapping slightly with
    // the tail of the clock dissolve so there is never an empty flash.
    const promptEnter = easeOutCubic(smoothstep(0.10, 1.0, p));
    const promptOpacity = Math.round(255 * smoothstep(0.08, 0.72, p));
    const promptScale = 0.96 + 0.04 * promptEnter;
    const promptTranslationY = 26 * (1 - promptEnter) * sf;

    // Subtle internal stagger inside AuthPrompt (avatar/name leads input pill).
    const userEnter = easeOutCubic(smoothstep(0.08, 0.84, p));
    const inputEnter = easeOutCubic(smoothstep(0.18, 1.0, p));
    const menuEnter = smoothstep(0.28, 1.0, p);

    // Subtle camera focus-pull on the backdrop when entering a password.
    const focusCurve = backdropFocus ? smoothstep(0.0, 1.0, p) : 0;

    return {
        promptVisible: p > 0.001,
        clockVisible: p < 0.999,
        clockOpacity,
        clockScale,
        clockTranslationY,
        promptOpacity,
        promptScale,
        promptTranslationY,
        userOpacity: Math.round(255 * userEnter),
        userTranslationY: 12 * (1 - userEnter) * sf,
        inputOpacity: Math.round(255 * inputEnter),
        inputTranslationY: 18 * (1 - inputEnter) * sf,
        menuOpacity: Math.round(255 * menuEnter),
        menuScale: 0.95 + 0.05 * menuEnter,
        backdropBlurDelta: 9.0 * focusCurve,
        backdropDimDelta: 6.0 * focusCurve,
        backdropScale: 1.0 + 0.026 * focusCurve,
    };
}

/**
 * Damped-spring horizontal shake sequence for an incorrect password.
 * Returns [{offsetPx, durationMs}, ...] ending at offsetPx === 0.
 */
export function dampedShakeKeyframes(amplitude = 13, speedKey = 'smooth', animationsEnabled = true) {
    if (!animationsEnabled)
        return [{offsetPx: 0, durationMs: 0}];

    const amp = Number.isFinite(amplitude) ? Math.max(0, amplitude) : 13;
    const mul = speedMultiplier(speedKey);
    const steps = [
        {ratio: 1.0, ms: 52},
        {ratio: -0.78, ms: 62},
        {ratio: 0.52, ms: 60},
        {ratio: -0.30, ms: 58},
        {ratio: 0.14, ms: 52},
        {ratio: 0.0, ms: 48},
    ];
    return steps.map(step => ({
        offsetPx: Math.round(amp * step.ratio * 10) / 10,
        durationMs: Math.max(16, Math.round(step.ms * mul)),
    }));
}
