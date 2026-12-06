import json
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
MATH_JS = ROOT / "transitionMath.js"
TRANSITIONS = (ROOT / "transitions.js").read_text()
LOCK_SCREEN = (ROOT / "lockScreen.js").read_text()
SCHEMA = (ROOT / "schemas/org.gnome.shell.extensions.lock-screen-suite.gschema.xml").read_text()
PREFS = (ROOT / "prefs.js").read_text()


def run_node(expr: str):
    script = (
        f"import * as M from '{MATH_JS.as_uri()}';\n"
        f"console.log(JSON.stringify({expr}));\n"
    )
    out = subprocess.check_output(
        ["node", "--input-type=module", "-e", script], text=True
    )
    return json.loads(out)


class TransitionMathTests(unittest.TestCase):
    def test_prompt_endpoints_and_monotonic_blur_focus(self) -> None:
        s0 = run_node("M.promptTransitionState(0, 1, {backdropFocus: true, heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 160})")
        s35 = run_node("M.promptTransitionState(0.35, 1, {backdropFocus: true, heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 160})")
        s5 = run_node("M.promptTransitionState(0.5, 1, {backdropFocus: true, heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 160})")
        s1 = run_node("M.promptTransitionState(1, 1, {backdropFocus: true, heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 160})")

        self.assertFalse(s0["promptVisible"])
        self.assertTrue(s0["clockVisible"])
        self.assertEqual(s0["clockOpacity"], 255)
        self.assertEqual(s0["badgeOpacity"], 255)
        self.assertEqual(s0["promptOpacity"], 0)
        self.assertEqual(s0["backdropBlurDelta"], 0)
        self.assertAlmostEqual(s0["backdropScale"], 1.0)

        # Clock must be completely cleared by p=0.35 before the username or
        # password pill enter so digits never collide with the profile view.
        self.assertEqual(s35["clockOpacity"], 0)
        self.assertEqual(s35["badgeOpacity"], 0)
        self.assertEqual(s35["avatarOpacity"], 255)
        self.assertEqual(s35["inputOpacity"], 0)

        self.assertTrue(s5["promptVisible"])
        self.assertGreater(s5["backdropBlurDelta"], 0)
        self.assertGreater(s5["backdropScale"], 1.0)
        self.assertGreater(s5["nameOpacity"], 0)
        self.assertGreater(s5["avatarScale"], 0.45)

        self.assertTrue(s1["promptVisible"])
        self.assertFalse(s1["clockVisible"])
        self.assertEqual(s1["clockOpacity"], 0)
        self.assertEqual(s1["promptOpacity"], 255)
        self.assertAlmostEqual(s1["promptScale"], 1.0)
        self.assertAlmostEqual(s1["promptTranslationY"], 0.0)
        self.assertAlmostEqual(s1["avatarScale"], 1.0)
        self.assertAlmostEqual(s1["avatarTranslationY"], 0.0)
        self.assertEqual(s1["nameOpacity"], 255)
        self.assertEqual(s1["inputOpacity"], 255)
        self.assertAlmostEqual(s1["inputScaleX"], 1.0)
        self.assertAlmostEqual(s1["inputScaleY"], 1.0)
        self.assertAlmostEqual(s1["inputTranslationY"], 0.0)
        self.assertGreater(s1["backdropBlurDelta"], s5["backdropBlurDelta"])
        self.assertGreater(s1["backdropScale"], s5["backdropScale"])

    def test_hero_avatar_handoff_has_no_double_avatar(self) -> None:
        s0 = run_node("M.promptTransitionState(0, 1, {heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 140})")
        s_tiny = run_node("M.promptTransitionState(0.002, 1, {heroAvatar: true, avatarStartScale: 0.45, avatarDeltaY: 140})")
        self.assertEqual(s0["badgeOpacity"], 255)
        self.assertEqual(s0["avatarOpacity"], 0)
        self.assertEqual(s_tiny["badgeOpacity"], 0)
        self.assertEqual(s_tiny["avatarOpacity"], 255)
        self.assertAlmostEqual(s_tiny["avatarScale"], 0.45, places=1)
        self.assertAlmostEqual(s_tiny["avatarTranslationY"], 140.0, delta=3.0)

    def test_clock_only_mode_still_clears_clock_before_input(self) -> None:
        s35 = run_node("M.promptTransitionState(0.35, 1, {heroAvatar: false})")
        s1 = run_node("M.promptTransitionState(1, 1, {heroAvatar: false})")
        self.assertEqual(s35["clockOpacity"], 0)
        self.assertEqual(s35["badgeOpacity"], 0)
        self.assertGreater(s35["avatarOpacity"], 0)
        self.assertEqual(s1["avatarOpacity"], 255)
        self.assertAlmostEqual(s1["avatarScale"], 1.0)
        self.assertAlmostEqual(s1["avatarTranslationY"], 0.0)

    def test_backdrop_focus_can_be_disabled(self) -> None:
        s1 = run_node("M.promptTransitionState(1, 1, {backdropFocus: false})")
        self.assertEqual(s1["backdropBlurDelta"], 0)
        self.assertEqual(s1["backdropDimDelta"], 0)
        self.assertAlmostEqual(s1["backdropScale"], 1.0)

    def test_speed_and_reduced_motion_durations(self) -> None:
        snappy = run_node("M.scaleDuration(440, 'snappy', true)")
        smooth = run_node("M.scaleDuration(440, 'smooth', true)")
        relaxed = run_node("M.scaleDuration(440, 'relaxed', true)")
        reduced = run_node("M.scaleDuration(440, 'smooth', false)")
        self.assertLess(snappy, smooth)
        self.assertLess(smooth, relaxed)
        self.assertEqual(reduced, 0)

    def test_damped_shake_settles_to_zero(self) -> None:
        frames = run_node("M.dampedShakeKeyframes(13, 'smooth', true)")
        self.assertGreaterEqual(len(frames), 4)
        self.assertEqual(frames[-1]["offsetPx"], 0)
        mags = [abs(f["offsetPx"]) for f in frames]
        self.assertEqual(mags, sorted(mags, reverse=True))
        reduced = run_node("M.dampedShakeKeyframes(13, 'smooth', false)")
        self.assertEqual(reduced, [{"offsetPx": 0, "durationMs": 0}])

    def test_schema_prefs_notifications_and_prototype_restoration(self) -> None:
        for key in (
            "unlock-animation-style",
            "animation-speed",
            "prompt-backdrop-focus",
            "lock-screen-avatar",
            "hide-notifications",
        ):
            self.assertIn(f'name="{key}"', SCHEMA)
            self.assertIn(f"'{key}'", PREFS)
        self.assertIn("enable_animations", TRANSITIONS)
        self.assertIn("bannerBlocked = true", TRANSITIONS)
        self.assertIn("_releaseBannerBlockImmediate", TRANSITIONS)
        self.assertIn("_unpatchNotificationsBox", TRANSITIONS)
        self.assertIn("dialogProto._showPrompt = this._origShowPrompt", TRANSITIONS)
        self.assertIn("dialogProto._showClock = this._origShowClock", TRANSITIONS)
        self.assertIn("dialogProto._setTransitionProgress = this._origSetTransitionProgress", TRANSITIONS)
        self.assertIn("this._shieldProto._continueDeactivate = this._origContinueDeactivate", TRANSITIONS)
        self.assertIn("this._shieldProto._resetLockScreen = this._origResetLockScreen", TRANSITIONS)
        # Ensure live dialogs tear down before this._transitions is nulled in disable().
        disable_body = LOCK_SCREEN[LOCK_SCREEN.index("disable() {"):]
        teardown_pos = disable_body.index("this._teardownDialog(dialog)")
        null_pos = disable_body.index("this._transitions = null;")
        self.assertLess(teardown_pos, null_pos)


if __name__ == "__main__":
    unittest.main()
