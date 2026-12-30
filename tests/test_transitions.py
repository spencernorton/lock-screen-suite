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
        self.assertAlmostEqual(s1["avatarScale"], 1.0)
        self.assertAlmostEqual(s1["avatarTranslationY"], 0.0)
        self.assertEqual(s1["nameOpacity"], 255)
        self.assertEqual(s1["inputOpacity"], 255)
        self.assertAlmostEqual(s1["inputTranslationY"], 0.0)
        self.assertGreater(s1["backdropBlurDelta"], s5["backdropBlurDelta"])
        self.assertGreater(s1["backdropScale"], s5["backdropScale"])

    def test_portrait_moves_through_the_transition_without_a_jump_or_bounce(self) -> None:
        # Sample at 120 Hz with the default speed and a 156 px center offset.
        frames = run_node('''(() => {
            const n = Math.round(M.BASE_DURATIONS.promptOpen * 0.12);
            return Array.from({length: n + 1}, (_, i) =>
                M.promptTransitionState(i / n, 1, {avatarStartScale: 0.5, avatarDeltaY: 156}));
        })()''')
        self.assertEqual(frames[0]["avatarTranslationY"], 156)
        self.assertEqual(frames[-1]["avatarTranslationY"], 0)
        steps = []
        for previous, frame in zip(frames, frames[1:]):
            steps.append(previous["avatarTranslationY"] - frame["avatarTranslationY"])
            self.assertGreaterEqual(frame["avatarScale"], previous["avatarScale"])
            self.assertGreaterEqual(frame["backdropBlurDelta"], previous["backdropBlurDelta"])
            self.assertEqual(frame["avatarOpacity"] + frame["badgeOpacity"], 255)
            if frame["clockOpacity"]:
                # Date bottom at 174, portrait center at 104 + remaining offset.
                top = 104 + frame["avatarTranslationY"] - 104 * frame["avatarScale"]
                self.assertGreater(top, 174 + frame["clockTranslationY"])
            self.assertLessEqual(frame["inputOpacity"], frame["nameOpacity"])
        self.assertGreaterEqual(min(steps), 0)
        self.assertLess(max(steps), 10)
        self.assertGreater(sum(step > 1 for step in steps), len(steps) / 2)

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



    def test_all_nine_styles_cover_three_monitors_smoothly_at_120hz(self) -> None:
        styles = run_node("M.UNLOCK_STYLES")
        expected = ["dive", "glide", "unfold", "horizon", "bloom", "cascade", "reveal", "fade", "slide"]
        self.assertEqual(styles, expected)
        for style in expected:
            self.assertIn(f'value="{style}"', SCHEMA)
            self.assertIn(f"'{style}'", PREFS)

        # Simulate a 3x 3840x2160 layout with center primary (index 1).
        js_expr = (
            "(() => {"
            " const monitors = ["
            "  {x: 0, y: 0, width: 3840, height: 2160},"
            "  {x: 3840, y: 0, width: 3840, height: 2160},"
            "  {x: 7680, y: 0, width: 3840, height: 2160},"
            " ];"
            " const metas = M.monitorLayoutMetrics(monitors, 1);"
            " const out = {metas, styles: {}};"
            " for (const style of M.UNLOCK_STYLES) {"
            "  const dur = M.styleDuration(style);"
            "  const steps = Math.max(24, Math.round(dur * 0.12));"
            "  const perMon = metas.map(meta => {"
            "   const frames = Array.from({length: steps + 1}, (_, i) =>"
            "    M.monitorTransitionState(i / steps, style, meta));"
            "   let maxScaleStep = 0, maxPitchStep = 0, maxYawStep = 0, moved = false;"
            "   for (let i = 1; i < frames.length; i++) {"
            "    const a = frames[i - 1], b = frames[i];"
            "    maxScaleStep = Math.max(maxScaleStep, Math.abs(b.scale - a.scale));"
            "    maxPitchStep = Math.max(maxPitchStep, Math.abs(b.pitchDeg - a.pitchDeg));"
            "    maxYawStep = Math.max(maxYawStep, Math.abs(b.yawDeg - a.yawDeg));"
            "    if (Math.abs(b.scale - 1) > 0.005 || Math.abs(b.pitchDeg) > 1 ||"
            "        Math.abs(b.yawDeg) > 1 || (b.planeOpacity > 0.05 && b.planeOpacity < 0.95) ||"
            "        (b.maskMode > 0 && b.maskEdgeGlow > 0.05)) moved = true;"
            "   }"
            "   return {start: frames[0], mid: frames[Math.floor(frames.length / 2)],"
            "           end: frames[frames.length - 1], maxScaleStep, maxPitchStep, maxYawStep, moved};"
            "  });"
            "  out.styles[style] = {dur, perMon};"
            " }"
            " return out;"
            "})()"
        )
        result = run_node(js_expr)

        metas = result["metas"]
        self.assertEqual([m["side"] for m in metas], [-1, 0, 1])
        self.assertEqual([m["isPrimary"] for m in metas], [False, True, False])
        self.assertAlmostEqual(metas[1]["primaryCenterNorm"], 0.5)

        for style in expected:
            entry = result["styles"][style]
            self.assertGreaterEqual(entry["dur"], 300)
            self.assertLessEqual(entry["dur"], 1000)
            for idx, mon in enumerate(entry["perMon"]):
                s0 = mon["start"]
                s1 = mon["end"]
                self.assertEqual(s0["planeOpacity"], 0.0, f"{style} mon {idx} exposed at t=0")
                self.assertAlmostEqual(s1["scale"], 1.0, places=5, msg=f"{style} mon {idx} scale")
                self.assertAlmostEqual(s1["offsetX"], 0.0, places=5, msg=f"{style} mon {idx} offsetX")
                self.assertAlmostEqual(s1["offsetY"], 0.0, places=5, msg=f"{style} mon {idx} offsetY")
                self.assertAlmostEqual(s1["pitchDeg"], 0.0, places=5, msg=f"{style} mon {idx} pitch")
                self.assertAlmostEqual(s1["yawDeg"], 0.0, places=5, msg=f"{style} mon {idx} yaw")
                self.assertAlmostEqual(s1["cornerRadius"], 0.0, places=5, msg=f"{style} mon {idx} corner")
                self.assertAlmostEqual(s1["planeOpacity"], 1.0, places=5, msg=f"{style} mon {idx} opacity")
                self.assertAlmostEqual(s1["sheenStrength"], 0.0, places=5, msg=f"{style} mon {idx} sheen")
                self.assertAlmostEqual(s1["maskEdgeGlow"], 0.0, places=5, msg=f"{style} mon {idx} glow")
                self.assertTrue(mon["moved"], f"{style} mon {idx} did not animate")
                self.assertLess(mon["maxScaleStep"], 0.04, f"{style} mon {idx} scale jump")
                self.assertLess(mon["maxPitchStep"], 2.5, f"{style} mon {idx} pitch jump")
                self.assertLess(mon["maxYawStep"], 2.5, f"{style} mon {idx} yaw jump")

            if style in ("dive", "glide", "unfold"):
                left_mid = entry["perMon"][0]["mid"]
                right_mid = entry["perMon"][2]["mid"]
                self.assertAlmostEqual(left_mid["yawDeg"], -right_mid["yawDeg"], places=4)
                self.assertAlmostEqual(left_mid["offsetX"], -right_mid["offsetX"], places=4)
                self.assertGreater(abs(left_mid["yawDeg"]), 1.0, f"{style} side yaw too small")

    def test_multi_monitor_geometries_and_portrait_bloom(self) -> None:
        js_expr = (
            "(() => {"
            " const layouts = {"
            "  portrait: {monitors: [{x: 0, y: 0, width: 2160, height: 3840}], primary: 0},"
            "  tallPortrait: {monitors: [{x: 0, y: 0, width: 1080, height: 3840}], primary: 0},"
            "  ultrawide: {monitors: [{x: 0, y: 0, width: 5120, height: 1440}], primary: 0},"
            "  dualLeft: {monitors: [{x: 0, y: 0, width: 2560, height: 1440}, {x: 2560, y: 0, width: 1440, height: 2560}], primary: 0},"
            "  triLeft: {monitors: [{x: 0, y: 0, width: 3840, height: 2160}, {x: 3840, y: 0, width: 3840, height: 2160}, {x: 7680, y: 0, width: 3840, height: 2160}], primary: 0},"
            "  triRight: {monitors: [{x: 0, y: 0, width: 3840, height: 2160}, {x: 3840, y: 0, width: 3840, height: 2160}, {x: 7680, y: 0, width: 3840, height: 2160}], primary: 2},"
            "  quad: {monitors: [{x: 0, y: 0, width: 1920, height: 1080}, {x: 1920, y: 0, width: 1920, height: 1080}, {x: 3840, y: 0, width: 1920, height: 1080}, {x: 5760, y: 0, width: 1920, height: 1080}], primary: 1},"
            " };"
            " const out = {};"
            " for (const [name, cfg] of Object.entries(layouts)) {"
            "  const metas = M.monitorLayoutMetrics(cfg.monitors, cfg.primary);"
            "  const bloomEnds = metas.map(m => M.monitorTransitionState(1, 'bloom', m));"
            "  const allZero = M.UNLOCK_STYLES.every(s => metas.every(m => M.monitorTransitionState(0, s, m).planeOpacity === 0));"
            "  const allOne = M.UNLOCK_STYLES.every(s => metas.every(m => {"
            "   const e = M.monitorTransitionState(1, s, m);"
            "   return Math.abs(e.scale - 1) < 1e-6 && Math.abs(e.offsetX) < 1e-6 &&"
            "    Math.abs(e.offsetY) < 1e-6 && Math.abs(e.pitchDeg) < 1e-6 &&"
            "    Math.abs(e.yawDeg) < 1e-6 && Math.abs(e.cornerRadius) < 1e-6 &&"
            "    Math.abs(e.planeOpacity - 1) < 1e-6 && Math.abs(e.sheenStrength) < 1e-6 &&"
            "    Math.abs(e.maskEdgeGlow) < 1e-6;"
            "  }));"
            "  out[name] = {metas, bloomEnds, allZero, allOne};"
            " }"
            " return out;"
            "})()"
        )
        res = run_node(js_expr)
        for name, entry in res.items():
            self.assertTrue(entry["allZero"], f"{name}: non-zero planeOpacity at t=0")
            self.assertTrue(entry["allOne"], f"{name}: non-identity state at t=1")
            for idx, (meta, bloom) in enumerate(zip(entry["metas"], entry["bloomEnds"])):
                aspect = max(meta["aspect"], 0.25)
                corner_dist = 0.5 * (1.0 + (1.0 / aspect) ** 2) ** 0.5
                self.assertGreaterEqual(
                    bloom["maskParamA"] - bloom["maskParamB"],
                    corner_dist - 1e-6,
                    f"{name} mon {idx} aspect={aspect:.3f} bloom leaves dark corners",
                )
        self.assertAlmostEqual(res["triLeft"]["metas"][0]["primaryCenterNorm"], 1.0 / 6.0, places=4)
        self.assertAlmostEqual(res["triRight"]["metas"][2]["primaryCenterNorm"], 5.0 / 6.0, places=4)

    def test_safe_fallback_and_auth_prompt_cleanup_contracts(self) -> None:
        effect_src = (ROOT / "desktopEffect.js").read_text()
        self.assertNotIn("usesFlight", TRANSITIONS)
        self.assertIn("_unenhanceAuthPrompt", TRANSITIONS)
        self.assertIn("_allowActorFallback", effect_src)
        self.assertEqual(effect_src.count("new Clutter.ActorNode(actor, -1)"), 1)

if __name__ == "__main__":
    unittest.main()
