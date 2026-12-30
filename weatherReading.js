// The latest weather reading for the chosen place, from the two places one is
// kept. Runs inside GNOME Shell and outside it: the login screen's publisher
// (login/publish.js) reads the weather by the same rules.

import GLib from 'gi://GLib';

const SHARED_WEATHER_CACHE = GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    'norvi-weather',
    'current.json',
]);

/**
 * True once the user has chosen a place.
 *
 * `get_double() === 0` cannot tell an unset key from a deliberate 0/0 --
 * which is a real place, in the Gulf of Guinea. `get_user_value()` returns
 * null only for a key that has never been written, so someone who actually
 * wants 0, 0 keeps it and is never geolocated over the top of it.
 */
export const hasPlace = settings =>
    ['weather-latitude', 'weather-longitude'].some(key => settings.get_user_value(key) !== null);

export function placeKey(settings) {
    const lat = settings.get_double('weather-latitude');
    const lon = settings.get_double('weather-longitude');
    return `${lat.toFixed(4)},${lon.toFixed(4)},${settings.get_string('weather-units')}`;
}

/** A recent reading another program has left on disk, or null. */
export function sharedReading(settings) {
    try {
        if (!hasPlace(settings))
            return null;
        const [ok, bytes] = GLib.file_get_contents(SHARED_WEATHER_CACHE);
        if (!ok)
            return null;
        const snap = JSON.parse(new TextDecoder().decode(bytes));
        if (!snap || !Number.isFinite(snap.fetchedAt) ||
            !Number.isFinite(snap.lat) || !Number.isFinite(snap.lon) ||
            !Number.isFinite(snap.temperatureF) || !Number.isInteger(snap.weatherCode) ||
            snap.weatherCode < 0 || snap.weatherCode > 99)
            return null;
        const lat = settings.get_double('weather-latitude');
        const lon = settings.get_double('weather-longitude');
        if (Math.abs(snap.lat - lat) > 0.02 || Math.abs(snap.lon - lon) > 0.02)
            return null;
        const periodSec = Math.max(20, settings.get_int('weather-refresh-minutes')) * 60;
        const age = Math.floor(Date.now() / 1000) - Number(snap.fetchedAt);
        if (age < 0 || age > periodSec)
            return null;
        const metric = settings.get_string('weather-units') === 'metric';
        const fToUnit = v => Number.isFinite(v) ? (metric ? (v - 32) * 5 / 9 : v) : undefined;
        const mphToUnit = v => Number.isFinite(v) ? (metric ? v * 1.609344 : v) : undefined;
        return {
            fetchedAt: Number(snap.fetchedAt),
            expiresAt: snap.fetchedAt + periodSec,
            place: placeKey(settings),
            tempUnit: metric ? '°C' : '°F',
            windUnit: metric ? 'kmh' : 'mph',
            temperature: fToUnit(snap.temperatureF),
            apparent: fToUnit(snap.apparentF),
            humidity: snap.humidity,
            isDay: Boolean(snap.isDay),
            weatherCode: snap.weatherCode,
            windSpeed: mphToUnit(snap.windSpeedMph),
            windDirection: snap.windDirection,
            cloudCover: snap.cloudCover,
            precipitation: snap.precipitationMm ?? 0,
            tempMax: fToUnit(snap.tempMaxF),
            tempMin: fToUnit(snap.tempMinF),
        };
    } catch {
        return null;
    }
}

/** The shared reading, else the last one fetched here while it is still good. */
export function latestReading(settings) {
    const shared = sharedReading(settings);
    if (shared)
        return shared;
    const raw = settings.get_string('weather-last-payload');
    if (!raw || !hasPlace(settings))
        return null;
    try {
        const data = JSON.parse(raw);
        const age = Math.floor(Date.now() / 1000) - data.fetchedAt;
        const unit = settings.get_string('weather-units') === 'metric' ? '°C' : '°F';
        if (data.place !== placeKey(settings) || data.tempUnit !== unit ||
            !Number.isInteger(data.fetchedAt) || age < 0 || age > 7200 ||
            !Number.isFinite(data.temperature) || !Number.isInteger(data.weatherCode) ||
            data.weatherCode < 0 || data.weatherCode > 99)
            return null;
        return {...data, expiresAt: data.fetchedAt + 7200};
    } catch {
        return null;
    }
}
