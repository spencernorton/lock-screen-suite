"""What the light and the weather do to a prepared wallpaper."""
import json
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib


ROOT = Path(__file__).resolve().parents[1]
SERVICE = (ROOT / "weatherService.js").read_text()
LOOKS = {"day", "cloudy", "dawn", "dusk", "night", "overcast", "overcast-night", "snow", "snow-night"}
SETUP = """
const meta = own => ({own, near: 0.2, sky: 0.4, horizon: 0.45, air: Object.fromEntries(LOOKS.map((l, i) => [l, [i / 10, i / 10, i / 10]]))});
const LOOKS = %s;
M.useTables(%s);
const at = (time, lat = 39.2, lon = -108.7) => M.lightAt(new Date(time), lat, lon);
const settle = category => { const m = new M.SceneMotion(); m.hold(M.kindOf(category)); return m; };
const develop = (own, category, light, graded) => M.developFor(meta(own), light, settle(category), graded);
""" % (json.dumps(sorted(LOOKS)), (ROOT / "scene/scene.json").read_text())


def node(expression: str):
    script = f"import * as M from '{(ROOT / 'sceneState.js').as_uri()}';\n{SETUP}\nconsole.log(JSON.stringify({expression}));\n"
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], text=True))


def shaders() -> dict:
    """The files as sceneShader.js hands them to Cogl."""
    out = {}
    for name in ("develop", "sky", "fog", "weather", "transition"):
        text = (ROOT / f"scene/{name}.glsl").read_text()
        text = re.sub(r'^#include "(.+)"$', lambda m: (ROOT / "scene" / m[1]).read_text(), text, flags=re.M)
        declarations, code = text.split("\nvoid main() {\n")
        out[name.upper()] = {"declarations": declarations, "code": code[: code.rindex("}")]}
    return out


def uniforms(shader: dict) -> set:
    found = re.findall(r"uniform float ([^;]+);", shader["declarations"])
    return {name.strip() for line in found for name in line.split(",")}


class LightTests(unittest.TestCase):
    def test_the_day_runs_night_dawn_day_dusk_night(self) -> None:
        # 24 December in western Colorado: sunrise 7:33, sunset 16:58, UTC-7.
        looks = node("['T04:00', 'T07:30', 'T12:00', 'T17:00', 'T22:00'].map(t => { const l = at(`2026-12-24${t}:00-07:00`); return l.mix < 0.5 ? l.a : l.b; })")
        self.assertEqual(looks, ["night", "dawn", "day", "dusk", "night"])

    def test_the_light_never_jumps(self) -> None:
        # Weights of the four looks through a whole day, minute by minute.
        steps = node("""(() => { let last = null, worst = 0;
            for (let m = 0; m < 1440; m++) { const l = at(Date.UTC(2026, 5, 21, 0, m)); const w = {night: 0, dawn: 0, dusk: 0, day: 0}; w[l.a] += 1 - l.mix; w[l.b] += l.mix;
                if (last) for (const k in w) worst = Math.max(worst, Math.abs(w[k] - last[k])); last = w; }
            return worst; })()""")
        self.assertLess(steps, 0.05)

    def test_places_without_a_night_or_a_day_still_have_light(self) -> None:
        self.assertEqual(node("at('2026-06-21T00:00:00Z', 89, 0).day"), 1)
        self.assertEqual(node("at('2026-12-21T12:00:00Z', 89, 0).a"), "night")


class WeatherTests(unittest.TestCase):
    def test_every_condition_the_service_names_has_its_own_weather(self) -> None:
        body = SERVICE[SERVICE.index("export function describeWmoCode"):]
        categories = sorted(set(re.findall(r"category: '([a-z-]+)'", body[: body.index("\n}\n")])))
        self.assertEqual(len(categories), 9)
        kinds = node(f"{json.dumps(categories)}.map(M.kindOf)")
        self.assertEqual(len({json.dumps(k, sort_keys=True) for k in kinds}), 9)

    def test_only_pictures_a_pack_has_are_asked_for(self) -> None:
        for own in ("day", "dawn", "dusk", "night", "overcast"):
            for category in ("clear", "partly-cloudy", "overcast", "fog", "rain", "snow", "storm"):
                for hour in ("04", "07", "12", "17"):
                    pictures = node(f"develop('{own}', '{category}', at('2026-12-24T{hour}:15:00-07:00'), true).pictures")
                    self.assertLessEqual(set(pictures.values()), (LOOKS - {own}) | {"photo"}, (own, category, hour))

    def test_the_photo_itself_is_shown_in_the_light_it_was_taken_in(self) -> None:
        self.assertEqual(node("develop('day', 'clear', at('2026-12-24T12:00:00-07:00'), true).pictures"), {"light_a": "photo", "light_b": "photo"})
        self.assertEqual(node("develop('overcast', 'overcast', at('2026-12-24T12:00:00-07:00'), true).pictures.wet_day"), "photo")

    def test_not_adjusting_keeps_the_photo_and_the_effects(self) -> None:
        for category in ("rain", "snow", "storm"):
            scene = node(f"develop('dusk', '{category}', at('2026-12-24T03:00:00-07:00'), false)")
            self.assertEqual(set(scene["pictures"].values()), {"photo"})
            self.assertEqual([scene["develop"][k] for k in ("gloom", "clouds", "snowy", "dark")], [0, 0, 0, 0])
        self.assertGreater(node("M.weatherFor(meta('dusk'), develop('dusk', 'rain', at(0), false), settle('rain'), {wind: 1, density: 1, animate: true}, {prompt: 0, brightness: 1, zoom: 1}).weather.rain"), 0)

    def test_stars_need_a_clear_night(self) -> None:
        stars = lambda category, hour: node(
            f"(() => {{ const d = develop('day', '{category}', at('2026-12-24T{hour}:00:00-07:00'), true); return M.weatherFor(meta('day'), d, settle('{category}'), {{wind: 0, density: 1, animate: true}}, {{prompt: 0, brightness: 1, zoom: 1}}).weather.stars; }})()")
        self.assertEqual(stars("clear", "22"), 1)
        self.assertEqual(stars("clear", "12"), 0)
        self.assertEqual(stars("rain", "22"), 0)

    def test_rain_follows_the_wind(self) -> None:
        # Wind from the west pushes rain to the right, from the east to the left.
        self.assertGreater(node("M.windOf({windSpeed: 20, windUnit: 'kmh', windDirection: 270})"), 0)
        self.assertLess(node("M.windOf({windSpeed: 20, windUnit: 'mph', windDirection: 90})"), 0)
        self.assertEqual(node("M.windOf({windSpeed: 900, windUnit: 'kmh', windDirection: 270})"), 10)
        # A drop keeps this value while it falls, and p.y grows downwards.
        weather = (ROOT / "scene/weather.glsl").read_text()
        self.assertEqual(len(re.findall(r"- p\.y \* wind / 9\.0", weather)), 2)
        self.assertNotRegex(weather, r"\+ p\.y \* wind")

    def test_weather_eases_in_and_snow_settles_then_melts(self) -> None:
        run = "(() => { const m = new M.SceneMotion(); const go = (c, s) => { for (let i = 0; i < s * 60; i++) m.advance(1 / 60, M.kindOf(c)); return [m.ease.snow, m.settled]; }; return [go('snow', 0.1), go('snow', 60), go('clear', 10)]; })()"
        soon, later, after = node(run)
        self.assertLess(soon[0], 0.3)
        self.assertEqual(later, [1, 1])
        self.assertEqual(after, [0, 0])

    def test_a_screen_locked_in_the_snow_opens_on_white_land(self) -> None:
        settled = "(() => { const m = new M.SceneMotion(); m.advance(1 / 60, M.kindOf('%s')); if ('%s' !== 'snow') m.advance(1 / 60, M.kindOf('snow')); return m.settled; })()"
        self.assertGreaterEqual(node(settled % ("snow", "snow")), 0.5)
        self.assertLess(node(settled % ("clear", "clear")), 0.01)

    def test_clouds_take_the_colour_of_the_light_and_bring_no_day_with_them(self) -> None:
        by_hour = {hour: node(f"develop('day', 'partly-cloudy', at('2026-12-24T{hour}:00:00-07:00'), true)") for hour in ("12", "17", "22")}
        self.assertEqual({hour: scene["develop"]["clouds"] for hour, scene in by_hour.items()}, {"12": 1, "17": 1, "22": 1})
        self.assertGreater(by_hour["12"]["develop"]["sunlit"], 0.9)
        self.assertEqual([by_hour[h]["develop"]["sunlit"] for h in ("17", "22")], [0, 0])
        # The shadows of clouds need the sun.
        self.assertGreater(by_hour["12"]["shade"], 0.9)
        self.assertEqual(by_hour["22"]["shade"], 0)

    def test_a_sliver_of_sky_stays_still(self) -> None:
        drift = "M.weatherFor({...meta('day'), sky: %s}, develop('day', 'partly-cloudy', at('2026-12-24T12:00:00-07:00'), true), settle('partly-cloudy'), {wind: 4, density: 1, animate: true}, {prompt: 0, brightness: 1, zoom: 1}).weather.drift"
        self.assertGreater(node(drift % 0.3), 0)
        self.assertEqual(node(drift % 0.001), 0)

    def test_lightning_stays_below_the_safety_limit(self) -> None:
        # No more than three flashes in any second, over an hour of storm.
        flashes = node("""(() => { const m = new M.SceneMotion(), rises = []; let last = 0, up = false;
            for (let i = 0; i < 3600 * 60; i++) { m.advance(1 / 60, M.kindOf('storm')); const rise = m.flash > last + 0.1; if (rise && !up) rises.push(i / 60); up = rise; last = m.flash; }
            return [rises.length, Math.max(...rises.map(t => rises.filter(u => u >= t && u < t + 1).length))]; })()""")
        self.assertGreater(flashes[0], 300)
        self.assertLessEqual(flashes[1], 3)
        self.assertEqual(node("(() => { const m = new M.SceneMotion(); let most = 0; for (let i = 0; i < 36000; i++) { m.advance(1 / 60, M.kindOf('storm'), {lightning: false}); most = Math.max(most, m.flash); } return most; })()"), 0)


class ShaderTests(unittest.TestCase):
    def test_every_value_reaches_a_shader_that_knows_it(self) -> None:
        code = shaders()
        scene = node("(() => { const d = develop('day', 'snow', at('2026-12-24T12:00:00-07:00'), true); return [d.develop, M.weatherFor(meta('day'), d, settle('snow'), {wind: 1, density: 1, animate: true}, {prompt: 0, brightness: 1, zoom: 1})]; })()")
        # The rest come from the renderer and the controller.
        self.assertEqual(uniforms(code["DEVELOP"]), set(scene[0]) | {"aspect", "arrive"})
        self.assertEqual(uniforms(code["FOG"]), set(scene[1]["fog"]) | {"aspect", "shift"})
        self.assertEqual(uniforms(code["SKY"]), {"clouds", "cloudy_on", "gloom", "aspect"})
        self.assertEqual(uniforms(code["WEATHER"]), set(scene[1]["weather"]) | {"aspect", "shift", "px", "clock_on", "clock_y", "step_x", "step_y"})

    def test_every_picture_slot_is_a_sampler(self) -> None:
        samplers = re.search(r"uniform sampler2D ([^;]+);", shaders()["DEVELOP"]["declarations"]).group(1).split(", ")
        slots = re.findall(r"'([a-z_]+)'", re.search(r"DEVELOP_SLOTS = \[([^\]]+)\]", (ROOT / "sceneRenderer.js").read_text()).group(1))
        self.assertEqual(set(samplers), set(slots) | {"before", "maps", "noise"})


class PictureTests(unittest.TestCase):
    @staticmethod
    def pixels(path: Path) -> tuple:
        """Size and pixels of an 8-bit RGB PNG whose rows are stored as they are or by difference."""
        data, at, body = path.read_bytes(), 8, b""
        while at < len(data):
            length, kind = struct.unpack(">I4s", data[at:at + 8])
            chunk = data[at + 8:at + 8 + length]
            if kind == b"IHDR":
                width, height = struct.unpack(">II", chunk[:8])
            body += chunk if kind == b"IDAT" else b""
            at += 12 + length
        raw, above, rows = zlib.decompress(body), bytes(3 * width), []
        for y in range(height):
            line = raw[y * (3 * width + 1):][:3 * width + 1]
            assert line[0] in (0, 2)
            above = bytes((a + b) & 255 for a, b in zip(line[1:], above)) if line[0] else line[1:]
            rows.append(above)
        return width, height, rows

    def test_the_pictures_are_what_the_script_computes(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run([sys.executable, ROOT / "scripts/make-pictures.py", folder], check=True)
            for name in ("noise.png", "scene/plain.png"):
                self.assertEqual(self.pixels(Path(folder) / name), self.pixels(ROOT / name), name)

    def test_an_ordinary_wallpaper_has_land_but_no_sky(self) -> None:
        _, _, rows = self.pixels(ROOT / "scene/plain.png")
        self.assertEqual({red for row in rows for red in row[::3]}, {0})
        near = [row[1] for row in rows]
        self.assertEqual(near, sorted(near))
        self.assertGreater(near[0], 0)


class RendererTests(unittest.TestCase):
    def test_slow_changes_are_drawn_at_any_frame_rate(self) -> None:
        # Snow settles by less in one frame than is worth a redraw. It once never got one.
        source = re.sub(r"^import [^;]*;\n", "", (ROOT / "sceneRenderer.js").read_text(), flags=re.M).replace("export class", "class")
        script = f'''const scene = {json.dumps(shaders())}, part = name => scene[name.toUpperCase()];
            const drawn = {{}}, pipeline = new Proxy({{}}, {{get: () => () => -1}});
            const Cogl = {{PipelineFilter: {{}}, PipelineWrapMode: {{}}, Pipeline: {{new: () => pipeline}}}};
            const addPassNode = (...pass) => {{ drawn[pass.at(-1)] = (drawn[pass.at(-1)] ?? 0) + 1; }};
            const createTarget = (_c, width, height) => ({{width, height, texture: {{}}}}), makeSnippet = () => ({{}}), setFloat = () => {{}};
            {source}
            const r = new SceneRenderer(), textures = {{maps: {{}}, noise: {{}}}}, target = {{width: 8, height: 8, texture: {{}}}}, screen = {{}};
            // An ordinary wallpaper is redrawn when it was captured anew, and only then.
            const plain = new SceneRenderer(), still = {{plain: true, textures, develop: {{gloom: 0}}, fog: {{fog: 0, haze: 0, time: 0}}, weather: {{}}, shift: 0}};
            const redrawn = [true, false, false, true, false].map(captured => {{ plain.update(still); return plain.addPasses(null, screen, target, 8, 8, captured); }});
            for (const name in drawn) delete drawn[name];
            for (let i = 0; i <= 600; i++) {{
                r.update({{textures: {{...textures}}, develop: {{gloom: 1, settled: i / 60 / 80}}, fog: {{fog: 0, haze: 0, time: i / 60}}, weather: {{}}, shift: 0}});
                r.addPasses(null, screen, target, 8, 8);
            }}
            console.log(JSON.stringify([drawn, redrawn]));'''
        drawn, redrawn = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], text=True))
        self.assertGreater(drawn["LssScene develop"], 50)      # ten seconds of snowfall
        self.assertLess(drawn["LssScene develop"], 100)
        self.assertEqual(drawn["LssScene clouds"], 1)          # none of it in the sky
        self.assertEqual(redrawn, [True, False, False, True, False])


class HostTests(unittest.TestCase):
    """The ways a full-screen lock-screen effect can hurt its host."""

    def test_moving_weather_never_redraws_the_wallpaper_actor(self) -> None:
        source = "".join((ROOT / name).read_text() for name in ("atmosphere.js", "sceneRenderer.js"))
        self.assertNotIn("queue_redraw", source)

    def test_a_failure_in_the_weather_stays_in_the_weather(self) -> None:
        source = (ROOT / "atmosphere.js").read_text()
        for entry in ("sync() {\n        this._safely(", "dt => this._safely(", "const ready = () => this._safely(", "this._view = view;\n        this._safely("):
            self.assertIn(entry, source)

    def test_a_damaged_file_stops_only_what_draws_with_it(self) -> None:
        """The loader itself, with GLib's three calls answered by node."""
        source = (ROOT / "sceneShader.js").read_text().replace("import GLib from 'gi://GLib';", """import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const GLib = {UriFlags: {}, Uri: {resolve_relative: (base, name) => new URL(name, base).href},
    filename_from_uri: uri => [fileURLToPath(uri)], file_get_contents: path => [true, readFileSync(path)]};""")
        names = ["develop", "sky", "fog", "weather", "transition", "blur-down", "blur-up", "blur-out", "tables"]
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "loader.mjs").write_text(source)
            shutil.copytree(ROOT / "scene", Path(folder) / "scene")
            run = f"const {{part}} = await import('file://{folder}/loader.mjs'); console.log(JSON.stringify({json.dumps(names)}.filter(n => {{ try {{ return !part(n); }} catch {{ return true; }} }})))"
            broken = lambda: json.loads(subprocess.check_output(["node", "--input-type=module", "-e", run], text=True))
            self.assertEqual(broken(), [])
            (Path(folder) / "scene/weather.glsl").unlink()
            (Path(folder) / "scene/transition.glsl").write_text("uniform float half")
            (Path(folder) / "scene/scene.json").write_text("{")
            self.assertEqual(broken(), ["weather", "transition", "tables"])

    def test_a_new_wind_waits_for_a_dry_moment(self) -> None:
        held = node("""(() => { const m = settle('rain'), seen = [m.steady(2), m.steady(3)];
            for (let i = 0; i < 12000; i++) { m.advance(1 / 20, M.kindOf('rain'), {lightning: false}); seen.push(m.steady(3)); }
            const dry = settle('clear'); dry.steady(2);
            return [seen[0], seen[1], seen.at(-1), dry.steady(3)]; })()""")
        self.assertEqual(held, [2, 2, 3, 3])

    def test_index_entries_cannot_point_outside_the_library(self) -> None:
        self.assertIn("!/^[0-9a-f]+$/.test(entry.pack)", (ROOT / "sceneLibrary.js").read_text())


if __name__ == "__main__":
    unittest.main()
