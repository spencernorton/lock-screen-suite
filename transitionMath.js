// Pure-JS choreography and timing math for lock-screen and sign-in transitions.
// Kept free of gi:// imports so unit tests can exercise it directly under Node.

export const UNLOCK_STYLES = Object.freeze([
    'dive',
    'glide',
    'unfold',
    'horizon',
    'bloom',
    'cascade',
    'reveal',
    'fade',
    'slide',
]);

export const SPEED_MULTIPLIERS = Object.freeze({
    snappy: 0.72,
    smooth: 1.0,
    relaxed: 1.38,
});

export const BASE_DURATIONS = Object.freeze({
    promptOpen: 300,
    promptClose: 240,
    analogOpen: 470,
    analogClose: 340,
    authSuccessBeat: 100,
    spinnerDelay: 160,
    spinnerFade: 180,
    unlockDive: 880,
    unlockGlide: 640,
    unlockUnfold: 700,
    unlockHorizon: 660,
    unlockBloom: 620,
    unlockCascade: 560,
    unlockReveal: 460,
    unlockFade: 340,
    unlockSlide: 460,
    lockIn: 320,
    bannerReleaseDelay: 180,
});

const STYLE_DURATION_KEYS = Object.freeze({
    dive: 'unlockDive',
    glide: 'unlockGlide',
    unfold: 'unlockUnfold',
    horizon: 'unlockHorizon',
    bloom: 'unlockBloom',
    cascade: 'unlockCascade',
    reveal: 'unlockReveal',
    fade: 'unlockFade',
    slide: 'unlockSlide',
});

export const MASK_MODES = Object.freeze({
    NONE: 0,
    HORIZON: 1,
    IRIS: 2,
    CURTAIN: 3,
});

const DEFAULT_MONITOR_META = Object.freeze({
    index: 0,
    isPrimary: true,
    side: 0,
    distanceOrder: 0,
    normLeft: 0,
    normRight: 1,
    primaryCenterNorm: 0.5,
    monitorCount: 1,
    aspect: 16 / 9,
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

// Quintic easing gives zero velocity and zero acceleration at both endpoints,
// keeping high-refresh (120 Hz+) motion completely free of start/stop kinks.
export function quintic(start, end, t) {
    if (end <= start)
        return t >= end ? 1 : 0;
    const x = clamp((t - start) / (end - start), 0, 1);
    return x * x * x * (10 + x * (-15 + 6 * x));
}

export function resolveStyle(style) {
    return UNLOCK_STYLES.includes(style) ? style : 'reveal';
}

export function styleDuration(style) {
    const resolved = resolveStyle(style);
    const key = STYLE_DURATION_KEYS[resolved] ?? 'unlockReveal';
    return BASE_DURATIONS[key];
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
 * Derive spatial layout metadata for every connected monitor so animations can
 * cascade symmetrically outward from the primary display and sweep continuous
 * optical effects seamlessly across physical monitor bezels.
 */
export function monitorLayoutMetrics(monitors, primaryIndex = 0) {
    if (!Array.isArray(monitors) || monitors.length === 0)
        return [DEFAULT_MONITOR_META];

    const pIdx = primaryIndex >= 0 && primaryIndex < monitors.length ? primaryIndex : 0;
    const primary = monitors[pIdx];
    const primaryCx = primary.x + primary.width * 0.5;
    const primaryCy = primary.y + primary.height * 0.5;

    let minX = Infinity;
    let maxX = -Infinity;
    let maxDist = 0;
    const dists = monitors.map(mon => {
        minX = Math.min(minX, mon.x);
        maxX = Math.max(maxX, mon.x + mon.width);
        const cx = mon.x + mon.width * 0.5;
        const cy = mon.y + mon.height * 0.5;
        const d = Math.hypot(cx - primaryCx, cy - primaryCy);
        if (d > maxDist)
            maxDist = d;
        return d;
    });

    const spanW = Math.max(1, maxX - minX);
    const primaryCenterNorm = clamp((primaryCx - minX) / spanW, 0, 1);

    return monitors.map((mon, idx) => {
        const cx = mon.x + mon.width * 0.5;
        const dx = cx - primaryCx;
        const threshold = Math.max(1, primary.width * 0.25);
        let side = 0;
        if (dx < -threshold)
            side = -1;
        else if (dx > threshold)
            side = 1;
        return {
            index: idx,
            isPrimary: idx === pIdx,
            side,
            distanceOrder: maxDist > 0 ? clamp(dists[idx] / maxDist, 0, 1) : 0,
            normLeft: clamp((mon.x - minX) / spanW, 0, 1),
            normRight: clamp((mon.x + mon.width - minX) / spanW, 0, 1),
            primaryCenterNorm,
            monitorCount: monitors.length,
            aspect: mon.width / Math.max(1, mon.height),
        };
    });
}

function localProgress(t, distanceOrder, maxDelay, monitorCount) {
    if (monitorCount <= 1 || maxDelay <= 0)
        return t;
    const delay = maxDelay * clamp(distanceOrder, 0, 1);
    const span = Math.max(0.1, 1 - maxDelay);
    return clamp((t - delay) / span, 0, 1);
}

/**
 * Compute GPU shader & backdrop parameters for a single monitor at global
 * progress `t` in [0, 1]. Guaranteed properties across all 9 styles:
 *   - At t = 0: every monitor is fully covered by its blurred backdrop with
 *     zero exposed desktop pixels.
 *   - At t = 1: every monitor settles to exact identity (scale=1, offset=0,
 *     pitch=0, yaw=0, cornerRadius=0, planeOpacity=1, mask fully open,
 *     sheen=0, edgeGlow=0) so teardown produces zero pop.
 */
export function monitorTransitionState(progress, style, monMeta = DEFAULT_MONITOR_META) {
    const resolved = resolveStyle(style);
    const t = clamp(progress, 0, 1);
    const meta = monMeta ?? DEFAULT_MONITOR_META;
    const isPrimary = meta.isPrimary !== false;
    const side = Number.isFinite(meta.side) ? Math.sign(meta.side) : 0;
    const dist = clamp(meta.distanceOrder ?? 0, 0, 1);
    const count = Math.max(1, meta.monitorCount ?? 1);
    const normLeft = clamp(meta.normLeft ?? 0, 0, 1);
    const normRight = clamp(meta.normRight ?? 1, 0, 1);
    const primaryCx = clamp(meta.primaryCenterNorm ?? 0.5, 0, 1);

    // The password prompt leaving the primary display.
    const deepPrompt = resolved === 'dive' || resolved === 'unfold';
    const leave = quintic(0.03, 0.34, t);
    const lift = Math.sin(Math.PI * quintic(0.02, 0.44, t)) * (deepPrompt ? 0.042 : 0.024);
    const promptScale = resolved === 'fade' ? 1.0 : 1 + leave * (deepPrompt ? 0.85 : 0.34);
    const promptOffset = resolved === 'slide'
        ? -quintic(0.0, 0.42, t) * 0.55
        : (resolved === 'fade' ? 0 : lift * 0.38 - leave * (deepPrompt ? 0.82 : 0.48));
    const promptOpacity = Math.round(255 * (1 - quintic(0.04, 0.26, t)));

    const base = {
        style: resolved,
        localT: t,
        scale: 1.0,
        offsetX: 0.0,
        offsetY: 0.0,
        pitchDeg: 0.0,
        yawDeg: 0.0,
        cornerRadius: 0.0,
        planeOpacity: 1.0,
        sheenStrength: 0.0,
        sheenPos: 0.5,
        maskMode: MASK_MODES.NONE,
        maskParamA: 1.0,
        maskParamB: 0.05,
        maskEdgeGlow: 0.0,
        backdropZoom: 1.0,
        backdropOpacity: 1.0,
        backdropOffsetY: 0.0,
        normLeft,
        normRight,
        primaryCenterNorm: primaryCx,
        promptScale,
        promptOffset,
        promptOpacity,
    };

    if (resolved === 'dive') {
        const lt = localProgress(t, dist, 0.075, count);
        const fall = quintic(0.0, 0.62, lt);
        const travel = quintic(0.05, 0.96, lt);
        const tilt = 1 - quintic(0.08, 0.88, lt);
        const wing = 1 - quintic(0.06, 0.86, lt);
        base.localT = lt;
        base.scale = 1 - (isPrimary ? 0.66 : 0.60) * (1 - travel);
        base.offsetY = (isPrimary ? 0.54 : 0.46) * (1 - fall);
        base.offsetX = -side * 0.08 * (1 - travel);
        base.pitchDeg = (isPrimary ? 52 : 44) * tilt;
        base.yawDeg = side * 15 * wing;
        base.cornerRadius = 0.032 * (1 - quintic(0.60, 0.98, lt));
        base.planeOpacity = quintic(0.04, 0.30, lt);
        base.sheenStrength = 0.82 * quintic(0.06, 0.34, lt) * (1 - quintic(0.56, 0.95, lt));
        base.sheenPos = -0.2 + 1.45 * quintic(0.04, 0.92, lt);
        base.backdropZoom = 1 + 0.09 * quintic(0.0, 0.72, lt);
        return base;
    }

    if (resolved === 'glide') {
        const lt = localProgress(t, dist, 0.065, count);
        const fall = quintic(0.0, 0.68, lt);
        const travel = quintic(0.03, 0.96, lt);
        const tilt = 1 - quintic(0.05, 0.88, lt);
        base.localT = lt;
        base.scale = 1 - (isPrimary ? 0.44 : 0.40) * (1 - travel);
        base.offsetY = (isPrimary ? 0.24 : 0.20) * (1 - fall);
        base.offsetX = -side * 0.04 * (1 - travel);
        base.pitchDeg = (isPrimary ? 24 : 20) * tilt;
        base.yawDeg = side * 8 * tilt;
        base.cornerRadius = 0.022 * (1 - quintic(0.64, 0.98, lt));
        base.planeOpacity = quintic(0.03, 0.28, lt);
        base.sheenStrength = 0.58 * quintic(0.05, 0.32, lt) * (1 - quintic(0.56, 0.94, lt));
        base.sheenPos = -0.15 + 1.35 * quintic(0.03, 0.92, lt);
        base.backdropZoom = 1 + 0.055 * quintic(0.0, 0.76, lt);
        return base;
    }

    if (resolved === 'unfold') {
        const lt = localProgress(t, dist, 0.08, count);
        const travel = quintic(0.03, 0.96, lt);
        const hinge = 1 - quintic(0.03, 0.92, lt);
        base.localT = lt;
        if (side !== 0) {
            base.scale = 0.70 + 0.30 * travel;
            base.offsetX = -side * 0.06 * (1 - travel);
            base.offsetY = 0.02 * (1 - travel);
            base.pitchDeg = 4 * hinge;
            base.yawDeg = side * 30 * hinge;
        } else {
            base.scale = 0.82 + 0.18 * travel;
            base.offsetY = 0.04 * (1 - travel);
            base.pitchDeg = 8 * hinge;
            base.yawDeg = (count === 1 ? 26 : 0) * hinge;
        }
        base.cornerRadius = 0.020 * (1 - quintic(0.66, 0.98, lt));
        base.planeOpacity = quintic(0.03, 0.28, lt);
        base.sheenStrength = 0.74 * quintic(0.06, 0.34, lt) * (1 - quintic(0.58, 0.95, lt));
        base.sheenPos = side < 0 ? (1.15 - 1.35 * travel) : (-0.15 + 1.35 * travel);
        base.backdropZoom = 1 + 0.05 * quintic(0.0, 0.78, lt);
        return base;
    }

    if (resolved === 'horizon') {
        const maxSpan = Math.max(primaryCx, 1 - primaryCx, 0.5);
        const feather = count > 1 ? 0.055 : 0.11;
        const sweep = quintic(0.01, 0.96, t);
        const waveDist = -feather + (maxSpan + 2 * feather) * sweep;
        const monCenter = (normLeft + normRight) * 0.5;
        const arriveFrac = Math.abs(monCenter - primaryCx) / Math.max(maxSpan, 0.01);
        const settleStart = arriveFrac * 0.42;
        const settleT = quintic(settleStart, Math.min(1.0, settleStart + 0.54), t);
        base.localT = settleT;
        base.scale = 1.036 - 0.036 * settleT;
        base.planeOpacity = t <= 0 ? 0.0 : 1.0;
        base.maskMode = MASK_MODES.HORIZON;
        base.maskParamA = waveDist;
        base.maskParamB = feather;
        base.maskEdgeGlow = 0.92 * quintic(0.02, 0.16, t) * (1 - quintic(0.84, 0.98, t));
        base.backdropZoom = 1 + 0.045 * quintic(0.0, 0.92, t);
        return base;
    }

    if (resolved === 'bloom') {
        const lt = localProgress(t, dist, 0.08, count);
        const feather = 0.15;
        const metricAspect = Math.max(Number.isFinite(meta.aspect) ? meta.aspect : 16 / 9, 0.25);
        const maxRadius = 0.5 * Math.hypot(1, 1 / metricAspect);
        const open = quintic(0.01, 0.96, lt);
        base.localT = lt;
        base.scale = 0.935 + 0.065 * quintic(0.03, 0.95, lt);
        base.planeOpacity = lt <= 0 ? 0.0 : 1.0;
        base.maskMode = MASK_MODES.IRIS;
        base.maskParamA = -feather + (maxRadius + 2 * feather) * open;
        base.maskParamB = feather;
        base.maskEdgeGlow = 0.80 * quintic(0.03, 0.22, lt) * (1 - quintic(0.74, 0.96, lt));
        base.backdropZoom = 1 + 0.06 * quintic(0.0, 0.86, lt);
        return base;
    }

    if (resolved === 'cascade') {
        const lt = localProgress(t, dist, 0.085, count);
        const travel = quintic(0.02, 0.96, lt);
        base.localT = lt;
        base.scale = 0.935 + 0.065 * travel;
        base.offsetY = (isPrimary ? 0.105 : 0.125) * (1 - travel);
        base.cornerRadius = 0.022 * (1 - quintic(0.60, 0.98, lt));
        base.planeOpacity = quintic(0.02, 0.42, lt);
        base.sheenStrength = 0.46 * quintic(0.05, 0.34, lt) * (1 - quintic(0.56, 0.94, lt));
        base.sheenPos = 1.2 - 1.4 * travel;
        base.backdropZoom = 1 + 0.045 * quintic(0.0, 0.86, lt);
        return base;
    }

    if (resolved === 'slide') {
        const lt = localProgress(t, dist, 0.06, count);
        const liftCurve = quintic(0.0, 0.96, lt);
        const feather = 0.008;
        base.localT = lt;
        base.scale = 0.986 + 0.014 * liftCurve;
        base.planeOpacity = lt <= 0 ? 0.0 : 1.0;
        base.maskMode = MASK_MODES.CURTAIN;
        base.maskParamA = (1.0 + feather) - (1.0 + 2 * feather) * liftCurve;
        base.maskParamB = feather;
        base.maskEdgeGlow = 0.90 * (1 - quintic(0.84, 0.98, lt));
        base.backdropOffsetY = -Math.max(0, liftCurve - feather);
        return base;
    }

    if (resolved === 'fade') {
        const dissolve = quintic(0.0, 0.98, t);
        base.localT = t;
        base.planeOpacity = dissolve;
        base.backdropZoom = 1.0;
        return base;
    }

    // Default / 'reveal' (Optical Focus)
    const lt = localProgress(t, dist, 0.055, count);
    const focus = quintic(0.0, 0.98, lt);
    base.localT = lt;
    base.scale = 1.044 - 0.044 * focus;
    base.planeOpacity = quintic(0.0, 0.94, lt);
    base.backdropZoom = 1 + 0.055 * focus;
    return base;
}

// The primary display alone, for the password prompt and the tests.
export function flightState(progress, style) {
    const s = monitorTransitionState(progress, style, DEFAULT_MONITOR_META);
    const t = clamp(progress, 0, 1);
    return {
        scale: s.scale,
        offset: s.offsetY,
        pitch: s.pitchDeg,
        yaw: s.yawDeg,
        opacity: Math.round(255 * s.planeOpacity),
        promptScale: s.promptScale,
        promptOffset: s.promptOffset,
        promptOpacity: s.promptOpacity,
        backdropZoom: s.backdropZoom,
        haze: Math.round(215 * s.sheenStrength),
        hazeScale: 1 + 1.4 * quintic(0.18, 0.88, t),
        sideOpacity: Math.round(255 * (1 - quintic(0.54, 0.98, t))),
        shieldOpacity: Math.round(255 * (1 - quintic(0.9, 1, t))),
    };
}

/**
 * Compute per-element transforms for the Clock <-> Password Prompt transition.
 * `progress` is 0 at the lock-screen clock and 1 at the password prompt
 * (driven by UnlockDialog's adjustment ease or swipe tracker).
 *
 * With a resting portrait, start the prompt avatar at its measured position
 * and size. Going back to the clock follows the same path in reverse.
 */
export function promptTransitionState(
    progress,
    scaleFactor = 1,
    {
        backdropFocus = true,
        heroAvatar = true,
        analog = false,
        avatarStartScale = 0.5,
        avatarDeltaY = 0,
    } = {}
) {
    const p = clamp(progress, 0, 1);
    const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const startScale = clamp(Number.isFinite(avatarStartScale) ? avatarStartScale : 0.5, 0.25, 0.95);
    const deltaY = Number.isFinite(avatarDeltaY) ? avatarDeltaY : 0;

    const clockExit = smoothstep(0, 0.32, p);
    const clockOpacity = Math.round(255 * (1 - clockExit));
    const clockTranslationY = -clockExit * Math.max(48 * sf, analog ? Math.abs(deltaY) * .3 : 0);
    const hintOpacity = Math.round(255 * (1 - smoothstep(0, 0.22, p)));

    const handoff = p > 0.001;
    const travel = heroAvatar
        ? (analog ? smoothstep(.08, .94, p) : smoothstep(.04, .82, p))
        : smoothstep(0.18, 0.7, p);
    const badgeOpacity = heroAvatar && !handoff ? 255 : 0;
    const avatarOpacity = heroAvatar
        ? (handoff ? 255 : 0)
        : Math.round(255 * smoothstep(0.18, 0.55, p));
    const initialScale = heroAvatar ? startScale : 0.92;
    const avatarScale = initialScale + (1 - initialScale) * travel;
    const avatarTranslationY = (heroAvatar ? deltaY : 18 * sf) * (1 - travel);

    const nameOpacity = Math.round(255 * smoothstep(0.46, 0.81, p));
    const nameTranslationY = Math.round(avatarTranslationY * (analog ? .92 : .7));
    const inputOpacity = Math.round(255 * smoothstep(0.52, 0.94, p));
    const inputTranslationY = nameTranslationY + Math.round(8 * sf * (1 - smoothstep(0.52, 1, p)));

    const menuOpacity = Math.round(255 * smoothstep(0.58, 1, p));
    const promptVisible = p > 0;
    const focusCurve = backdropFocus ? smoothstep(0, 1, p) : 0;

    return {
        promptVisible,
        clockVisible: p < 1,
        clockOpacity,
        clockTranslationY,
        hintOpacity,
        badgeOpacity,
        promptOpacity: promptVisible ? 255 : 0,
        avatarOpacity,
        avatarScale,
        avatarTranslationY,
        nameOpacity,
        nameTranslationY,
        inputOpacity,
        inputTranslationY,
        menuOpacity,
        backdropBlurDelta: 12 * focusCurve,
        backdropDimDelta: 6 * focusCurve,
        backdropScale: 1.0 + 0.012 * focusCurve,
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
