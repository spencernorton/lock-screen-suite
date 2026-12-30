// Location stays on the device. Approximate solar time is plenty for a
// glint on glass. Project east/west displacement onto a small arc at noon.
const TAU = 2 * Math.PI;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function sunAt(now, latitude, longitude) {
    let hour = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;
    let declination = 0;
    let lat = 0;
    if (Number.isFinite(latitude) && Number.isFinite(longitude) &&
        Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
        const day = (now.getTime() - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86400000;
        const phase = TAU * (day - 80) / 365.25;
        const correction = 9.87 * Math.sin(2 * phase) -
            7.53 * Math.cos(phase) - 1.5 * Math.sin(phase);
        hour = (day % 1) * 24 + (4 * longitude + correction) / 60;
        declination = 0.4091 * Math.sin(phase);
        lat = latitude * TAU / 360;
    }
    const angle = (hour - 12) * TAU / 24;
    const height = Math.sin(lat) * Math.sin(declination) +
        Math.cos(lat) * Math.cos(declination) * Math.cos(angle);
    return {angle, declination, height};
}

/** Degrees above the horizon, and whether it is before noon. */
export function sunPosition(now, latitude = null, longitude = null) {
    const {angle, height} = sunAt(now, latitude, longitude);
    return {altitude: Math.asin(clamp(height, -1, 1)) * 360 / TAU, rising: Math.sin(angle) < 0};
}

export function sunlight(now, latitude = null, longitude = null) {
    const {angle, declination, height} = sunAt(now, latitude, longitude);
    const level = clamp((height + 0.16) / 0.72, 0, 1);
    return {
        rotation: 41 * Math.cos(declination) * Math.sin(angle),
        opacity: Math.round(38 + 168 * level * level * (3 - 2 * level)),
    };
}

export function dialAngles(now) {
    const second = now.getSeconds() + now.getMilliseconds() / 1000;
    const minute = now.getMinutes() + second / 60;
    return {
        hour: (now.getHours() % 12 + minute / 60) * 30,
        minute: minute * 6,
        second: second * 6,
    };
}

// The primary Shell stack also holds the password prompt. Reserve space
// for the portrait, weather and date even when a smaller display is used.
export function dialSize(width, height, fontSize, reserve) {
    const wanted = height * 0.1458 * fontSize / 112;
    const available = Math.min(width * 0.84, height * 0.68 - reserve, height * 0.56);
    return Math.round(clamp(wanted, 96, Math.max(96, available)));
}

// Logical pixels. Scale the space around the dial with the screen, leaving
// a distinct visual break before the portrait even on smaller displays.
export function dialSpacing(height) {
    return {
        dateGap: clamp(Math.round(height * .025), 16, 72),
        portraitGap: clamp(Math.round(height * .07), 40, 192),
    };
}

// Use the same physical origin for the chooser and the lock screen.
// Short displays keep the entire stack clear of the top panel.
export function clusterTop(height, contentHeight) {
    const centre = (height - contentHeight) / 2;
    return Math.round(Math.max(Math.min(centre, height * .08), centre - height * .072));
}
