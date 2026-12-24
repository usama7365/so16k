"""so16k: find Android native libraries that break on 16 KB pages, and who ships them."""
from __future__ import annotations

import argparse
import io
import json
import os
import re
import struct
import sys
import zipfile
from typing import Dict, Iterator, List, NamedTuple, Optional, Tuple

__version__ = "0.1.0"
PAGE = 16384
MACHINES = {183: "arm64-v8a", 62: "x86_64", 40: "armeabi-v7a", 3: "x86", 243: "riscv64"}
ARCHIVES = (".apk", ".aab", ".aar", ".apks", ".xapk", ".jar")
PT_LOAD, PT_GNU_RELRO, PF_W = 1, 0x6474E552, 2


class NotElf(ValueError):
    pass


class Elf(NamedTuple):
    abi: str
    is64: bool
    load_align: int  # smallest alignment among LOAD segments
    relro_ok: bool


class Report(NamedTuple):
    path: str
    abi: str
    status: str  # "ok", "fail", "warn" or "skip"
    detail: str
    owner: str


def read_elf(data: bytes) -> Elf:
    if data[:4] != b"\x7fELF" or len(data) < 52:
        raise NotElf("not an ELF file")
    is64, order = data[4] == 2, "<" if data[5] == 1 else ">"
    try:
        machine = struct.unpack_from(order + "H", data, 18)[0]
        if is64:
            offset = struct.unpack_from(order + "Q", data, 32)[0]
            size, count = struct.unpack_from(order + "HH", data, 54)
        else:
            offset = struct.unpack_from(order + "I", data, 28)[0]
            size, count = struct.unpack_from(order + "HH", data, 42)
        loads, relro = [], []
        for i in range(count):
            at = offset + i * size
            if is64:
                kind, flags, _, vaddr, _, _, memsz, align = struct.unpack_from(
                    order + "IIQQQQQQ", data, at)
            else:
                kind, _, vaddr, _, _, memsz, flags, align = struct.unpack_from(
                    order + "IIIIIIII", data, at)
            if kind == PT_LOAD:
                loads.append((vaddr, memsz, flags, align))
            elif kind == PT_GNU_RELRO:
                relro.append((vaddr, memsz))
    except struct.error:
        raise NotElf("truncated ELF file") from None
    if not loads:
        raise NotElf("ELF file without LOAD segments")
    # RELRO only has to end on a page boundary when writable data follows it in its segment.
    relro_ok = all(
        (start + size) % PAGE == 0
        for start, size in relro
        for vaddr, memsz, flags, _ in loads
        if flags & PF_W and vaddr <= start < vaddr + memsz and start + size < vaddr + memsz
    )
    return Elf(MACHINES.get(machine, "machine-%d" % machine), is64,
               min(a for _, _, _, a in loads), relro_ok)


def judge(path: str, data: bytes, owner: str, zip_offset: Optional[int] = None) -> Report:
    try:
        elf = read_elf(data)
    except NotElf as error:
        return Report(path, "?", "skip", str(error), owner)
    if not elf.is64:
        return Report(path, elf.abi, "skip", "32-bit, not affected", owner)
    if elf.load_align < PAGE:
        return Report(path, elf.abi, "fail",
                      "LOAD segments aligned to %d KB" % (elf.load_align // 1024)
                      if elf.load_align >= 1024 else
                      "LOAD segments aligned to %d bytes" % elf.load_align, owner)
    if zip_offset is not None and zip_offset % PAGE:
        return Report(path, elf.abi, "fail",
                      "stored uncompressed but not 16 KB aligned inside the APK", owner)
    if not elf.relro_ok:
        return Report(path, elf.abi, "warn", "RELRO does not end on a 16 KB boundary", owner)
    return Report(path, elf.abi, "ok", "", owner)


def _data_offset(handle, info: zipfile.ZipInfo) -> int:
    handle.seek(info.header_offset + 26)
    name, extra = struct.unpack("<HH", handle.read(4))
    return info.header_offset + 30 + name + extra


def scan_archive(source, label: str, owner: str) -> Iterator[Report]:
    try:
        archive = zipfile.ZipFile(source)
    except (zipfile.BadZipFile, OSError) as error:
        yield Report(label, "?", "skip", "cannot open: %s" % error, owner)
        return
    with archive:
        for info in archive.infolist():
            inner = label + "!/" + info.filename
            lower = info.filename.lower()
            if lower.endswith(".so"):
                offset = None
                # Only an APK is mapped as is; an AAB or AAR is repackaged first.
                if label.lower().endswith(".apk") and info.compress_type == zipfile.ZIP_STORED:
                    offset = _data_offset(archive.fp, info)
                yield judge(inner, archive.read(info), owner, offset)
            elif lower.endswith((".apk", ".aar")):
                yield from scan_archive(io.BytesIO(archive.read(info)), inner, owner)


_GRADLE = re.compile(r"files-2\.1/([^/]+)/([^/]+)/([^/]+)/[0-9a-f]+/")


def owner_of(path: str, cache: Dict[str, str]) -> str:
    """The npm package or Gradle module a file on disk belongs to."""
    path = os.path.abspath(path)
    gradle = _GRADLE.search(path.replace("\\", "/"))
    if gradle:
        return ":".join(gradle.groups())
    folder, visited, found = os.path.dirname(path), [], ""
    while "node_modules" in folder.replace("\\", "/").split("/"):
        if folder in cache:
            found = cache[folder]
            break
        visited.append(folder)
        try:
            with open(os.path.join(folder, "package.json"), encoding="utf-8-sig") as handle:
                package = json.load(handle)
            if package.get("name") and package.get("version"):
                found = "%s@%s" % (package["name"], package["version"])
                break
        except (OSError, ValueError, AttributeError):
            pass
        folder = os.path.dirname(folder)
    for item in visited:
        cache[item] = found
    return found


def scan(path: str) -> Iterator[Report]:
    if os.path.isfile(path):
        files = iter([path])
    else:
        files = (os.path.join(root, name) for root, _, names in os.walk(path)
                 for name in sorted(names))
    cache: Dict[str, str] = {}
    for file in files:
        lower = file.lower()
        if lower.endswith(".so"):
            with open(file, "rb") as handle:
                yield judge(file, handle.read(), owner_of(file, cache))
        elif lower.endswith(ARCHIVES) or file == path:
            yield from scan_archive(file, file, owner_of(file, cache))


def _key(path: str) -> Tuple[str, str]:
    parts = re.split(r"[/\\]|!/", path)
    return (parts[-1], parts[-2] if len(parts) > 1 else "")


def blame(reports: List[Report], sources: List[str]) -> List[Report]:
    """Name the package behind each bad library in an app by finding the same file on disk."""
    wanted = {_key(r.path) for r in reports if r.status in ("fail", "warn")}
    owners: Dict[Tuple[str, str], List[str]] = {}
    for source in sources:
        for candidate in scan(source):
            key = _key(candidate.path)
            if key in wanted and candidate.owner and candidate.status in ("fail", "warn"):
                names = owners.setdefault(key, [])
                if candidate.owner not in names:
                    names.append(candidate.owner)
    return [r._replace(owner=", ".join(owners.get(_key(r.path), []))) if not r.owner else r
            for r in reports]


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="so16k",
        description="Check Android native libraries for 16 KB page size support.",
        epilog="Exit codes: 0 all compatible, 1 incompatible libraries found, 2 nothing to check.",
    )
    parser.add_argument("paths", nargs="+", metavar="path",
                        help=".apk, .aab, .aar, .so, or a directory such as node_modules")
    parser.add_argument("--blame", action="append", default=[], metavar="DIR",
                        help="search DIR (node_modules, ~/.gradle/caches) for the package that "
                             "ships each bad library; repeatable")
    parser.add_argument("--all", action="store_true", help="list compatible libraries too")
    parser.add_argument("--json", action="store_true", help="print machine-readable output")
    parser.add_argument("--version", action="version", version="%(prog)s " + __version__)
    args = parser.parse_args(argv)
    for path in args.paths + args.blame:
        if not os.path.exists(path):
            print("so16k: no such file or directory: %s" % path, file=sys.stderr)
            return 2
    reports = [r for path in args.paths for r in scan(path)]
    if args.blame:
        reports = blame(reports, args.blame)
    count = {s: sum(r.status == s for r in reports) for s in ("ok", "fail", "warn", "skip")}
    if args.json:
        print(json.dumps({"summary": count, "libraries": [r._asdict() for r in reports]}, indent=2))
    else:
        shown = [r for r in reports if args.all or r.status in ("fail", "warn")]
        groups: Dict[str, List[Report]] = {}
        for report in shown:
            groups.setdefault(report.owner, []).append(report)
        for owner, items in sorted(groups.items()):
            print(owner or "(unknown package)")
            for r in items:
                print("  %-4s %-11s %s%s" % (r.status.upper(), r.abi, r.path,
                                             "\n       " + r.detail if r.detail else ""))
        print("%s%d incompatible, %d warnings, %d ok, %d skipped" % (
            "\n" if shown else "", count["fail"], count["warn"], count["ok"], count["skip"]))
    if not reports:
        print("so16k: no native libraries found", file=sys.stderr)
        return 2
    return int(count["fail"] > 0)


if __name__ == "__main__":
    sys.exit(main())
