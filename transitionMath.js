// Pure-JS choreography and timing math for lock-screen transitions.
// Kept free of gi:// imports so unit tests can exercise it directly under Node.

export const UNLOCK_STYLES = Object.freeze(['reveal', 'fade', 'slide']);

export const SPEED_MULTIPLIERS = Object.freeze({
    snappy: 0.72,
    smooth: 1.0,
    relaxed: 1.38,
});

export const BASE_DURATIONS = Object.freeze({
    promptOpen: 440,
    promptClose: 340,
    authSuccessBeat: 150,
    spinnerDelay: 160,
    spinnerFade: 180,
    unlockReveal: 420,
    unlockFade: 320,
    unlockSlide: 360,
    lockIn: 340,
    bannerReleaseDelay: 180,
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

export function easeOutQuart(t) {
    const c = 1 - clamp(t, 0, 1);
    return 1 - c * c * c * c;
}

/**
 * Gentle spring-like deceleration that settles cleanly to 1.0 with a restrained
 * ~1–2% micro-overshoot when overshoot ~ 0.45. Guaranteed 0 at t=0 and 1 at t=1.
 */
export function easeOutBackSubtle(t, overshoot = 0.45) {
    const x = clamp(t, 0, 1);
    if (x <= 0)
        return 0;
    if (x >= 1)
        return 1;
    const c1 = Math.max(0, Number.isFinite(overshoot) ? overshoot : 0);
    const c3 = c1 + 1;
    const u = x - 1;
    return 1 + c3 * u * u * u + c1 * u * u;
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
 * `progress` is 0 at the lock-screen clock and 1 at the password prompt
 * (driven by UnlockDialog's adjustment ease or swipe tracker).
 *
 * When `heroAvatar` is true, the resting lock-screen profile picture badge
 * hands off at p > 0.001 directly to AuthPrompt's circular avatar at the exact
 * measured scale (`avatarStartScale`) and vertical offset (`avatarDeltaY`),
 * then glides and blooms smoothly into center-stage while the clock clears
 * completely before the username and glass password entry unfold underneath.
 */
export function promptTransitionState(
    progress,
    scaleFactor = 1,
    {
        backdropFocus = true,
        heroAvatar = true,
        avatarStartScale = 0.45,
        avatarDeltaY = 0,
    } = {}
) {
    const p = clamp(progress, 0, 1);
    const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const startScale = clamp(Number.isFinite(avatarStartScale) ? avatarStartScale : 0.45, 0.25, 0.95);
    const deltaY = Number.isFinite(avatarDeltaY) ? avatarDeltaY : 0;

    // 1. Clock & date clear completely over the first 28% of progress so clock
    // digits and date text never collide with the rising profile picture or name.
    const clockExit = smoothstep(0.0, 0.28, p);
    const clockCurve = easeOutCubic(clockExit);
    const clockOpacity = Math.round(255 * (1 - clockExit));
    const clockScale = 1.0 - 0.08 * clockCurve;
    const clockTranslationY = -58 * clockCurve * sf;
    const hintOpacity = Math.round(255 * (1 - smoothstep(0.0, 0.18, p)));

    // 2. Profile picture hero morph (shared-element handoff when heroAvatar is
    // enabled; clean focal bloom when clock-only mode is active).
    let avatarOpacity;
    let avatarScale;
    let avatarTranslationY;
    let badgeOpacity;

    if (heroAvatar) {
        const handoff = p > 0.001;
        badgeOpacity = handoff ? 0 : 255;
        const avatarT = clamp(p / 0.68, 0, 1);
        const posCurve = easeOutQuart(avatarT);
        const scaleCurve = easeOutBackSubtle(avatarT, 0.42);
        avatarOpacity = handoff ? 255 : 0;
        avatarScale = startScale + (1.0 - startScale) * scaleCurve;
        avatarTranslationY = deltaY * (1.0 - posCurve);
    } else {
        badgeOpacity = 0;
        const avatarT = clamp((p - 0.18) / 0.50, 0, 1);
        avatarOpacity = Math.round(255 * smoothstep(0.16, 0.48, p));
        avatarScale = 0.78 + 0.22 * easeOutBackSubtle(avatarT, 0.40);
        avatarTranslationY = 28 * (1.0 - easeOutQuart(avatarT)) * sf;
    }

    // 3. Username settles beneath the arriving profile picture AFTER the clock
    // has fully cleared (p >= 0.34).
    const nameT = clamp((p - 0.34) / 0.42, 0, 1);
    const nameOpacity = Math.round(255 * smoothstep(0.34, 0.68, p));
    const nameScale = 0.95 + 0.05 * easeOutCubic(nameT);
    const nameTranslationY = 14 * (1.0 - easeOutQuart(nameT)) * sf;

    // 4. Frosted glass password entry pill unfolds smoothly from beneath the
    // profile header while keyboard focus stays active from frame 0.
    const inputT = clamp((p - 0.42) / 0.58, 0, 1);
    const inputEase = easeOutQuart(inputT);
    const inputOpacity = Math.round(255 * smoothstep(0.42, 0.84, p));
    const inputScaleX = 0.88 + 0.12 * inputEase;
    const inputScaleY = 0.92 + 0.08 * inputEase;
    const inputTranslationY = -10 * (1.0 - inputEase) * sf;

    // 5. Corner menu buttons (Switch User / Login Options).
    const menuEnter = smoothstep(0.52, 1.0, p);
    const menuOpacity = Math.round(255 * menuEnter);
    const menuScale = 0.92 + 0.08 * easeOutCubic(menuEnter);

    // Container-level prompt state stays neutral when heroAvatar drives
    // per-element transforms directly so the shared avatar never inherits
    // competing container scale/opacity.
    const promptVisible = p > 0;
    const promptOpacity = promptVisible
        ? (heroAvatar ? 255 : Math.round(255 * smoothstep(0.14, 0.46, p)))
        : 0;

    // 6. Subtle camera focus-pull on the blurred backdrop.
    const focusCurve = backdropFocus ? easeOutCubic(p) : 0;

    return {
        promptVisible,
        clockVisible: p < 1,
        clockOpacity,
        clockScale,
        clockTranslationY,
        hintOpacity,
        badgeOpacity,
        promptOpacity,
        promptScale: 1.0,
        promptTranslationY: 0,
        avatarOpacity,
        avatarScale,
        avatarTranslationY,
        nameOpacity,
        nameScale,
        nameTranslationY,
        userOpacity: avatarOpacity,
        userTranslationY: avatarTranslationY,
        inputOpacity,
        inputScaleX,
        inputScaleY,
        inputTranslationY,
        menuOpacity,
        menuScale,
        backdropBlurDelta: 12 * focusCurve,
        backdropDimDelta: 6 * focusCurve,
        backdropScale: 1.0 + 0.018 * focusCurve,
    };
}

/**
 * Damped horizontal spring keyframes for wrong-password feedback.
 * Returns an array of `{offsetPx, durationMs}` steps ending cleanly at 0.
 */
export function dampedShakeKeyframes(amplitudePx = 13, speedKey = 'smooth', animationsEnabled = true) {
    if (!animationsEnabled)
        return [{offsetPx: 0, durationMs: 0}];
    const amp = Number.isFinite(amplitudePx) ? Math.max(0, amplitudePx) : 13;
    const pattern = [
        [1.0, 52],
        [-0.78, 56],
        [0.52, 58],
        [-0.30, 60],
        [0.14, 62],
        [0.0, 72],
    ];
    return pattern.map(([factor, baseMs]) => ({
        offsetPx: Math.round(amp * factor * 10) / 10,
        durationMs: scaleDuration(baseMs, speedKey, true),
    }));
}
