# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Apply the same launcher changes to PyApp in local builds and release jobs."""

import json
import os
import shutil
import tarfile
from pathlib import Path


def replace(path: str, before: str, after: str) -> None:
    source = Path(path).read_text(encoding="utf-8")
    if source.count(before) != 1:
        raise RuntimeError(f"Unsupported PyApp source in {path}, expected exactly one {before!r}")
    # This runs outside the project venv and can use macOS's Python 3.9.
    with Path(path).open("w", encoding="utf-8", newline="\n") as output:
        output.write(source.replace(before, after))


def critical_files() -> dict[str, int]:
    """Record immutable sizes from this exact archive. Never depend on a machine's Python layout."""
    # Match PyApp's build.rs is_enabled() so an enabled build never gets an empty manifest.
    if os.environ.get("PYAPP_SKIP_INSTALL") not in ("true", "1"):
        return {}
    version = os.environ["PYAPP_PYTHON_VERSION"]
    with tarfile.open(os.environ["PYAPP_DISTRIBUTION_PATH"], "r|gz") as bundle:
        files = {entry.name: entry.size for entry in bundle if entry.isfile()}
    if os.environ["PYAPP_DISTRIBUTION_PYTHON_PATH"] == "python.exe":
        stdlib = "python/Lib"
        required = [
            "python/python.exe",
            "python/python3.dll",
            f"python/python{version.replace('.', '')}.dll",
            "python/vcruntime140.dll",
            "python/vcruntime140_1.dll",
        ]
    else:
        stdlib = f"python/lib/python{version}"
        library = f"python/lib/libpython{version}"
        required = [
            f"python/bin/python{version}",
            library + (".dylib" if library + ".dylib" in files else ".so.1.0"),
        ]
    required += [
        f"{stdlib}/encodings/__init__.py",
        f"{stdlib}/site-packages/chrys/__init__.py",
        f"{stdlib}/site-packages/chrys/app/cli/app.py",
    ]
    # Archive order varies across builders. A man page or an optional script
    # at the end of the archive is not evidence of a damaged runtime.
    for name in required:
        if not files.get(name):
            raise ValueError(f"Missing or empty offline runtime file: {name}")
    return {name: files[name] for name in required}


def main() -> None:
    files = critical_files()
    entries = "".join(f"    ({json.dumps(name, ensure_ascii=False)}, {size}),\n" for name, size in files.items())
    Path("src/critical.rs").write_text(f"&[\n{entries}]\n", encoding="utf-8")
    shutil.copyfile(Path(__file__).with_name("runtime.rs"), "src/runtime.rs")
    replace("src/main.rs", "mod process;", "mod process;\nmod runtime;")
    replace("src/main.rs", "    distribution::ensure_ready()?;", "    let _usage = distribution::ensure_ready()?;")
    # fs4 0.13 returns Ok(false) on contention. Check the boolean on all targets.
    replace("src/fs_utils.rs", "lock_file.try_lock_exclusive().is_err()", "!FileExt::try_lock_exclusive(&lock_file)?")
    # All three crates are already pinned in PyApp's lockfile.
    replace(
        "Cargo.toml",
        "[build-dependencies]",
        """[target.'cfg(unix)'.dependencies]
rustix = "=1.0.3"
libc = "=0.2.171"

[target.'cfg(target_os = "linux")'.dependencies]
xattr = "=1.5.0"

[build-dependencies]""",
    )
    replace("Cargo.lock", ' "indicatif",\n "once_cell",', ' "indicatif",\n "libc",\n "once_cell",')
    replace("Cargo.lock", ' "reqwest",\n "tar",', ' "reqwest",\n "rustix",\n "tar",')
    replace("Cargo.lock", ' "tempfile",\n "zip",\n "zstd",', ' "tempfile",\n "xattr",\n "zip",\n "zstd",')
    dist = "src/distribution.rs"
    replace(dist, "pub fn ensure_ready() -> Result<()>", "pub fn ensure_ready() -> Result<Option<fs::File>>")
    replace(
        dist,
        "    if !app::install_dir().is_dir() {",
        """    if app::full_isolation() && app::skip_install() {
        return crate::runtime::prepare().map(Some);
    }

    if !app::install_dir().is_dir() {""",
    )
    replace(
        dist,
        """    FileExt::unlock(&lock_file)
        .with_context(|| format!("unable to release lock file {}", lock_path.display()))
}

pub fn pip_base_command""",
        """    crate::runtime::ensure_aliases(&app::python_path())?;
    FileExt::unlock(&lock_file)
        .with_context(|| format!("unable to release lock file {}", lock_path.display()))?;
    Ok(None)
}

pub fn pip_base_command""",
    )
    for python in ("python", "pythonw"):
        call = f"python_command(&app::{python}_path())"
        prefix = "    let mut " if python == "python" else "            "
        replace(
            dist,
            f"\n{prefix}command = {call};",
            f"\n{prefix}command = python_command(&crate::runtime::alias(&app::{python}_path()));",
        )


if __name__ == "__main__":
    main()
