"""The clock after an update from a version that only had the digital one."""
import json
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / "extension.js").read_text()
KEEP = SOURCE[SOURCE.index("const DIGITAL_ONLY"):SOURCE.index("export default")]


def after(settings: dict) -> dict:
    script = f"""{KEEP}
const set = {json.dumps(settings)};
keepStyledClock({{get_user_value: key => set[key] ?? null, set_string: (key, value) => (set[key] = value)}});
console.log(JSON.stringify(set));"""
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], text=True))


class ClockUpgradeTests(unittest.TestCase):
    def test_a_styled_digital_clock_stays(self) -> None:
        for key in ("clock-24h", "clock-font-weight", "clock-color", "clock-letter-spacing"):
            self.assertEqual(after({key: "set"})["clock-face"], "digital", key)

    def test_an_untouched_clock_becomes_the_new_one(self) -> None:
        self.assertEqual(after({}), {})
        self.assertEqual(after({"clock-font-size": 120}), {"clock-font-size": 120})

    def test_a_chosen_face_is_left_alone(self) -> None:
        chosen = {"clock-face": "orbit", "clock-letter-spacing": -2}
        self.assertEqual(after(chosen), chosen)

    def test_the_keys_exist(self) -> None:
        schema = next((ROOT / "schemas").glob("*.xml")).read_text()
        for key in re.findall(r"'(clock-[a-z0-9-]+)'", KEEP):
            self.assertIn(f'<key name="{key}"', schema)


if __name__ == "__main__":
    unittest.main()
