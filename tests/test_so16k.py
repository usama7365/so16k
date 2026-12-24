import contextlib
import io
import json
import os
import struct
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import so16k


def elf(align=16384, machine=183, relro=None, bits=64):
    """The smallest file with the headers a loader reads."""
    segments = [(1, 5, 0, 0x4000, align), (1, 6, 0x10000, 0x9000, align)]
    if relro:
        segments.append((0x6474E552, 4, 0x10000, relro, 1))
    ident = b"\x7fELF" + bytes([2 if bits == 64 else 1, 1, 1]) + bytes(9)
    if bits == 64:
        head = ident + struct.pack("<HHIQQQIHHHHHH", 3, machine, 1, 0, 64, 0, 0, 64, 56,
                                   len(segments), 0, 0, 0)
        body = b"".join(struct.pack("<IIQQQQQQ", kind, flags, 0, vaddr, vaddr, size, size, a)
                        for kind, flags, vaddr, size, a in segments)
    else:
        head = ident + struct.pack("<HHIIIIIHHHHHH", 3, machine, 1, 0, 52, 0, 0, 52, 32,
                                   len(segments), 0, 0, 0)
        body = b"".join(struct.pack("<IIIIIIII", kind, 0, vaddr, vaddr, size, size, flags, a)
                        for kind, flags, vaddr, size, a in segments)
    return head + body


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(data)


class Judge(unittest.TestCase):
    def status(self, data, offset=None):
        return so16k.judge("lib.so", data, "", offset).status

    def test_alignment(self):
        self.assertEqual(self.status(elf(4096)), "fail")
        self.assertEqual(self.status(elf(16384)), "ok")
        self.assertEqual(self.status(elf(65536)), "ok")
        self.assertEqual(self.status(elf(4096, machine=62)), "fail")

    def test_32_bit_is_not_affected(self):
        report = so16k.judge("lib.so", elf(4096, machine=40, bits=32), "")
        self.assertEqual((report.status, report.abi), ("skip", "armeabi-v7a"))

    def test_relro(self):
        self.assertEqual(self.status(elf(relro=0x5000)), "warn")
        self.assertEqual(self.status(elf(relro=0x8000)), "ok")
        self.assertEqual(self.status(elf(relro=0x9000)), "ok")  # nothing writable follows

    def test_zip_offset(self):
        self.assertEqual(self.status(elf(), 4096), "fail")
        self.assertEqual(self.status(elf(), 32768), "ok")

    def test_garbage(self):
        for data in (b"", b"text", b"\x7fELF", elf()[:80]):
            self.assertEqual(self.status(data), "skip")


class Files(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = folder.name

    def cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = so16k.main(list(args))
        return code, out.getvalue()

    def apk(self, name, files, compression=zipfile.ZIP_DEFLATED):
        path = os.path.join(self.root, name)
        with zipfile.ZipFile(path, "w", compression) as archive:
            for inner, data in files.items():
                archive.writestr(inner, data)
        return path

    def test_apk_packaging(self):
        files = {"lib/arm64-v8a/liba.so": elf()}
        self.assertEqual(self.cli(self.apk("deflated.apk", files))[0], 0)
        stored = self.apk("stored.apk", files, zipfile.ZIP_STORED)
        code, out = self.cli(stored)
        self.assertEqual(code, 1)
        self.assertIn("not 16 KB aligned inside the APK", out)
        # The same layout in a bundle is fine: bundletool repackages it.
        self.assertEqual(self.cli(self.apk("app.aab", files, zipfile.ZIP_STORED))[0], 0)

    def test_blame_npm_and_gradle(self):
        app = self.apk("app.apk", {"lib/arm64-v8a/libnpm.so": elf(4096),
                                   "lib/arm64-v8a/libgradle.so": elf(4096),
                                   "lib/arm64-v8a/libmystery.so": elf(4096)})
        package = os.path.join(self.root, "node_modules", "@scope", "native")
        write(os.path.join(package, "package.json"), b'{"name":"@scope/native","version":"1.2.0"}')
        write(os.path.join(package, "android", "libs", "arm64-v8a", "libnpm.so"), elf(4096))
        aar = self.apk("lib.aar", {"jni/arm64-v8a/libgradle.so": elf(4096)})
        gradle = os.path.join(self.root, "caches", "files-2.1", "com.acme", "lib", "3.1", "abc123")
        with open(aar, "rb") as handle:
            write(os.path.join(gradle, "lib-3.1.aar"), handle.read())
        code, out = self.cli(app, "--json", "--blame", os.path.join(self.root, "node_modules"),
                             "--blame", os.path.join(self.root, "caches"))
        self.assertEqual(code, 1)
        owners = {r["path"].split("/")[-1]: r["owner"] for r in json.loads(out)["libraries"]}
        self.assertEqual(owners, {"libnpm.so": "@scope/native@1.2.0",
                                  "libgradle.so": "com.acme:lib:3.1", "libmystery.so": ""})

    def test_nothing_to_check(self):
        self.assertEqual(self.cli(self.root)[0], 2)
        self.assertEqual(self.cli(os.path.join(self.root, "absent.apk"))[0], 2)


if __name__ == "__main__":
    unittest.main()
