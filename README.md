<h1 align="center">Lock Screen Suite</h1>

<p align="center">
  <strong>Your wallpapers, a compact clock and the weather on the GNOME lock screen.</strong><br>
  A GNOME Shell extension that gives the lock screen a wallpaper per monitor with blur and dim, glass or digital clocks, unlock animations, and the weather outside: rain, snow and fog in front of your own wallpaper.
</p>

<p align="center">
  <a href="https://norvitech.com/norvi-os/"><img alt="Part of NorviOS" src="https://img.shields.io/badge/NorviOS-component-FD8024.svg"></a>
  <a href="https://github.com/spencernorton/lock-screen-suite/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/spencernorton/lock-screen-suite/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/spencernorton/lock-screen-suite/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/spencernorton/lock-screen-suite?label=release"></a>
  <a href="https://norvitech.com/#install"><img alt="APT repository" src="https://img.shields.io/badge/apt-Ubuntu%2026.04-e95420.svg?logo=ubuntu&logoColor=white"></a>
  <a href="LICENSE"><img alt="Licence" src="https://img.shields.io/badge/licence-GPL--3.0--or--later-blue.svg"></a>
  <a href="https://buy.stripe.com/8x26oH2U44f65TRe574wM04"><img alt="Donate" src="https://img.shields.io/badge/donate-Stripe-635bff.svg?logo=stripe&logoColor=white"></a>
</p>

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/demos/lock-screen-still.png"><img src="docs/demos/lock-screen.gif" alt="Rain falls across a mountain wallpaper on the lock screen, behind a glass clock, the date and the current temperature." width="900"></picture></p>

The real GNOME lock dialog in an isolated session, with a generated wallpaper and a made-up weather reading. [Recording source and still image](docs/demos/README.md).

Lock Screen Suite restyles GNOME Shell's unlock dialog without replacing it: GNOME still owns the lock itself, the password prompt and the notifications. It supports GNOME Shell 48, 49 and 50.

## What it does

**A wallpaper per monitor.** Pick an image for each of up to four monitors, with a blur radius and a dim level, or leave a monitor on the system lock-screen wallpaper.

**Clock faces.** Crystal and Orbit are glass dials with the date above them, optional 12, 3, 6 and 9, and a sweeping second hand; the highlight on Crystal follows the sun. Digital has 12- and 24-hour time, font and colour options. Choose one in the Clock tab.

**Unlock animations.** Nine ways to bring the desktop in after unlocking, and after signing in where the session opens on the desktop, as on Ubuntu: Perspective Dive, Perspective Glide, Panoramic Unfold, Horizon Sweep, Aperture Iris, Cascade Rise, Optical Focus, Crossfade and Curtain Slide. A key, click, scroll or tap finishes the one at sign-in early. With reduced motion they do not play.

**The weather in your wallpaper.** When it rains, snows or is foggy outside, it does so in front of your wallpaper on every monitor, slanted by the real wind, and your blur and dim settings stay as they are. It pauses behind the password prompt, keeps still with reduced motion, and stops when the screens go dark. You can set how heavy it is or turn it off.

**Photos prepared for the weather.** A photo can come with the same view at dawn, day, dusk and night, under cloud, in rain and under snow, and a map of its sky and distances. The lock screen then follows the light outside, lets rain pass behind nearer trees, and adds drifting clouds, lightning and stars; once you have such photos, wallpapers stay sharp until the password prompt opens, and only prepared ones show weather. The extension only reads them, and there is no public tool that makes them yet: [`sceneLibrary.js`](sceneLibrary.js) describes the format for anyone who wants to write one.

**The login screen too.** With the package `lock-screen-suite-login`, GDM's login screen shows the same wallpapers in the same light and weather, the same clock and the same password prompt, so starting the computer and unlocking it look alike. With one account it shows no name or picture before you press a key. It needs GNOME 50 and is made for Ubuntu 26.04.

**Your location stays yours.** One line under the clock shows the temperature and the condition from [Open-Meteo](https://open-meteo.com/), for a place you pick from a search in the preferences or for a latitude and longitude you enter. The extension never looks your location up by itself. The last result is cached, so locking again within the refresh interval makes no new request.

## Install

### Ubuntu 26.04 — from the APT repository

Use the [NorviTech APT repository](https://norvitech.com/#install) for automatic updates:

```bash
curl -fsSL https://apt.norvitech.com/setup.sh | sudo sh
sudo apt install gnome-shell-extension-lock-screen-suite
```

Log out and back in, then enable the extension:

```bash
gnome-extensions enable lock-screen-suite@spencercnorton.github.io
gnome-extensions prefs lock-screen-suite@spencercnorton.github.io
```

### GNOME Shell — the release zip

Download `lock-screen-suite.shell-extension.zip` and `SHA256SUMS.txt` from the [latest release](https://github.com/spencernorton/lock-screen-suite/releases/latest), then:

```bash
sha256sum --check --ignore-missing SHA256SUMS.txt
gnome-extensions install --force lock-screen-suite.shell-extension.zip
```

Log out and back in once so GNOME Shell sees the new extension, then enable it and choose a place for the weather:

```bash
gnome-extensions enable lock-screen-suite@spencercnorton.github.io
gnome-extensions prefs lock-screen-suite@spencercnorton.github.io
```

### Ubuntu 26.04 — the release package

The same release carries `gnome-shell-extension-lock-screen-suite_*_all.deb`, which installs the extension for every user and its settings schema system-wide: `sudo apt install ./gnome-shell-extension-lock-screen-suite_*_all.deb`. Then log out and in and enable it as above.

### The login screen

```bash
sudo apt install lock-screen-suite-login
```

It shows from the next time you start the computer. With one account on the computer, its lock screen is used. With several, choose one:

```bash
sudo lock-screen-suite-login-account alice
```

The login screen has its own user and cannot look into a home folder. While that account is signed in, a service in its session therefore hands over the wallpaper and the clock and weather settings. A second service, which runs as root without root's privileges, checks them and keeps them where the login screen, and every other account on the computer, can read them. The wallpaper is cut to what is visible of it, and a photo's metadata is left out. Your place and a date format of your own stay out; the light of the day is that of a region about 500 km wide. `sudo lock-screen-suite-login-account --none` removes the copy.

`sudo apt remove lock-screen-suite-login` brings Ubuntu's login screen back. The package edits no file of GDM or GNOME: it adds its settings to the folder GDM collects them from, and a setting of yours in `/etc/gdm3/greeter.dconf-defaults` wins over them.

## Documentation

- [CHANGELOG.md](CHANGELOG.md): one entry per release
- [NOTICE](NOTICE): provenance, artwork and data credits

## Where your data lives

| Path | Purpose |
|---|---|
| dconf `/org/gnome/shell/extensions/lock-screen-suite/` | Your settings, the chosen place and its coordinates, and the last weather result |
| `~/.local/share/living-wallpaper` | Prepared photos, if you have any. Only read, never written |
| `~/.cache/norvi-weather/current.json` | A recent forecast for the same place from another program, if there is one. It is read first and saves a request |
| `/var/lib/lock-screen-suite-login` | With the login screen package: the wallpaper, clock settings and weather it shows, readable by every account |

The only network requests are the forecast for your chosen coordinates, and the place search when you use it in preferences, both to Open-Meteo.

## Contributing and support

- Bugs and feature requests: [open an issue](https://github.com/spencernorton/lock-screen-suite/issues/new/choose). Questions: [Discussions](https://github.com/spencernorton/lock-screen-suite/discussions).
- Security reports: [private vulnerability reporting](https://github.com/spencernorton/lock-screen-suite/security/advisories/new). See [SECURITY.md](SECURITY.md). There is no e-mail address; that is deliberate.
- Pull requests are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) first. Changes are reviewed and merged on GitHub, then shipped in tagged releases.
- If this saves you time, you can [support its development](https://buy.stripe.com/8x26oH2U44f65TRe574wM04).

## Development

```bash
python3 -m unittest discover -s tests      # what CI runs, with tests/static-check.py
python3 tests/static-check.py
scripts/build.sh                           # the release zip and .deb, into dist/
tests/shell/runtime.sh dist/*.zip          # drive the built zip in a private GNOME Shell
```

## Licence

[GPL-3.0-or-later](LICENSE) © Spencer Norton

Weather data by [Open-Meteo.com](https://open-meteo.com/), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
