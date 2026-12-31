// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

// Compiled into PyApp. The Python CLI cannot repair its own missing interpreter.
use std::fs::{self, File};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use anyhow::{bail, ensure, Context, Result};
#[cfg(unix)]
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

// A competing launcher can create the hard link after the existence check.
// Copying directly onto it would truncate the interpreter itself. Publish a
// complete copy by rename on filesystems without hard links.
fn copy_alias(source: &Path, target: &Path) -> io::Result<()> {
    if target.is_file() {
        return Ok(());
    }
    let scratch = tempfile::tempdir_in(target.parent().ok_or(ErrorKind::InvalidInput)?)?;
    let copy = scratch.path().join("alias");
    fs::copy(source, &copy)?;
    match fs::rename(copy, target) {
        Err(_) if target.is_file() => Ok(()),
        result => result,
    }
}

fn link_or_copy(source: &Path, target: &Path) -> Result<()> {
    if target.is_file() {
        return Ok(());
    }
    fs::hard_link(source, target)
        .or_else(|_| copy_alias(source, target))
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
fn metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn executable(meta: &fs::Metadata) -> bool {
    // tar writes the file contents before restoring its mode. An interrupted
    // extraction can leave a full-size interpreter without any execute bits.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    meta.is_file() && meta.len() > 0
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
        if !metadata(&dir.join(relative))?.is_some_and(|m| m.is_file() && m.len() == expected) {
            return Ok(false);
        }
    }
    let python = dir.join(app::distribution_python_path());
    let Some(source) = metadata(&python)? else {
        return Ok(false);
    };
    // A missing alias can be recreated cheaply. A partial copy cannot be used.
    Ok(executable(&source)
        && metadata(&alias(&python))?.is_none_or(|m| executable(&m) && m.len() == source.len()))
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

// The cache can be shared by unrelated installations or differ for two
// launchers using the same tree. Keep the lease on the directory itself.
const BUSY: &str = "iCode runtime in use; close iCode and retry";

#[cfg(unix)]
fn open_for_lease(dir: &Path) -> io::Result<File> {
    let opened = File::open(dir);
    #[cfg(target_os = "macos")]
    if opened
        .as_ref()
        .is_err_and(|e| e.kind() == ErrorKind::PermissionDenied)
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Darwin can flock a search-only directory handle. Keep the same
        // inode and lock checks even when we cannot list the directory.
        let search = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_SEARCH)
            .open(dir);
        if !matches!(&search, Err(e) if e.kind() == ErrorKind::InvalidInput) {
            return search;
        }
    }
    opened
}

#[cfg(unix)]
fn lease(dir: &Path, exclusive: bool) -> Result<File> {
    use std::os::unix::fs::MetadataExt;
    // A shared installation may permit traversal without listing. Use its
    // physical parent in that case: children (even python itself) can vanish
    // during the very failure being repaired. Resolve .. through symlinks.
    let parent;
    let (path, handle) = match open_for_lease(dir) {
        Err(e) if !exclusive && e.kind() == ErrorKind::PermissionDenied => {
            parent = dir.join("..");
            (parent.as_path(), open_for_lease(&parent)?)
        }
        result => (dir, result?),
    };
    let acquired = if exclusive {
        FileExt::try_lock_exclusive(&handle)?
    } else {
        FileExt::try_lock_shared(&handle)?
    };
    ensure!(acquired, BUSY);
    // A concurrent publisher may have renamed the directory between open
    // and flock. Never act on a replacement while holding the previous inode.
    let held = handle.metadata()?;
    let current = fs::metadata(path)?;
    ensure!(
        (held.dev(), held.ino()) == (current.dev(), current.ino()),
        BUSY
    );
    if !exclusive {
        // Python replaces the launcher on Unix. Carry the lease across exec.
        rustix::io::fcntl_setfd(&handle, rustix::io::FdFlags::empty())?;
    }
    Ok(handle)
}

#[cfg(windows)]
fn lease(dir: &Path, exclusive: bool) -> Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
    const DELETE: u32 = 0x10000;
    const FILE_SHARE_READ_WRITE: u32 = 3;
    // Windows keeps the launcher alive while Python runs. Deny rename
    // through the directory handle, including to launchers in other profiles.
    let mut options = fs::OpenOptions::new();
    options
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .share_mode(FILE_SHARE_READ_WRITE);
    if exclusive {
        options.access_mode(DELETE);
    } else {
        options.read(true);
    }
    match options.open(dir) {
        Err(e) if e.raw_os_error() == Some(32) => bail!(BUSY),
        result => Ok(result?),
    }
}

fn install(dir: &Path, replacing: Option<File>) -> Result<()> {
    // Readers may have different permissions or the mode may have changed.
    // Check the fallback lease even when we could open the version itself.
    #[cfg(unix)]
    let _parent_guard = replacing
        .as_ref()
        .map(|_| lease(&dir.join(".."), true))
        .transpose()?;
    let parent = dir.parent().context("missing installation parent")?;
    fs::create_dir_all(parent)?;
    let stage = tempfile::Builder::new()
        .prefix(".icode-stage-")
        .tempdir_in(parent)?;
    unpack(stage.path())?;

    // Finish *all* fallible preparation before moving the old tree. Never
    // delete a quarantined tree, even when the final rename or rollback fails.
    let mut previous = None;
    if let Some(_guard) = replacing {
        let quarantine = tempfile::Builder::new()
            .prefix(".icode-incomplete-")
            .tempdir_in(parent)?;
        let old = quarantine.path().join("runtime");
        // Release our own deny-delete handle. A concurrent Windows reader
        // still prevents the rename. Unix keeps its exclusive lock throughout.
        #[cfg(windows)]
        drop(_guard);
        fs::rename(dir, &old)
            .context("cannot isolate the incomplete runtime; close iCode and retry")?;
        let _ = quarantine.keep();
        previous = Some(old);
    }
    if let Err(error) = fs::rename(stage.path(), dir) {
        // Separate cache roots can both start while the target is absent.
        // Never roll back over a concurrent publication. The caller checks
        // the winner under its directory lease before using it.
        if dir.try_exists()? {
            if fs::read(dir.join(READY)).is_ok_and(|id| id == app::distribution_id().as_bytes()) {
                return Ok(());
            }
            return Err(error.into());
        }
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

// PyApp's installation lock serializes launches for the same package.
// The directory lease protects running interpreters until process exit.
pub fn prepare() -> Result<File> {
    let dir = app::install_dir();
    let replacing = match fs::symlink_metadata(dir) {
        Ok(meta) => {
            let reader = lease(dir, false)?;
            if complete(dir)? {
                ensure_aliases(&app::python_path())?;
                return Ok(reader);
            }
            ensure!(
                meta.is_dir() && !meta.is_symlink(),
                "refusing to move {}",
                dir.display()
            );
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                ensure!(
                    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                    "refusing to move {}",
                    dir.display()
                );
            }
            drop(reader);
            let guard = lease(dir, true)?;
            // Do not move an unmarked override, or one owned by a different
            // package. Its contents and layout belong to the caller.
            if std::env::var_os("PYAPP_INSTALL_DIR_CHRYS").is_some_and(|v| !v.is_empty())
                && fs::read(dir.join(READY)).ok().as_deref()
                    != Some(app::distribution_id().as_bytes())
            {
                bail!("refusing to move a custom installation directory without a matching marker: {}", dir.display());
            }
            Some(guard)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    // The tree may already have been repaired between the shared and
    // exclusive opens. Recheck before moving anything.
    if replacing.is_none() || !complete(dir)? {
        install(dir, replacing)
            .with_context(|| format!("cannot install runtime at {}", dir.display()))?;
    } else {
        drop(replacing);
    }
    let reader = lease(dir, false)?;
    ensure!(complete(dir)?, "incomplete published iCode runtime");
    ensure_aliases(&app::python_path())?;
    Ok(reader)
}

#[test]
fn copy_fallback_preserves_a_concurrently_linked_interpreter() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("python");
    let target = alias(&source);
    fs::write(&source, b"interpreter")?;
    fs::hard_link(&source, &target)?;
    copy_alias(&source, &target)?;
    assert_eq!(fs::read(&source)?, b"interpreter");
    fs::remove_file(&target)?;
    copy_alias(&source, &target)?;
    assert_eq!(fs::read(&target)?, b"interpreter");
    Ok(())
}
