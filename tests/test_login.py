"""The login screen package: its files agree with each other and with the lock
screen, the publisher gives away the picture and nothing else, and the service that
takes it lets nothing through that could hold up signing in."""
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import socket
import struct
import tempfile
import threading
import types
import unittest
from unittest import mock
import xml.etree.ElementTree as ET

try:
    from PIL import Image, ImageCms
    from gi.repository import GdkPixbuf, Gio, GLib  # noqa: F401
    import numpy  # noqa: F401
except ImportError:
    Image = None

ROOT = Path(__file__).resolve().parents[1]
LOGIN = ROOT / "login"
UUID = json.loads((LOGIN / "metadata.json").read_text())["uuid"]
SUITE = "/usr/share/gnome-shell/extensions/" + json.loads((ROOT / "metadata.json").read_text())["uuid"]
DATA = "/var/lib/lock-screen-suite-login"
SOCKET = "/run/lock-screen-suite-login.sock"
ME = f"{pwd.getpwuid(os.getuid()).pw_name}:{os.getuid()}\n"


def program(name):
    """A program of the package as a module."""
    loader = importlib.machinery.SourceFileLoader(Path(name).name.replace("-", "_"), str(LOGIN / name))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    with mock.patch("sys.dont_write_bytecode", True):
        loader.exec_module(module)
    return module


class LoginFilesTests(unittest.TestCase):
    def test_gdm_enables_the_extension_that_is_installed(self) -> None:
        self.assertIn(f"enabled-extensions=['{UUID}']", (LOGIN / "gdm/settings").read_text())
        install = (ROOT / "debian/lock-screen-suite-login.install").read_text()
        self.assertIn(f"usr/share/gdm/greeter/gnome-shell/extensions/{UUID}\n", install)
        self.assertEqual(["gdm"], json.loads((LOGIN / "metadata.json").read_text())["session-modes"])

    def test_every_file_of_the_lock_screen_it_uses_exists(self) -> None:
        for source in [*LOGIN.rglob("*.js"), LOGIN / "stylesheet.css"]:
            for name in re.findall(rf"{re.escape(SUITE)}/([\w./-]+)", source.read_text()):
                self.assertTrue((ROOT / name).is_file(), f"{source.name} uses {name}")

    def test_every_name_it_imports_from_the_lock_screen_exists(self) -> None:
        for source in LOGIN.rglob("*.js"):
            for names, module in re.findall(rf"\{{([^}}]*)\}} from 'file://{re.escape(SUITE)}/(\w+\.js)'", source.read_text()):
                exported = (ROOT / module).read_text()
                for name in filter(None, (part.strip() for part in names.split(","))):
                    self.assertRegex(exported, rf"export (async )?(const|let|class|function\*?) {name}\b", module)

    def test_the_two_packages_have_one_version(self) -> None:
        control = (ROOT / "debian/control").read_text()
        self.assertIn("gnome-shell-extension-lock-screen-suite (= ${binary:Version})", control)

    def test_every_path_is_the_same_everywhere(self) -> None:
        for path in ("login/appearance.js", "login/gdm/settings", "login/session/publish-wallpaper", "login/system/receive",
                     "login/lock-screen-suite-login-account", "debian/lock-screen-suite-login.postinst",
                     "debian/lock-screen-suite-login.postrm", "debian/lock-screen-suite-login.user.service",
                     "debian/lock-screen-suite-login@.service", "README.md"):
            self.assertIn(DATA, (ROOT / path).read_text(), path)
        for path in ("login/session/publish.js", "login/session/publish-wallpaper", "debian/lock-screen-suite-login.socket"):
            self.assertIn(SOCKET, (ROOT / path).read_text(), path)

    def test_the_light_is_that_of_a_region(self) -> None:
        publisher = (LOGIN / "session/publish.js").read_text()
        self.assertEqual(1, publisher.count("'weather-latitude', 'weather-longitude'"))
        self.assertIn("map(key => region(settings.get_double(key)))", publisher)

    def test_published_settings_exist_and_name_no_place(self) -> None:
        publisher = (LOGIN / "session/publish.js").read_text()
        keys = re.findall(r"'([a-z0-9-]+)'", publisher[publisher.index("const KEYS"):publisher.index("];")])
        schema = ET.parse(ROOT / "schemas/org.gnome.shell.extensions.lock-screen-suite.gschema.xml")
        self.assertLessEqual(set(keys), {key.get("name") for key in schema.getroot().iter("key")})
        self.assertFalse([key for key in keys if re.search("lat|long|location|payload|logo|wallpaper-monitor", key)])

    def test_nothing_reaches_the_network(self) -> None:
        for source in filter(Path.is_file, LOGIN.rglob("*")):
            self.assertNotRegex(source.read_text(), r"Soup|urllib|requests|AF_INET|InetSocket|NetworkAddress", source.name)


def jpeg(size=(8, 8)):
    """The header of a picture: all that is looked at."""
    return b"\xff\xd8\xff\xe0\0\4JF\xff\xc0" + struct.pack(">HBHHB", 11, 8, size[1], size[0], 1) + b"\1\x11\0\xff\xd9"


def avif(items=(b"av01",), size=(320, 180), more=b"", about=b""):
    def box(name, data):
        return struct.pack(">I", len(data) + 8) + name + data

    entries = b"".join(box(b"infe", b"\2\0\0\0" + struct.pack(">HH", n, 0) + item) for n, item in enumerate(items, 1))
    return box(b"ftyp", b"avif\0\0\0\0") + box(b"meta", about + entries + box(b"ispe", b"\0" * 4 + struct.pack(">II", *size))) + \
        box(b"mdat", b"picture") + more


META = {"format": 1, "kind": "landscape", "own": "day", "sky": .5, "near": .2, "horizon": .5, "air": {"day": [.5, .5, .6]}}


class ReceiveTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.module = program("system/receive")
        self.module.HOME = self.home
        self.choose(ME)

    def choose(self, account):
        (self.home / "account").write_text(account)

    def send(self, files, listed=None):
        """What the service answers to these files."""
        ours, theirs = socket.socketpair()
        ours.settimeout(10)
        with ours, theirs, mock.patch("sys.stderr"):
            server = threading.Thread(target=self.module.main, args=(theirs,))
            server.start()
            head = json.dumps([[name, len(data)] for name, data in files.items()] if listed is None else listed).encode() + b"\n"
            ours.sendall(head + b"".join(files.values()))
            ours.shutdown(socket.SHUT_WR)
            server.join(10)
            return ours.makefile().readline().strip()

    def pictures(self, **changes):
        scene = {"format": 1, "prepared": True, "monitors": {
            "320x180+0+0": {"picture": f"picture-{'a' * 16}.jpg", "style": "zoom", "pack": "abc1"}}}
        files = {f"picture-{'a' * 16}.jpg": jpeg(), "abc1/night.avif": avif(), "abc1/meta.json": json.dumps(META).encode(),
                 "scene.json": json.dumps(scene).encode(), "background.jpg": jpeg(), "made-of.json": b'{"rendering": 1}'}
        files.update({name.replace("_", ".", 1): data for name, data in changes.items()})
        return files

    def kept(self):
        return sorted(str(path.relative_to(self.home)) for path in self.home.rglob("*") if path.is_file() and path.name != ".lock")

    ALL = ["account", "background.jpg", "made-of.json", "scene/packs/abc1/meta.json", "scene/packs/abc1/night.avif",
           f"scene/picture-{'a' * 16}.jpg", "scene/scene.json"]

    def test_it_keeps_what_belongs_together(self) -> None:
        self.assertEqual("ok", self.send(self.pictures()))
        self.assertEqual(self.ALL, self.kept())
        self.assertEqual("ok", self.send({"clock.json": b'{"display": {}}'}))
        self.assertEqual(sorted([*self.ALL, "clock.json"]), self.kept())
        # The next set replaces this one, and leaves the clock alone.
        self.assertEqual("ok", self.send({"background.jpg": jpeg(), "made-of.json": b"{}"}))
        self.assertEqual(["account", "background.jpg", "clock.json", "made-of.json"], self.kept())
        self.assertEqual("ok", self.send({"made-of.json": b"{}"}))
        self.assertEqual(["account", "clock.json", "made-of.json"], self.kept())
        self.assertEqual([], list((self.home / "scene/packs").iterdir()))

    def test_only_the_chosen_account_is_served(self) -> None:
        self.send(self.pictures())
        # Somebody else, and the number of a deleted account that was given out again.
        for account in (f"root:{os.getuid() + 1}\n", f"somebody:{os.getuid()}\n"):
            self.choose(account)
            self.assertIn("another account", self.send({"clock.json": b"{}"}))
        (self.home / "account").unlink()
        self.assertIn("another account", self.send({"clock.json": b"{}"}))
        self.assertNotIn("clock.json", self.kept())

    def test_a_choice_that_changes_during_the_message_counts(self) -> None:
        with mock.patch.object(self.module, "chosen", side_effect=[True, False]):
            self.assertIn("another account", self.send({"clock.json": b"{}"}))
        self.assertEqual(["account"], self.kept())

    def test_nobody_else_can_hold_the_lock(self) -> None:
        self.send({"clock.json": b"{}"})
        self.assertEqual(0o600, (self.home / ".lock").stat().st_mode & 0o777)

    def test_an_interrupted_clean_up_is_not_called_complete(self) -> None:
        self.send(self.pictures())
        with mock.patch.object(self.module.os, "listdir", side_effect=OSError("unreadable")), \
                mock.patch.object(self.module.os, "scandir", side_effect=OSError("unreadable")), self.assertRaises(OSError):
            self.module.keep({"made-of.json": b"{}"})
        self.assertNotIn("made-of.json", self.kept())
        self.assertEqual("ok", self.send({"made-of.json": b"{}"}))
        self.assertEqual(["account", "made-of.json"], self.kept())

    def test_unusable_looks_do_not_hold_up_a_new_picture(self) -> None:
        whole = self.pictures()
        no_meta = {name: data for name, data in whole.items() if name != "abc1/meta.json"}
        many = {f"{pack}/{look}.avif": avif(size=(6000, 6000)) for pack in ("abc1", "abc2") for look in self.module.LOOKS}
        for case, files in {"strange": {**whole, "abc1/meta.json": json.dumps({**META, "sky": 7}).encode()},
                            "nested": {**whole, "abc1/meta.json": b"[" * 9000}, "missing": no_meta,
                            "too many": {**whole, **many, "abc2/meta.json": whole["abc1/meta.json"]},
                            "huge": {**whole, "abc1/night.avif": avif(size=(30000, 30000))},
                            "broken": {**whole, "abc1/night.avif": b"x"}}.items():
            with self.subTest(case):
                self.assertEqual("ok", self.send(files))
                scene = json.loads((self.home / "scene/scene.json").read_text())
                self.assertIsNone(scene["monitors"]["320x180+0+0"]["pack"])
                self.assertEqual([name for name in self.ALL if "/packs/" not in name], self.kept())
        # A set without a description does not use up the room of the others.
        self.assertEqual("ok", self.send({**whole, **{name: data for name, data in many.items() if name.startswith("abc2")},
                                          **{f"abc3/{look}.avif": avif(size=(6000, 6000)) for look in self.module.LOOKS}}))
        self.assertEqual(self.ALL, self.kept())

    def test_nothing_else_gets_in(self) -> None:
        whole = self.pictures()
        views = json.loads(whole["scene.json"])
        wrong = {
            "outside": {"../clock.json": b"{}", "made-of.json": b"{}"},
            "another name": {**whole, "notes.txt": b"x"},
            "the list of accounts": {**whole, "account": b"0\n"},
            "clock and pictures": {**whole, "clock.json": b"{}"},
            "no picture": {**whole, "background.jpg": b"\x89PNG\r\n\x1a\n" + bytes(40)},
            "half a picture": {**whole, "background.jpg": jpeg()[:9]},
            "huge picture": {**whole, "background.jpg": jpeg((30000, 30000))},
            "long picture": {**whole, "background.jpg": jpeg((40000, 10))},
            "unknown style": {**whole, "scene.json": json.dumps(views).replace("zoom", "url(x)").encode()},
            "missing picture": {**whole, "scene.json": json.dumps(views).replace("aaaaaaaa", "bbbbbbbb").encode()},
            "no JSON": {"clock.json": b"{"}, "no object": {"clock.json": b"[1]"}, "long text": {"clock.json": b" " * 20000},
        }
        for case, files in wrong.items():
            with self.subTest(case):
                self.assertNotEqual("ok", self.send(files))
                self.assertEqual(["account"], self.kept())
        for listed in ([["clock.json", 9]], [["clock.json", -1]], [["clock.json", True]], [["clock.json", 2]] * 2, {}, [], 7, [[7, 7]]):
            with self.subTest(listed):
                self.assertNotEqual("ok", self.send({"clock.json": b"{}"}, listed=listed))
        self.assertEqual(["account"], self.kept())

    def test_only_what_is_known_of_a_photo_is_kept(self) -> None:
        meta = {**META, "source": "/home/alice/SECRET.jpg", "air": {**META["air"], "SECRET": [0, 0, 0]}}
        self.assertEqual("ok", self.send({**self.pictures(), "abc1/meta.json": json.dumps(meta).encode()}))
        self.assertEqual(META, json.loads((self.home / "scene/packs/abc1/meta.json").read_text()))


@unittest.skipIf(Image is None, "needs python3-pil, python3-numpy and python3-gi")
class PublishWallpaperTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.out, self.library = self.root / "out", self.root / "data/living-wallpaper"
        self.out.mkdir()
        (self.out / "account").write_text(ME)
        self.pack = self.library / "packs/abc1"
        self.pack.mkdir(parents=True)
        self.receive, self.module = program("system/receive"), program("session/publish-wallpaper")
        self.receive.HOME, self.module.MADE_OF = self.out, self.out / "made-of.json"
        self.module.SOCKET = str(self.root / "sock")
        server = socket.create_server(self.module.SOCKET, family=socket.AF_UNIX)
        self.addCleanup(server.close)

        def serve():
            while True:
                try:
                    connection = server.accept()[0]
                except OSError:
                    return
                with connection:
                    self.receive.main(connection)

        threading.Thread(target=serve, daemon=True).start()
        self.settings = {
            self.module.LOCK_SCREEN: {"wallpaper-blur-radius": 20, "wallpaper-dim-percent": 35,
                                      **{f"wallpaper-monitor-{n}": "" for n in (1, 2, 3, 4)}},
            self.module.DESKTOP: {"picture-uri": "", "picture-uri-dark": "", "picture-options": "zoom"},
            self.module.INTERFACE: {"color-scheme": "default"},
        }
        self.screens = [self.module.Monitor(0, 0, 320, 180)]
        self.photo = self.picture("photo.jpg", "red")
        for name in ("photo.avif", "maps.avif", "night.avif"):
            (self.pack / name).write_bytes(avif())
        (self.pack / "meta.json").write_text(json.dumps(META))
        self.prepare(self.photo)
        self.show(self.photo)

    def picture(self, name, colour, size=(320, 180)):
        path = self.root / name
        path.parent.mkdir(exist_ok=True)
        exif = Image.Exif()
        exif[0x010F] = "SECRETCAMERA"
        Image.new("RGB", size, colour).save(path, exif=exif)
        return path

    def prepare(self, photo):
        info = photo.stat()
        (self.library / "index.json").write_text(json.dumps({"format": 1, "photos": {
            str(photo): {"pack": "abc1", "size": info.st_size, "mtime": int(info.st_mtime)}}}))

    def show(self, picture, style="zoom"):
        self.settings[self.module.DESKTOP].update({"picture-uri": picture.as_uri(), "picture-options": style})

    def publish(self):
        class Settings(dict):
            get_string = get_int = dict.__getitem__

            def get_value(self, key):
                return types.SimpleNamespace(unpack=lambda: self[key])

        find = lambda schema: Settings(self.settings[schema]) if schema in self.settings else None
        with mock.patch.object(self.module, "monitors", lambda: self.screens), \
                mock.patch.object(self.module, "settings", find), \
                mock.patch.object(self.module.GLib, "get_user_data_dir", lambda: str(self.root / "data")), \
                mock.patch("sys.stderr"):
            self.code = self.module.main()
        path = self.out / "scene/scene.json"
        return json.loads(path.read_text()) if path.exists() else None

    def files(self):
        return sorted(str(path.relative_to(self.out)) for path in self.out.rglob("*") if path.is_file() and path.name != ".lock")

    def shown(self, view):
        return Image.open(self.out / "scene" / view["picture"]).convert("RGB")

    def test_a_prepared_photo_goes_with_its_looks(self) -> None:
        scene = self.publish()
        view = scene["monitors"]["320x180+0+0"]
        self.assertEqual((0, "zoom", True), (self.code, view["style"], scene["prepared"]))
        self.assertRegex(view["pack"], "^[0-9a-f]{16}$")
        self.assertEqual(["account", "background.jpg", "made-of.json", *(f"scene/packs/{view['pack']}/{name}" for name in (
            "maps.avif", "meta.json", "night.avif", "photo.avif")), f"scene/{view['picture']}", "scene/scene.json"], self.files())

    def test_only_the_picture_leaves_the_home_folder(self) -> None:
        private = self.root / "private"
        private.write_text("SECRET")
        (self.pack / "day.avif").symlink_to(private)
        (self.pack / "notes.txt").write_text("SECRET")
        (self.pack / "meta.json").write_text(json.dumps({**META, "source": "SECRET"}))
        # Looks of more than a picture are drawn anew.
        # Its first bytes "mdat" are in a name, not where the picture begins.
        profile = avif(about=bytes(3) + b"\x0cnamemdat" + bytes(3) + b"\x12colrprofSECRET")
        self.assertEqual(avif(), self.module.only_picture(self.pack / "night.avif"))
        for name, data in (("dawn", avif((b"av01", b"Exif"), more=b"SECRET")), ("dusk", avif(more=b"\0\0\0\x0ffreeSECRET")),
                           ("snow", profile)):
            (self.pack / f"{name}.avif").write_bytes(data)
        with mock.patch.object(self.module, "decode", lambda path: Image.new("RGB", (32, 18)) if str(path).endswith(".avif") else Image.open(path)):
            self.publish()
        self.assertEqual(0, self.code)
        self.assertEqual(4 + 3 + 4 + 1, len(self.files()))
        self.assertIn(b"SECRETCAMERA", self.photo.read_bytes())
        for name in self.files():
            data = (self.out / name).read_bytes()
            self.assertNotIn(b"SECRET", data, name)
            self.assertNotIn(str(self.root).encode(), data, name)

    def test_a_colour_profile_is_applied_and_left_out(self) -> None:
        swapped = ImageCms.ImageCmsProfile(ImageCms.createProfile("XYZ")).tobytes()
        srgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        for profile in (srgb, swapped, b"SECRET"):
            Image.new("RGB", (320, 180), "red").save(self.photo, icc_profile=profile)
            self.show(self.photo)
            picture = Image.open(self.out / "scene" / self.publish()["monitors"]["320x180+0+0"]["picture"])
            self.assertNotIn("icc_profile", picture.info)
            self.assertTrue(all(abs(a - b) < 6 for a, b in zip(picture.getpixel((9, 9)), (255, 0, 0))), picture.getpixel((9, 9)))

    def test_what_is_beside_the_screen_stays_private(self) -> None:
        wide = Image.new("RGB", (480, 180), "blue")
        wide.paste("red", (80, 0, 400, 180))
        wide.save(self.root / "wide.png")
        self.show(self.root / "wide.png")
        self.screens = [self.module.Monitor(0, 0, 320, 180), self.module.Monitor(320, 0, 180, 180)]
        whole, narrow = (self.shown(view) for view in self.publish()["monitors"].values())
        self.assertEqual(((320, 180), (180, 180)), (whole.size, narrow.size))
        self.assertTrue(all(abs(a - b) < 6 for x in (1, 318) for a, b in zip(whole.getpixel((x, 90)), (255, 0, 0))))
        self.show(self.root / "wide.png", "centered")
        self.screens = [self.module.Monitor(0, 0, 320, 180), self.module.Monitor(320, 0, 160, 90, 1, 2)]
        self.assertEqual([(320, 180)] * 2, [self.shown(view).size for view in self.publish()["monitors"].values()])

    def test_a_huge_picture_is_made_smaller(self) -> None:
        with mock.patch.object(self.module, "MOST_PIXELS", 10000):
            view = self.publish()["monitors"]["320x180+0+0"]
        self.assertEqual((0, (133, 75)), (self.code, self.shown(view).size))

    def test_transparent_parts_show_nothing(self) -> None:
        clear = self.root / "clear.png"
        Image.new("RGBA", (320, 180), (255, 0, 0, 0)).save(clear)
        self.show(clear)
        view = self.publish()["monitors"]["320x180+0+0"]
        self.assertEqual((0, 0, 0), self.shown(view).getpixel((9, 9)))

    def test_a_changed_photo_is_no_longer_the_prepared_one(self) -> None:
        self.publish()
        self.picture("photo.jpg", "blue", (640, 360))
        scene = self.publish()
        self.assertIsNone(scene["monitors"]["320x180+0+0"]["pack"])
        self.assertEqual([], list((self.out / "scene/packs").iterdir()))
        self.assertEqual(1, len(list((self.out / "scene").glob("picture-*"))))

    def test_wallpaper_suite_puts_a_photo_on_each_monitor(self) -> None:
        self.screens = [self.module.Monitor(0, 0, 320, 180), self.module.Monitor(320, 0, 320, 180)]
        self.settings[self.module.WALLPAPERS] = {"monitor-assignments": {"320x180+320+0": str(self.photo)}, "monitor-modes": {}}
        whole = self.picture("wallpaper-suite/whole.jpg", "green", (640, 180))
        self.show(whole, "spanned")
        packs = [bool(view["pack"]) for view in self.publish()["monitors"].values()]
        self.assertEqual([False, True], packs)
        # Its list says nothing about a picture that somebody has chosen since.
        self.show(self.picture("other.jpg", "green", (640, 180)), "spanned")
        self.assertEqual([None, None], [view["pack"] for view in self.publish()["monitors"].values()])

    def test_dark_style_has_its_own_wallpaper(self) -> None:
        light = self.publish()["monitors"]["320x180+0+0"]
        self.settings[self.module.DESKTOP]["picture-uri-dark"] = self.picture("dark.jpg", "navy").as_uri()
        self.settings[self.module.INTERFACE]["color-scheme"] = "prefer-dark"
        dark = self.publish()["monitors"]["320x180+0+0"]
        self.assertEqual((True, None), (bool(light["pack"]), dark["pack"]))
        self.assertNotEqual(light["picture"], dark["picture"])

    def test_an_own_picture_for_a_monitor_wins(self) -> None:
        self.screens = [self.module.Monitor(0, 0, 320, 180), self.module.Monitor(320, 0, 180, 320)]
        self.settings[self.module.LOCK_SCREEN]["wallpaper-monitor-2"] = self.picture("mine.jpg", "blue", (180, 320)).as_uri()
        views = self.publish()["monitors"]
        self.assertNotEqual(views["320x180+0+0"]["picture"], views["180x320+320+0"]["picture"])
        whole = Image.open(self.out / "background.jpg").convert("RGB")
        self.assertEqual((500, 320), whole.size)
        # Darkened by the lock screen's 35 per cent, and no colour runs across the edge.
        for x, wanted in ((318, (166, 0, 0)), (322, (0, 0, 166))):
            self.assertTrue(all(abs(a - b) < 6 for a, b in zip(whole.getpixel((x, 90)), wanted)), whole.getpixel((x, 90)))

    def test_what_another_picture_covers_stays_private(self) -> None:
        self.screens = [self.module.Monitor(0, 0, 320, 180), self.module.Monitor(320, 0, 320, 180)]
        whole = Image.new("RGB", (640, 180), "red")
        whole.paste("green", (320, 0, 640, 180))
        whole.save(self.root / "whole.png")
        self.show(self.root / "whole.png", "spanned")
        self.settings[self.module.LOCK_SCREEN]["wallpaper-monitor-1"] = self.picture("mine.jpg", "blue").as_uri()
        views = self.publish()["monitors"]
        self.assertEqual(["zoom", "zoom"], [view["style"] for view in views.values()])
        for view, wanted in zip(views.values(), ((0, 0, 255), (0, 128, 0))):
            picture = self.shown(view)
            self.assertEqual((320, 180), picture.size)
            for x in (2, 317):
                self.assertTrue(all(abs(a - b) < 6 for a, b in zip(picture.getpixel((x, 90)), wanted)), picture.getpixel((x, 90)))

    def test_without_a_picture_nothing_older_stays(self) -> None:
        for style, gone in (("none", False), ("zoom", True)):
            self.show(self.photo)
            self.publish()
            self.show(self.root / "gone.jpg" if gone else self.photo, style)
            self.assertIsNone(self.publish())
            self.assertEqual(["account", "made-of.json"], self.files())

    def test_looks_that_cannot_be_read_do_not_hold_up_the_picture(self) -> None:
        with mock.patch.object(self.module, "only_picture", side_effect=OSError("gone")):
            view = self.publish()["monitors"]["320x180+0+0"]
        self.assertEqual((1, None), (self.code, view["pack"]))
        self.assertIsNotNone(self.publish()["monitors"]["320x180+0+0"]["pack"])
        self.assertEqual(0, self.code)
        for meta in ("", "{", "null", "[]", "[" * 90000, json.dumps({**META, "kind": "other"}), None):
            (self.pack / "meta.json").unlink(missing_ok=True) if meta is None else (self.pack / "meta.json").write_text(meta)
            view = self.publish()["monitors"]["320x180+0+0"]
            self.assertEqual((0, None), (self.code, view["pack"]), meta)
        (self.pack / "meta.json").write_text(json.dumps({**META, "more": "x" * 20000}))
        self.assertIsNone(self.publish()["monitors"]["320x180+0+0"]["pack"])
        self.assertEqual(1, self.code)

    def test_what_is_refused_leaves_nothing_older(self) -> None:
        self.publish()
        self.show(self.picture("other.jpg", "blue"))
        with mock.patch.object(self.receive, "measured", side_effect=ValueError("no picture")):
            self.assertIsNone(self.publish())
        self.assertEqual((1, ["account", "made-of.json"]), (self.code, self.files()))
        self.assertIsNotNone(self.publish())

    def test_a_refusal_before_the_end_counts_too(self) -> None:
        self.publish()
        noise = Image.effect_noise((1920, 1080), 90).convert("RGB")
        noise.save(self.root / "noise.png")
        self.show(self.root / "noise.png")
        self.screens = [self.module.Monitor(0, 0, 1920, 1080)]
        # More than the socket holds, so the sender is still writing when the answer comes.
        with mock.patch.object(self.receive, "MOST_PICTURE", 1000):
            self.assertIsNone(self.publish())
        self.assertEqual((1, ["account", "made-of.json"]), (self.code, self.files()))
        self.assertGreater((self.out / "scene" / self.publish()["monitors"]["1920x1080+0+0"]["picture"]).stat().st_size, 1 << 20)

    def test_an_index_that_makes_no_sense_leaves_nothing_older(self) -> None:
        self.publish()
        (self.library / "index.json").write_text(json.dumps({"photos": {str(self.photo): "abc1"}}))
        self.assertIsNone(self.publish())
        self.assertEqual(["account", "made-of.json"], self.files())

    def test_one_part_can_fail_alone_and_is_tried_again(self) -> None:
        with mock.patch.object(self.module.Wallpapers, "scene", side_effect=OSError("gone"), __name__="scene"):
            self.assertIsNone(self.publish())
        self.assertEqual((1, ["account", "background.jpg", "made-of.json"]), (self.code, self.files()))
        self.assertIsNotNone(self.publish())
        self.assertEqual(0, self.code)

    def test_a_refused_hand_over_is_a_failure(self) -> None:
        (self.out / "account").write_text("somebody:1\n")
        self.assertIsNone(self.publish())
        self.assertEqual((1, ["account"]), (self.code, self.files()))

    def test_the_same_wallpaper_is_not_drawn_again(self) -> None:
        first = self.publish()
        with mock.patch.object(self.module, "load", side_effect=AssertionError("drawn again")):
            self.publish()
        self.assertEqual(0, self.code)
        # Looks of the same name and length can still be others.
        (self.pack / "night.avif").write_bytes(avif().replace(b"picture", b"another"))
        packs = [scene["monitors"]["320x180+0+0"]["pack"] for scene in (first, self.publish())]
        self.assertNotEqual(*packs)
        self.assertEqual([packs[1]], [path.name for path in (self.out / "scene/packs").iterdir()])


if __name__ == "__main__":
    unittest.main()
