#!/usr/bin/env bash
# Load the packaged extension in an isolated, software-rendered GNOME Shell.
set -euo pipefail
candidate=$(realpath "$1")
test_sources=$(cd "$(dirname "$0")" && pwd)
runtime_root=$(mktemp -d)
# A service on the private bus can finish writing its cache during shutdown.
cleanup() {
    rm -rf "$runtime_root" 2>/dev/null && return 0
    sleep 1
    rm -rf "$runtime_root"
}
trap cleanup EXIT
extensions="$runtime_root/data/gnome-shell/extensions"
mkdir -p "$extensions/candidate" "$runtime_root/config" "$runtime_root/cache" "$runtime_root/state"
mkdir -m 0700 "$runtime_root/run"
if [ -d "$candidate" ]; then
    cp -r "$candidate/." "$extensions/candidate/"
else
    unzip -q "$candidate" -d "$extensions/candidate"
fi
uuid=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$extensions/candidate/metadata.json")
mv "$extensions/candidate" "$extensions/$uuid"
probe="$extensions/runtime-probe@extensions.test"
mkdir -p "$probe"
cp "$test_sources/runtime-probe.js" "$probe/extension.js"
cp "$test_sources/exercise.js" "$probe/exercise.js"
printf '%s\n' '{"uuid":"runtime-probe@extensions.test","name":"Runtime acceptance probe","description":"Disposable CI probe","shell-version":["48","49","50"],"session-modes":["user","unlock-dialog"]}' > "$probe/metadata.json"
log="$runtime_root/shell.log"
# One prepared photo. The loader goes by content, so small PNGs stand in for the real pictures.
python3 - "$runtime_root/data" <<'PY'
import json, os, struct, sys, zlib
data = sys.argv[1]
def png(path, colour):
    w, h = 64, 36
    rows = b"".join(b"\0" + b"".join(bytes(colour(x / w, y / h)) for x in range(w)) for y in range(h))
    chunk = lambda kind, body: struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) +
                chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
pack = os.path.join(data, "living-wallpaper/packs/0a")
os.makedirs(pack)
photo = os.path.join(data, "photo.png")
png(photo, lambda x, y: (90, 120, 200) if y < .5 else (60, 90, 40))
png(f"{pack}/photo.avif", lambda x, y: (90, 120, 200) if y < .5 else (60, 90, 40))
png(f"{pack}/maps.avif", lambda x, y: (255, 0, 0) if y < .5 else (0, int(255 * y), 0))
looks = ["cloudy", "dawn", "dusk", "night", "overcast", "overcast-night", "snow", "snow-night"]
for i, look in enumerate(looks):
    png(f"{pack}/{look}.avif", lambda x, y: (20 * i, 20 * i, 30 * i))
meta = {"format": 1, "kind": "landscape", "own": "day", "sky": .5, "near": .2, "horizon": .5, "air": {look: [.5, .5, .6] for look in ["day", *looks]}}
json.dump(meta, open(f"{pack}/meta.json", "w"))
stat = os.stat(photo)
json.dump({"format": 1, "photos": {photo: {"size": stat.st_size, "mtime": int(stat.st_mtime), "pack": "0a"}}},
          open(os.path.join(data, "living-wallpaper/index.json"), "w"))
PY

# Only the child session gets a disposable home and XDG directories.
# shellcheck disable=SC2016
env HOME="$runtime_root" XDG_CONFIG_HOME="$runtime_root/config" \
    XDG_DATA_HOME="$runtime_root/data" XDG_CACHE_HOME="$runtime_root/cache" \
    XDG_STATE_HOME="$runtime_root/state" XDG_RUNTIME_DIR="$runtime_root/run" \
    XDG_CURRENT_DESKTOP=GNOME LIBGL_ALWAYS_SOFTWARE="${LIBGL_ALWAYS_SOFTWARE:-1}" RUNTIME_EXTENSION_UUID="$uuid" \
    dbus-run-session -- bash -c '
        set -eu
        if [ -f "$2" ]; then
            # Use the real GNOME zip installer, including schema compilation.
            gnome-extensions install --force "$2"
        fi
        gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
        # An addition by Ubuntu. Elsewhere a session starts in the overview.
        if gsettings range org.gnome.shell start-in-overview > /dev/null 2>&1; then
            gsettings set org.gnome.shell start-in-overview false
        fi
        gsettings set org.gnome.desktop.interface enable-animations true
        # Keep the observer first: Shell reloads later extensions when an
        # earlier extension is toggled, which would restart the observer.
        gsettings set org.gnome.shell enabled-extensions "[\"runtime-probe@extensions.test\", \"$RUNTIME_EXTENSION_UUID\"]"
        # Without a graphics card GNOME turns animations off, and they are what is tested.
        gnome-shell --force-animations --headless --wayland --no-x11 --virtual-monitor "${LSS_TEST_MONITOR:-1280x720}" > "$1" 2>&1 &
        shell_pid=$!
        trap '\''kill "$shell_pid" 2>/dev/null || true; wait "$shell_pid" 2>/dev/null || true'\'' EXIT
        for _ in $(seq 90); do
            grep -q "RUNTIME-ACCEPTANCE done" "$1" && break
            kill -0 "$shell_pid" 2>/dev/null || break
            sleep 1
        done
    ' bash "$log" "$candidate"
cat "$log"
if grep -E 'JS ERROR:|RUNTIME-ACCEPTANCE result: fail' "$log"; then
    exit 1
fi
test "$(grep -c 'RUNTIME-ACCEPTANCE result: pass' "$log")" -eq 1
grep -q '^.*RUNTIME-ACCEPTANCE result: pass$' "$log"
grep -q '^.*RUNTIME-ACCEPTANCE done$' "$log"
