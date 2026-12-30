# Changelog

All notable changes to Lock Screen Suite are documented here.

## Unreleased

## 3.1.0 — 2026-12-30

The login screen can now look like the lock screen. It is a package of its own, `lock-screen-suite-login`, so nothing changes until you install it.

- Add the login screen for GNOME 50 with GDM: the wallpaper on each monitor in the light and weather of the moment, the same clock and weather line in the same places, and the same password prompt. GDM and GNOME keep doing everything that has to do with signing in.
- With one account on the computer, the login screen shows no name or picture before you press a key or click. "Show profile picture on lock screen" brings the picture back here too. With several accounts, GNOME's list stays, on glass.
- Choose whose lock screen it shows with `lock-screen-suite-login-account`. With one account this is done for you.
- Remove the package to get Ubuntu's login screen back. It changes no file of GDM or GNOME.
- Fix a prepared photo that showed no weather when the desktop and the old lock screen setting held different wallpapers, or in dark style. GNOME's lock screen shows the desktop's wallpaper, and so does this now.

## 3.0.0 — 2026-12-29

The lock screen looks different after this update: a glass clock, a new unlock animation and no profile picture under the clock. Each can be changed back in the settings. A digital clock with a time format, weight, colour or letter spacing of your own stays; otherwise choose Digital in the Clock tab.

- Add two analogue clock faces, Crystal and Orbit, with optional quarter-hour numbers and a sweeping second hand. The highlight on Crystal follows the daylight. Crystal is the new default; Digital keeps its 12- and 24-hour time, font and colours.
- Add six unlock animations that bring the desktop in, among them Perspective Dive, the new default, and Perspective Glide. They also play when you sign in, if the session opens on the desktop as on Ubuntu; a key, a click or a tap finishes them early there. Reduced motion is respected. "Smooth Reveal" is now called "Optical Focus".
- Play the chosen animation when you unlock with your password. GNOME's own slide was shown instead until now.
- Draw rain, snow and fog across the whole wallpaper on every monitor. This replaces the particles in a box around the clock. Rain comes in gusts, snow in flurries, and your blur and dim settings stay as they are.
- Let a photo that has been prepared for it take the weather into its landscape: the same view at dawn, day, dusk and night, under cloud, in rain and under snow, with rain behind the nearer trees, drifting clouds, lightning and stars. With prepared photos on the computer, wallpapers stay sharp until the password prompt opens, and a wallpaper that has not been prepared shows no weather. The extension reads prepared photos and does not make them; `sceneLibrary.js` describes the format.
- Remove the stars, moon, clouds and colour tint that were placed in the detected sky of any wallpaper. Clouds, stars, lightning and the change of light now need a prepared photo.
- Keep the weather line under a glass clock small and short. Today's high and low show with the digital clock only.
- Show a profile chooser when Enter or a click leaves the clock and other people can sign in. With one profile the password opens at once, and typing always goes to your own password. Where the sign-in screen may not list users, there is no chooser.
- Hide the profile picture on the clock screen by default. "Show profile picture on lock screen" brings it back.
- Add an optional logo on the lock screen from an SVG file of your own (`lock-screen-logo`).
- Shorten the way to the password and back, and keep the portrait, date and password field clear of each other.
- Ignore an expired forecast, and one that belongs to another place or unit, and look again after the computer has slept.
- Keep a fault in the weather away from the rest of the lock screen.
- Release wallpaper textures when the last of blur, dimming and zoom returns to neutral. Retry a failed render once and continue with GNOME's own blur if it fails again.
- Keep the shaders and weather tables as plain files in `scene/`, so another program can draw the same picture.
- The package recommends `norvi-archive-keyring`, names NorviTech as its maintainer and links the repository under its current address.

## 2.5.0 — 2026-12-06

- Add a resting circular profile picture badge below the lock-screen clock
  (`lock-screen-avatar`, default on) that smoothly hero-morphs into the full
  password-prompt avatar using exact layout-space coordinates, with zero
  clock-to-avatar collision and staged username and glass password-pill unfold.
- Refine password-prompt visual contrast and feedback: framed avatar glass ring
  with subtle verifying and unlock-success ring states, legible name drop
  shadow, and higher-contrast smoked-glass password pill.
- Suppress all notifications on the lock screen (`hide-notifications`, default
  on) and hold `Main.messageTray.bannerBlocked` across lock-in, locked, and
  unlock-reveal transitions so queued desktop banners never flash at top-center
  over the lock screen during unlock, while also hiding lock-screen
  notification and media cards and muting notification screen-wake.
- Fix teardown ordering in `LockScreenCustomizer.disable()` so live dialogs
  restore transition styles, transforms, and notification hooks before the
  transitions controller is cleared.

## 2.4.0 — 2026-12-06

- Upgrade lock-screen blur to a 16-bit half-float (`RGBA_FP_16161616_PRE`,
  with automatic fallback) 13-tap downsample + 9-tap isotropic B-spline tent
  upsample pyramid with 2-tap triangular-PDF (TPDF) dithering to eliminate
  multi-pass 8-bit contour banding and posterization on 4K displays.
- Cache the downsample pyramid separately from upsample/blend passes so live
  blur radius and brightness transitions animate smoothly at high refresh rates.
- Track newly added background actors explicitly per monitor instead of relying
  on `get_last_child()`, preventing missed monitors when another extension
  reorders background children, and skip stale weather grading when both the
  weather widget and atmosphere are disabled.
- Add polished password-entry and unlock/login animations: smooth Clock <->
  Password choreography with subtle element stagger and backdrop focus-pull,
  glass-styled password entry, faster verification spinner (~160 ms), damped
  spring wrong-password shake, and frame-paced Optical Reveal / Crossfade /
  Curtain Slide unlock and lock-in transitions with speed and focus settings.

## 2.3.1 — 2026-12-03

- Replace GNOME Shell's single-downscale `Shell.BlurEffect` on lock screen backgrounds with a smooth multi-pass 8-tap Dual-Kawase pyramid blur (`blurEffect.js`) plus subtle 1-LSB dithering, eliminating visible square/pixelated artifacts at medium and high blur radii on 4K displays while keeping automatic `Shell.BlurEffect` fallback and clean disable teardown.

## 2.3.0 — 2026-12-02

- Add a `clock-enabled` setting (default `true`) so the lock screen clock can be toggled on or off without disabling the extension; when disabled, the clock hides and pauses its tick timer.

## 2.2.2 — 2026-11-27

- Activate weather polling timers only while an unlock dialog is live and instantiate `Soup.Session` lazily only when a network request is needed.
- Prefer a fresh optional shared desktop weather snapshot on disk when coordinates match before issuing an Open-Meteo request.
- Skip atmosphere stage setup and sky-mask decoding unless weather atmosphere or nighttime grading needs them, decode sky masks asynchronously with teardown cancellation, clear `skyCache` on disable, and stay inert when `GNOME_SHELL_DEV_HARNESS=1`.

## 2.2.1 — 2026-11-02

Republishes 2.2.0 with a fresh, verifiable build: the archive's importer proves every package against its release run's build artifact, and 2.2.0's expired after 14 days before it was imported. No functional change to the extension; adds a test that drives the packaged extension in a real GNOME Shell and a demo recording.

## 2.2.0 — 2026-10-15

- The atmosphere moves in with the clock. Instead of a full-screen layer on every monitor, the weather now lives in a bounded stage around the clock cluster on the primary monitor, and the cluster itself is an invisible box in the scene: rain splashes on its roof, rolls to a corner, and drips off; snow settles on the roof and melts; clouds and their shadows drift behind and above it; fog gathers at its base; lightning lights the stage rather than the whole room. Sky placement (stars, moon, glow, clouds) is now sampled inside the stage's own rectangle. Other monitors keep the graded wallpaper only.
- Waking to the password prompt no longer lags behind the weather: the per-frame redraw damages only the stage rectangle instead of every monitor, particle counts drop by roughly an order of magnitude, positions update at 30fps, and the animation loop pauses outright while the prompt is up.

## 2.1.1 — 2026-10-14

Packaging fix for the 2.1.0 tag: adds the missing `debian/changelog` entry so the release pipeline can build the package. No functional change from 2.1.0.

## 2.1.0 — 2026-10-14

- The animated weather icon is replaced by a full-screen atmosphere: rain slanted by the real wind, drifting snow, ground fog, clouds and their shadows, and a starfield with the moon at its real phase, across every monitor between the blurred wallpaper and the clock.
- Stars, the moon, sun glow, and clouds are placed only in sky detected in the wallpaper itself, computed once per wallpaper and cached; a wallpaper with no visible sky gets no stars on its trees. Night scenes dim the wallpaper by an amount measured from that sky.
- The weather row is now a slim line — symbolic icon, temperature, condition, and today's high and low (one extra field in the same Open-Meteo request, along with the wind direction the fetch always asked for but never stored).
- The wallpaper is graded per condition on top of your own blur and dim settings (cooler for rain, softer for fog), the atmosphere quiets while the password prompt is up, and density, grading, and lightning each have their own switch. The bundled weather artwork is gone; the icon is the theme's symbolic one.

## 2.0.0 — 2026-09-30

The first public release.

- A lock-screen wallpaper per monitor with blur and dim, a configurable clock, and the current weather with an animated icon.
- The weather location comes only from a place search in preferences or coordinates you enter. The automatic IP lookup is gone, and so is its setting.
- The weather row appears only once a place is chosen. A place change costs one request, and a lock within the refresh interval reuses the cached forecast instead of fetching again.
- Open-Meteo is credited in preferences for the forecasts and the place search, with a link to the CC BY 4.0 licence.
- Eased icon animations, and a moon drawn at its real phase. Each animation runs only while its icon is on screen, pauses while the monitors are off, and stops when the icon is replaced; the clock stops updating behind dark monitors too.
- Self-sized clock and weather labels never drop their last glyph.
- The UUID is `lock-screen-suite@spencercnorton.github.io`.
