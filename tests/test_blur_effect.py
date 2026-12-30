import json
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
BLUR_PLAN = ROOT / "blurPlan.js"
BLUR_EFFECT = "".join(path.read_text() for path in [
    ROOT / "blurEffect.js", ROOT / "gpuPass.js", *sorted((ROOT / "scene").glob("blur-*.glsl"))])
LOCK_SCREEN = (ROOT / "lockScreen.js").read_text()


def run_plan(radius, width=3840, height=2160):
    script = (
        f"import {{computeKawasePlan, upsampleFilterScale}} from '{BLUR_PLAN.as_uri()}';\n"
        f"const p = computeKawasePlan({radius}, {width}, {height});\n"
        f"console.log(JSON.stringify({{...p, topScale: upsampleFilterScale(Math.max(0, p.passes - 1), p.passes, p.blend)}}));\n"
    )
    out = subprocess.check_output(
        ["node", "--input-type=module", "-e", script], text=True
    )
    return json.loads(out)


class BlurEffectTests(unittest.TestCase):
    def test_zero_radius_disables_blur_passes(self) -> None:
        p0 = run_plan(0)
        self.assertEqual((p0["passes"], p0["blend"]), (0, 0))
        pn = run_plan(-5)
        self.assertEqual((pn["passes"], pn["blend"]), (0, 0))

    def test_plan_ramps_smoothly_and_monotonically_across_slider_range(self) -> None:
        prev_score = -1.0
        for radius in (1, 4, 8, 12, 20, 32, 43, 60, 80):
            plan = run_plan(radius, 3840, 2160)
            self.assertGreaterEqual(plan["passes"], 1)
            self.assertLessEqual(plan["passes"], 6)
            self.assertGreaterEqual(plan["blend"], 0.0)
            self.assertLessEqual(plan["blend"], 1.0)
            self.assertGreaterEqual(plan["topScale"], 0.65)
            self.assertLessEqual(plan["topScale"], 1.0)
            score = plan["passes"] + plan["blend"]
            self.assertGreaterEqual(score, prev_score, f"radius={radius} regressed: {plan}")
            prev_score = score

    def test_4k_medium_and_high_radii_use_multi_octave_pyramid(self) -> None:
        p20 = run_plan(20, 3840, 2160)
        p43 = run_plan(43, 3840, 2160)
        p80 = run_plan(80, 3840, 2160)
        self.assertGreaterEqual(p20["passes"], 3)
        self.assertGreaterEqual(p43["passes"], 4)
        self.assertGreaterEqual(p80["passes"], 5)

    def test_small_surface_clamps_passes_safely(self) -> None:
        plan = run_plan(80, 32, 32)
        self.assertLessEqual(plan["passes"], 3)

    def test_high_bit_depth_pyramid_and_tpdf_dithering(self) -> None:
        self.assertIn("RGBA_FP_16161616_PRE", BLUR_EFFECT)
        self.assertIn("RGBA_16161616_PRE", BLUR_EFFECT)
        self.assertIn("new_with_size", BLUR_EFFECT)
        self.assertIn("_pyramidValid", BLUR_EFFECT)
        self.assertIn("_pyramidLevelsBuilt", BLUR_EFFECT)
        self.assertIn("float tpdf =", BLUR_EFFECT)
        self.assertIn("sum * 0.0625", BLUR_EFFECT)
        self.assertIn("e * 0.125", BLUR_EFFECT)

    def test_lock_screen_installs_and_restores_smooth_blur(self) -> None:
        self.assertIn("createLockBlurEffect", LOCK_SCREEN)
        self.assertIn("_lssReplacedBlur", LOCK_SCREEN)
        self.assertIn("new Shell.BlurEffect({name: 'blur'})", LOCK_SCREEN)
        self.assertIn("vfunc_set_actor", BLUR_EFFECT)
        self.assertIn("_releaseTargets", BLUR_EFFECT)
        self.assertIn("Cogl.PipelineWrapMode.CLAMP_TO_EDGE", BLUR_EFFECT)
        self.assertIn("Cogl.PipelineFilter.LINEAR", BLUR_EFFECT)


if __name__ == "__main__":
    unittest.main()
