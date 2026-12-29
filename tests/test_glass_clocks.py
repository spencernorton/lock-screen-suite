"""Geometry, local solar time and both flight curves without a running Shell."""
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]


def evaluate(expression):
    script = (
        f"import * as dial from '{(ROOT / 'dialMath.js').as_uri()}';\n"
        f"import * as motion from '{(ROOT / 'transitionMath.js').as_uri()}';\n"
        f"console.log(JSON.stringify({expression}));\n"
    )
    return json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", script], text=True))


class DialTests(unittest.TestCase):
    def test_subsecond_sweep_and_rollover(self):
        before, after = evaluate("""[new Date(2026, 2, 23, 11, 59, 59, 990),
            new Date(2026, 2, 23, 12, 0, 0, 0)].map(dial.dialAngles)""")
        self.assertAlmostEqual(before['second'], 359.94)
        self.assertAlmostEqual(before['minute'], 359.999)
        self.assertAlmostEqual(before['hour'], 359.99991666667)
        self.assertEqual(after, dict(hour=0, minute=0, second=0))

    def test_solar_time_local_fallback_and_midnight(self):
        dawn, noon, evening, night, midnight = evaluate("""
            [6, 12, 18, 23.99, 24].map(h =>
                dial.sunlight(new Date(2026, 2, 23, h, (h % 1) * 60)))""")
        self.assertEqual(dawn['rotation'], -41)
        self.assertEqual(noon['rotation'], 0)
        self.assertEqual(evening['rotation'], 41)
        self.assertGreater(noon['opacity'], evening['opacity'])
        self.assertLess(night['opacity'], dawn['opacity'])
        self.assertLess(abs(night['rotation'] - midnight['rotation']), 0.25)

    def test_current_sun_changes_with_coordinates_and_season(self):
        west, east, polar_day, polar_night = evaluate("""(() => {
            const now = new Date('2026-06-21T12:00:00Z');
            return [dial.sunlight(now, 0, -65), dial.sunlight(now, 0, 65),
                dial.sunlight(now, 83, 0),
                dial.sunlight(new Date('2026-12-21T12:00:00Z'), 83, 0)];
        })()""")
        self.assertLess(west['rotation'], -30)
        self.assertGreater(east['rotation'], 30)
        self.assertGreater(polar_day['opacity'], polar_night['opacity'])
        self.assertEqual(polar_night['opacity'], 38)

    def test_dial_clearance_and_vertical_placement(self):
        self.assertEqual(evaluate("dial.dialSpacing(2160)"), dict(dateGap=54, portraitGap=151))
        self.assertEqual(evaluate("dial.dialSpacing(800)"), dict(dateGap=20, portraitGap=56))
        self.assertEqual(evaluate("dial.clusterTop(2160, 717)"), 566)
        self.assertEqual(evaluate("dial.clusterTop(800, 640)"), 64)
        self.assertEqual(evaluate("dial.clusterTop(800, 760)"), 20)

    def test_viewport_limits_and_size(self):
        small, mid, large = evaluate("""
            [32,112,320].map(s => dial.dialSize(3840, 2160, s, 460))""")
        self.assertEqual(mid, 315)
        self.assertEqual(evaluate("dial.dialSize(1920, 1080, 112, 245)"), 157)
        self.assertLess(small, mid)
        self.assertLess(mid, large)
        self.assertLessEqual(large + 460, 2160 * 0.68 + 1)
        self.assertLessEqual(evaluate("dial.dialSize(500, 900, 320, 10)"), 420)


class FlightTests(unittest.TestCase):
    def test_curves_at_120hz(self):
        for style, ms in [('dive', 880), ('glide', 640)]:
            frames = evaluate(f"""(() => {{
                const n = Math.ceil({ms} * 0.12);
                return Array.from({{length: n + 1}}, (_, i) =>
                    motion.flightState(i / n, '{style}'));
            }})()""")
            self.assertEqual(frames[0]['promptOpacity'], 255)
            self.assertEqual(frames[0]['opacity'], 0)
            self.assertEqual(frames[0]['shieldOpacity'], 255)
            self.assertEqual(frames[len(frames) // 2]['sideOpacity'], 255)
            self.assertEqual(frames[-1]['sideOpacity'], 0)
            self.assertLess(frames[0]['scale'], 0.6)
            self.assertEqual(frames[-1]['promptOpacity'], 0)
            self.assertEqual(frames[-1]['opacity'], 255)
            self.assertEqual(frames[-1]['shieldOpacity'], 0)
            self.assertEqual(frames[-1]['scale'], 1)
            for key in ['pitch', 'offset', 'haze']:
                self.assertEqual(frames[-1][key], 0)
            for prev, current in zip(frames, frames[1:]):
                for key in ['pitch', 'offset', 'promptOpacity', 'shieldOpacity', 'sideOpacity']:
                    self.assertLessEqual(current[key], prev[key])
                self.assertGreaterEqual(current['scale'], prev['scale'])
                self.assertLess(current['scale'] - prev['scale'], 0.015)
                if current['shieldOpacity'] != 255:
                    self.assertEqual(current['opacity'], 255)
                    self.assertEqual(current['pitch'], 0)
            duration = 'unlock' + style.capitalize()
            self.assertEqual(evaluate(f"motion.BASE_DURATIONS.{duration}"), ms)
            self.assertEqual(evaluate(f"motion.scaleDuration({ms}, 'smooth', false)"), 0)

    def test_clones_are_scoped_to_desktop_deactivation(self):
        controller = (ROOT / 'transitions.js').read_text()
        flight = (ROOT / 'desktopFlight.js').read_text()
        self.assertEqual(controller.count('startFlight('), 1)
        deactivation = controller[controller.index('    _continueDeactivate(shield, animate) {'):]
        self.assertLess(deactivation.index('shield._isGreeter'), deactivation.index('startFlight('))
        self.assertLess(deactivation.index('!animOn'), deactivation.index('startFlight('))
        self.assertNotIn('Screenshot', flight)
        self.assertNotIn('source: Main.uiGroup', flight)
        self.assertIn('viewport.destroy()', flight)
        self.assertIn('this._flight?.cancel()', deactivation)
