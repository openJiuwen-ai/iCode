# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Build pure-Python or self-contained platform wheels for ``icode-computer-use``.

When ``--bundle-helper`` is passed, embeds the compiled native ``icode-cua-helper`` binary
into ``icode_computer_use/bin/`` inside a platform-tagged wheel (``py3-none-<platform>``)
with updated ``WHEEL`` metadata and SHA-256 ``RECORD`` entries so end users can install a
single wheel with zero Rust toolchain or post-install setup.

Scope (v1): auto-derives wheel platform tags for native Windows targets only; cross-compiled or
non-Windows builds require an explicit single matching ``--platform-tag`` (multi-platform/universal
wheel synthesis and automatic macOS min-OS binary probing are intentionally out of scope).
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import os
import platform
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parent
DEFAULT_HELPER_NAME = "icode-cua-helper.exe" if sys.platform == "win32" else "icode-cua-helper"


def detect_wheel_platform_tag() -> str:
    """Return the PEP 425 platform tag for the current OS and CPU architecture."""
    machine = platform.machine().lower()
    if sys.platform == "win32":
        if machine in {"arm64", "aarch64"}:
            return "win_arm64"
        if machine in {"x86", "i386", "i686"} or sys.maxsize <= 2**32:
            return "win32"
        return "win_amd64"
    if sys.platform == "darwin":
        arch = "arm64" if machine in {"arm64", "aarch64"} else "x86_64"
        return f"macosx_11_0_{arch}"
    arch = "aarch64" if machine in {"arm64", "aarch64"} else "x86_64"
    return f"linux_{arch}"


def _sha256_b64(data: bytes) -> str:
    digest = hashlib.sha256(data).digest()
    return "sha256=" + base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


# Windows PEP 425 tags encode no OS deployment version or libc ABI, so they can be inferred
# unambiguously from the binary/target. macOS and Linux tags depend on minimum OS version /
# manylinux ABI and require an explicit --platform-tag rather than guessing.
_AUTO_INFER_TAGS: dict[tuple[str, str], str] = {
    ("win", "x86_64"): "win_amd64",
    ("win", "arm64"): "win_arm64",
    ("win", "x86"): "win32",
}

_SINGLE_TAG_RE = re.compile(
    r"^(?:win_amd64|win_arm64|win32"
    r"|macosx_\d+_\d+_(?:x86_64|arm64|universal2)"
    r"|(?:linux|manylinux_\d+_\d+|manylinux(?:1|2010|2014)|musllinux_\d+_\d+)_(?:x86_64|aarch64|i686))$"
)


def detect_binary_platform(helper_path: Path) -> tuple[str, str] | None:
    """Inspect PE, Mach-O, or ELF headers to identify ``(os_family, arch)`` of *helper_path*."""
    try:
        with helper_path.open("rb") as fh:
            data = fh.read(4096)
    except OSError:
        return None
    if len(data) >= 64 and data[:2] == b"MZ":
        pe_off = struct.unpack_from("<I", data, 0x3C)[0]
        if pe_off + 6 <= len(data) and data[pe_off : pe_off + 4] == b"PE\x00\x00":
            machine = struct.unpack_from("<H", data, pe_off + 4)[0]
            arch = {0x8664: "x86_64", 0xAA64: "arm64", 0x014C: "x86"}.get(machine, f"unknown_{machine:#x}")
            return ("win", arch)
    if len(data) >= 8:
        magic = struct.unpack_from("<I", data, 0)[0]
        if magic in {0xFEEDFACF, 0xFEEDFACE, 0xCFFAEDFE, 0xCEFAEDFE}:
            endian = "<" if magic in {0xFEEDFACF, 0xFEEDFACE} else ">"
            cputype = struct.unpack_from(f"{endian}I", data, 4)[0]
            arch = {0x01000007: "x86_64", 0x0100000C: "arm64", 0x00000007: "x86"}.get(cputype, f"unknown_{cputype:#x}")
            return ("macosx", arch)
        if magic in {0xBEBAFECA, 0xCAFEBABE, 0xBFBAFECA, 0xCAFEBABF}:
            return ("macosx", "universal2")
    if len(data) >= 20 and data[:4] == b"\x7fELF" and data[5] in (1, 2):
        endian = "<" if data[5] == 1 else ">"
        e_machine = struct.unpack_from(f"{endian}H", data, 18)[0]
        arch = {62: "x86_64", 183: "arm64", 3: "x86"}.get(e_machine, f"unknown_{e_machine}")
        return ("linux", arch)
    return None


def _platform_from_target_triple(triple: str) -> tuple[str, str] | None:
    """Map a standard Rust target triple to ``(os_family, arch)``."""
    norm = triple.strip().lower()
    if not norm:
        return None
    parts = norm.split("-")
    if len(parts) < 3:
        return None
    arch_raw = parts[0]
    arch = {
        "x86_64": "x86_64",
        "amd64": "x86_64",
        "aarch64": "arm64",
        "arm64": "arm64",
        "i686": "x86",
        "i586": "x86",
    }.get(arch_raw)
    if arch is None:
        return None
    os_part = parts[2]
    if os_part == "windows":
        return ("win", arch)
    if os_part == "darwin":
        return ("macosx", arch)
    if os_part == "linux":
        return ("linux", arch)
    return None


def _parse_platform_tag(tag: str) -> tuple[str, str] | None:
    norm = tag.strip().lower()
    if not norm or norm == "any" or "." in norm or not _SINGLE_TAG_RE.fullmatch(norm):
        return None
    if norm == "win_amd64":
        return ("win", "x86_64")
    if norm == "win_arm64":
        return ("win", "arm64")
    if norm == "win32":
        return ("win", "x86")
    if norm.startswith("macosx_"):
        for suffix, arch in (("_universal2", "universal2"), ("_x86_64", "x86_64"), ("_arm64", "arm64")):
            if norm.endswith(suffix):
                return ("macosx", arch)
        return None
    for suffix, arch in (("_x86_64", "x86_64"), ("_aarch64", "arm64"), ("_i686", "x86")):
        if norm.endswith(suffix):
            return ("linux", arch)
    return None


def _infer_target_triple_from_path(helper_path: Path) -> str:
    # Cargo places cross-compiled artifacts at <target_dir>/<triple>/release/<bin>.
    if helper_path.parent.name == "release" and len(helper_path.parents) >= 2:
        candidate = helper_path.parents[1].name
        if _platform_from_target_triple(candidate) is not None:
            return candidate
    return ""


def resolve_wheel_platform_tag(
    helper_path: Path,
    *,
    platform_tag: str = "",
    target_triple: str = "",
) -> str:
    """Derive and validate a single canonical lowercase PEP 425 platform tag for *helper_path*.

    Only Windows PE helpers (``win_amd64`` / ``win_arm64`` / ``win32``) are auto-inferred because
    macOS and Linux platform tags depend on minimum OS deployment version / libc ABI and must be
    passed explicitly via ``--platform-tag``.
    """
    bin_plat = detect_binary_platform(helper_path)
    triple = target_triple.strip() or _infer_target_triple_from_path(helper_path)
    triple_plat = _platform_from_target_triple(triple) if triple else None

    explicit = platform_tag.strip().lower()
    if explicit:
        tag_plat = _parse_platform_tag(explicit)
        if tag_plat is None:
            raise ValueError(
                f"Unsupported or invalid --platform-tag {platform_tag!r}: pass a single canonical PEP 425 "
                "platform tag (e.g. win_amd64, macosx_14_0_x86_64, manylinux_2_17_x86_64); 'any' and "
                "compressed multi-platform tags are not supported for native helper wheels."
            )
        if bin_plat is not None and tag_plat != bin_plat:
            raise ValueError(
                f"Platform tag {explicit!r} ({tag_plat[0]}/{tag_plat[1]}) does not match helper binary "
                f"{helper_path.name} ({bin_plat[0]}/{bin_plat[1]})."
            )
        if bin_plat is None and triple_plat is not None and tag_plat != triple_plat:
            raise ValueError(
                f"Platform tag {explicit!r} ({tag_plat[0]}/{tag_plat[1]}) does not match target triple "
                f"{triple!r} ({triple_plat[0]}/{triple_plat[1]})."
            )
        return explicit

    if bin_plat is not None:
        if triple_plat is not None and triple_plat != bin_plat:
            raise ValueError(
                f"Helper binary {helper_path.name} ({bin_plat[0]}/{bin_plat[1]}) does not match target triple "
                f"{triple!r} ({triple_plat[0]}/{triple_plat[1]})."
            )
        derived = _AUTO_INFER_TAGS.get(bin_plat)
        if derived is None:
            raise ValueError(
                f"Cannot infer minimum OS/ABI version for {bin_plat[0]}/{bin_plat[1]} helper binary "
                f"{helper_path.name}; pass an explicit --platform-tag."
            )
        return derived

    if triple:
        derived = _AUTO_INFER_TAGS.get(triple_plat) if triple_plat is not None else None
        if derived is not None:
            return derived
        raise ValueError(
            f"Cannot automatically infer a PEP 425 platform tag for target {triple!r}; pass an explicit --platform-tag."
        )

    if sys.platform == "win32":
        return detect_wheel_platform_tag()
    raise ValueError(
        "Cannot infer minimum OS/ABI version for non-Windows helper wheels without an explicit --platform-tag."
    )


def repack_wheel_with_helper(
    pure_wheel: Path,
    helper_path: Path,
    out_dir: Path,
    *,
    platform_tag: str = "",
    target_triple: str = "",
) -> Path:
    """Repack *pure_wheel* into a platform-tagged wheel embedding *helper_path* in ``icode_computer_use/bin/``."""
    if not pure_wheel.is_file():
        raise FileNotFoundError(f"Pure wheel not found: {pure_wheel}")
    if not helper_path.is_file():
        raise FileNotFoundError(f"Helper binary not found: {helper_path}")

    tag = resolve_wheel_platform_tag(helper_path, platform_tag=platform_tag, target_triple=target_triple)
    stem = pure_wheel.name.removesuffix(".whl")
    parts = stem.split("-")
    if len(parts) < 5:
        raise ValueError(f"Unexpected wheel filename format: {pure_wheel.name}")
    parts[-1] = tag
    out_dir.mkdir(parents=True, exist_ok=True)
    out_wheel = out_dir / f"{'-'.join(parts)}.whl"

    helper_bytes = helper_path.read_bytes()
    helper_name = "icode-cua-helper.exe" if tag.startswith("win") else "icode-cua-helper"
    helper_arcname = f"icode_computer_use/bin/{helper_name}"

    records: list[tuple[str, str, str]] = []
    record_arcname = ""

    with zipfile.ZipFile(pure_wheel, "r") as zin, zipfile.ZipFile(out_wheel, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            name = info.filename
            if name.endswith(".dist-info/RECORD") or name.startswith("icode_computer_use/bin/"):
                if name.endswith(".dist-info/RECORD"):
                    record_arcname = name
                continue
            data = zin.read(name)
            if name.endswith(".dist-info/WHEEL"):
                lines = data.decode("utf-8").splitlines()
                rewritten: list[str] = []
                for line in lines:
                    if line.startswith("Root-Is-Purelib:"):
                        rewritten.append("Root-Is-Purelib: false")
                    elif line.startswith("Tag:"):
                        rewritten.append(f"Tag: py3-none-{tag}")
                    else:
                        rewritten.append(line)
                data = ("\n".join(rewritten) + "\n").encode("utf-8")
            zout.writestr(info, data)
            records.append((name, _sha256_b64(data), str(len(data))))

        bin_info = zipfile.ZipInfo(helper_arcname)
        bin_info.compress_type = zipfile.ZIP_DEFLATED
        mode = stat.S_IFREG | 0o755
        bin_info.external_attr = (mode & 0xFFFF) << 16
        zout.writestr(bin_info, helper_bytes)
        records.append((helper_arcname, _sha256_b64(helper_bytes), str(len(helper_bytes))))

        if not record_arcname:
            raise ValueError(f"Wheel {pure_wheel.name} is missing .dist-info/RECORD")
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\n")
        for row in records:
            writer.writerow(row)
        writer.writerow((record_arcname, "", ""))
        zout.writestr(record_arcname, buf.getvalue().encode("utf-8"))

    return out_wheel


def _parse_cargo_executable(stdout: str, *, bin_name: str = "icode-cua-helper") -> Path | None:
    """Extract the built binary path from ``cargo build --message-format=json-render-diagnostics``."""
    found: Path | None = None
    for line in stdout.split("\n"):
        raw = line.strip()
        if not raw or not raw.startswith("{"):
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if not isinstance(msg, dict) or msg.get("reason") != "compiler-artifact":
            continue
        exe = msg.get("executable")
        target = msg.get("target")
        if not isinstance(exe, str) or not exe or not isinstance(target, dict):
            continue
        kind = target.get("kind")
        if not isinstance(kind, list) or "bin" not in kind:
            continue
        if target.get("name") == bin_name:
            found = Path(exe)
    return found


def _resolve_helper_path(explicit: str, build_rust: bool) -> Path:
    if explicit:
        path = Path(explicit).expanduser().resolve()
        if not path.is_file():
            raise FileNotFoundError(f"Helper binary not found: {path}")
        return path
    manifest = PKG_ROOT / "native" / "cua-helper" / "Cargo.toml"
    if build_rust:
        cmd = [
            "cargo",
            "build",
            "--release",
            "--locked",
            "--manifest-path",
            str(manifest),
            "--message-format=json-render-diagnostics",
        ]
        res = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        built = _parse_cargo_executable(res.stdout or "")
        if built is None or not built.is_file():
            raise FileNotFoundError(
                f"Cargo build succeeded but did not report an existing 'icode-cua-helper' binary (got: {built})."
            )
        return built
    env_target = os.environ.get("CARGO_TARGET_DIR", "").strip()
    target_dir = Path(env_target).expanduser().resolve() if env_target else manifest.parent / "target"
    build_target = os.environ.get("CARGO_BUILD_TARGET", "").strip()
    if build_target:
        helper_name = "icode-cua-helper.exe" if "windows" in build_target.lower() else "icode-cua-helper"
        release_bin = target_dir / build_target / "release" / helper_name
    else:
        release_bin = target_dir / "release" / DEFAULT_HELPER_NAME
    if not release_bin.is_file():
        raise FileNotFoundError(f"Compiled helper not found at {release_bin}; pass --build-rust or --helper <path>.")
    return release_bin


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build pure-Python or bundled-helper wheels for icode-computer-use.")
    parser.add_argument("--out-dir", default=str(PKG_ROOT / "dist"), help="Destination directory for built wheel")
    parser.add_argument(
        "--bundle-helper",
        action="store_true",
        help="Bundle native icode-cua-helper binary into a self-contained platform wheel",
    )
    parser.add_argument("--build-rust", action="store_true", help="Run cargo build --release before bundling")
    parser.add_argument("--helper", default="", help="Explicit path to a prebuilt icode-cua-helper binary")
    parser.add_argument("--platform-tag", default="", help="Override PEP 425 platform tag (e.g. win_amd64)")
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="icode-cua-wheel-") as td:
        td_path = Path(td)
        subprocess.run(
            ["uv", "build", "--wheel", "--out-dir", str(td_path), str(PKG_ROOT)],
            stdin=subprocess.DEVNULL,
            check=True,
        )
        wheels = list(td_path.glob("icode_computer_use-*.whl"))
        if len(wheels) != 1:
            raise RuntimeError(f"Expected 1 built wheel, found {wheels}")
        pure_wheel = wheels[0]

        if not args.bundle_helper:
            final = out_dir / pure_wheel.name
            shutil.copy2(pure_wheel, final)
            print(f"Built pure-Python wheel: {final}")
            return 0

        helper = _resolve_helper_path(args.helper, args.build_rust)
        target_triple = "" if args.helper else os.environ.get("CARGO_BUILD_TARGET", "").strip()
        bundled = repack_wheel_with_helper(
            pure_wheel,
            helper,
            out_dir,
            platform_tag=args.platform_tag,
            target_triple=target_triple,
        )
        print(f"Built self-contained platform wheel: {bundled} (helper={helper.name})")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
