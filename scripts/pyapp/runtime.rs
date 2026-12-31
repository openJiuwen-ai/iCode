// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

// Compiled into PyApp. The Python CLI cannot repair its own missing interpreter.
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use anyhow::{bail, ensure, Context, Result};
use fs4::fs_std::FileExt;

use crate::{app, terminal};

const CRITICAL: &[(&str, u64)] = include!("critical.rs");
const READY: &str = ".icode-ready";

// Give the running interpreter a distinct process name on all three platforms.
pub fn alias(source: &Path) -> PathBuf {
    #[cfg(windows)]
    let name = if source.ends_with("pythonw.exe") {
        "chrys-runtimew.exe"
    } else {
        "chrys-runtime.exe"
    };
    #[cfg(not(windows))]
    let name = "chrys-runtime";
    source.with_file_name(name)
}

fn link_or_copy(source: &Path, target: &Path) -> Result<()> {
    if target.is_file() {
        return Ok(());
    }
    fs::hard_link(source, target)
        .or_else(|_| fs::copy(source, target).map(|_| ()))
        .with_context(|| {
            format!(
                "unable to create Chrys runtime alias {} from {}",
                target.display(),
                source.display()
            )
        })
}

fn ensure_alias(source: &Path) -> Result<()> {
    let target = alias(source);
    link_or_copy(source, &target)?;
    #[cfg(windows)]
    for pth in [
        source.with_extension("_pth"),
        source.with_file_name("python._pth"),
    ] {
        if pth.is_file() {
            link_or_copy(&pth, &target.with_extension("_pth"))?;
            break;
        }
    }
    Ok(())
}

pub fn ensure_aliases(python: &Path) -> Result<()> {
    ensure_alias(python)?;
    #[cfg(windows)]
    {
        let pythonw = python.with_file_name("pythonw.exe");
        if pythonw.is_file() {
            ensure_alias(&pythonw)?;
        }
    }
    Ok(())
}

// Only a missing or demonstrably incomplete runtime warrants moving a directory.
// In particular, propagate permission and I/O errors without attempting recovery.
fn file_size(path: &Path) -> io::Result<Option<u64>> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta.len())),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn complete(dir: &Path) -> Result<bool> {
    match fs::read(dir.join(READY)) {
        Ok(id) if id != app::distribution_id().as_bytes() => return Ok(false),
        Ok(_) => (),
        // Legacy installations have no marker. Check them in place without
        // requiring write access or touching any of their files.
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    for &(relative, expected) in CRITICAL {
        if file_size(&dir.join(relative))? != Some(expected) {
            return Ok(false);
        }
    }
    let python = dir.join(app::distribution_python_path());
    let Some(size) = file_size(&python)? else {
        return Ok(false);
    };
    // A missing alias can be recreated cheaply. A partial copy cannot be used.
    Ok(size > 0 && file_size(&alias(&python))?.is_none_or(|n| n == size))
}

fn unpack(dir: &Path) -> Result<()> {
    // Read the embedded tarball directly. A truncated cache from an older
    // launcher must not poison every subsequent repair attempt.
    let spinner = terminal::spinner("Unpacking iCode runtime".to_string());
    let mut decoder = flate2::read::GzDecoder::new(app::embedded_distribution());
    tar::Archive::new(&mut decoder).unpack(dir)?;
    io::copy(&mut decoder, &mut io::sink())?; // consume and verify gzip trailer
    spinner.finish_and_clear();
    ensure!(complete(dir)?, "incomplete bundled iCode runtime");
    ensure_aliases(&dir.join(app::distribution_python_path()))?;
    fs::write(dir.join(READY), app::distribution_id())?;
    Ok(())
}

fn install(dir: &Path, replacing: bool) -> Result<()> {
    let parent = dir.parent().context("missing installation parent")?;
    fs::create_dir_all(parent)?;
    let stage = tempfile::Builder::new()
        .prefix(".icode-stage-")
        .tempdir_in(parent)?;
    unpack(stage.path())?;

    // Finish *all* fallible preparation before moving the old tree. Never
    // delete a quarantined tree, even when the final rename or rollback fails.
    let mut previous = None;
    if replacing {
        let quarantine = tempfile::Builder::new()
            .prefix(".icode-incomplete-")
            .tempdir_in(parent)?;
        let old = quarantine.path().join("runtime");
        fs::rename(dir, &old)
            .context("cannot isolate the incomplete runtime; close iCode and retry")?;
        let _ = quarantine.keep();
        previous = Some(old);
    }
    if let Err(error) = fs::rename(stage.path(), dir) {
        if let Some(old) = previous {
            fs::rename(&old, dir).with_context(|| {
                format!(
                    "publication failed ({error}); previous runtime saved at {}",
                    old.display()
                )
            })?;
        }
        return Err(error.into());
    }
    let _ = stage.keep();
    Ok(())
}

// Called under PyApp's per-distribution/version installation lock. A separate
// shared lock permits concurrent runs but excludes repair for their lifetime.
pub fn prepare() -> Result<File> {
    let dir = app::install_dir();
    let mut path = app::installation_lock().into_os_string();
    path.push(".usage");
    let usage = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    let existing = match fs::symlink_metadata(dir) {
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if existing.is_some() && complete(dir)? {
        ensure_aliases(&app::python_path())?;
    } else {
        if let Some(meta) = &existing {
            ensure!(
                meta.is_dir() && !meta.is_symlink(),
                "refusing to move {}",
                dir.display()
            );
            if std::env::var_os("PYAPP_INSTALL_DIR_CHRYS").is_some_and(|v| !v.is_empty())
                && !dir.join(READY).is_file()
            {
                bail!(
                    "refusing to move an unmarked custom installation directory: {}",
                    dir.display()
                );
            }
        }
        if !FileExt::try_lock_exclusive(&usage)? {
            bail!("iCode runtime in use; close iCode and retry");
        }
        install(dir, existing.is_some())
            .with_context(|| format!("cannot install runtime at {}", dir.display()))?;
        FileExt::unlock(&usage)?;
    }
    FileExt::lock_shared(&usage)?;
    // On Windows the launcher waits for the child. On Unix Python replaces
    // the launcher, so the descriptor must survive exec.
    #[cfg(unix)]
    rustix::io::fcntl_setfd(&usage, rustix::io::FdFlags::empty())?;
    Ok(usage)
}
