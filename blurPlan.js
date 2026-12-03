// Pure-JS sampling plan for the multi-pass Dual-Kawase lock-screen blur.
// Kept free of gi:// imports so unit tests can exercise it directly under Node.

export const MAX_KAWASE_PASSES = 6;

export function levelSize(size, level) {
    return Math.max(1, Math.ceil(size / (2 ** level)));
}

/**
 * Choose Dual-Kawase pyramid depth and coarsest-level blend factor for a
 * requested blur radius (in physical pixels, matching Clutter's sigma = r / 2).
 *
 * Returns { passes, blend } where:
 *   - passes === 0, blend === 0 means no blur (sharp pass-through).
 *   - passes in 1..MAX_KAWASE_PASSES with blend in (0, 1] gives a smooth,
 *     continuous blur ramp across the full 0..80+ radius slider.
 */
export function computeKawasePlan(radius, width = 3840, height = 2160) {
    const r = Number.isFinite(radius) ? Math.max(0, radius) : 0;
    if (r <= 0.05)
        return {passes: 0, blend: 0};

    const minDim = Math.max(1, Math.min(width, height));
    let maxPasses = 1;
    while (maxPasses < MAX_KAWASE_PASSES && levelSize(minDim, maxPasses + 1) >= 4)
        maxPasses++;

    // Target Gaussian variance matching Shell.BlurEffect's sigma = radius * 0.5.
    const variance = (r * 0.5) ** 2;
    const firstLevelVariance = 3.0;
    if (variance <= firstLevelVariance || maxPasses === 1) {
        return {
            passes: 1,
            blend: Math.min(1, Math.max(0.01, variance / firstLevelVariance)),
        };
    }

    let accumulated = firstLevelVariance;
    let passes = 2;
    let levelVariance = 14.0;
    while (passes < maxPasses && accumulated + levelVariance < variance) {
        accumulated += levelVariance;
        levelVariance *= 4.0;
        passes++;
    }

    const blend = Math.min(1, Math.max(0, (variance - accumulated) / levelVariance));
    return {passes, blend};
}
