# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Build pure-Python or self-contained platform wheels for ``icode-computer-use``.

When ``--bundle-helper`` is passed, embeds the compiled native ``icode-cua-helper`` binary
into ``icode_computer_use/bin/`` inside a platform-tagged wheel (``py3-none-<platform>``)
with updated ``WHEEL`` metadata and SHA-256 ``RECORD`` entries so end users can install a
single wheel with zero Rust toolchain or post-install setup.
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
import shutil
import stat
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


def repack_wheel_with_helper(
    pure_wheel: Path,
    helper_path: Path,
    out_dir: Path,
    *,
    platform_tag: str = "",
) -> Path:
    """Repack *pure_wheel* into a platform-tagged wheel embedding *helper_path* in ``icode_computer_use/bin/``."""
    if not pure_wheel.is_file():
        raise FileNotFoundError(f"Pure wheel not found: {pure_wheel}")
    if not helper_path.is_file():
        raise FileNotFoundError(f"Helper binary not found: {helper_path}")

    tag = platform_tag.strip() or detect_wheel_platform_tag()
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
    for line in stdout.splitlines():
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
        bundled = repack_wheel_with_helper(pure_wheel, helper, out_dir, platform_tag=args.platform_tag)
        print(f"Built self-contained platform wheel: {bundled} (helper={helper.name})")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
