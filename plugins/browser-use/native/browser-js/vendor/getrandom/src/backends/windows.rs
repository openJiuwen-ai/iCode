//! Implementation for Windows 10 and later (patched for self-contained x86_64-pc-windows-gnu).
//! Resolves ``bcryptprimitives.dll!ProcessPrng`` via ``LoadLibraryW``/``GetProcAddress`` so
//! builds do not require external GNU ``as.exe`` for ``raw-dylib`` import libraries.

use crate::Error;
use core::mem::MaybeUninit;
use core::sync::atomic::{AtomicPtr, Ordering};

pub use crate::util::{inner_u32, inner_u64};

#[expect(clippy::upper_case_acronyms)]
type BOOL = core::ffi::c_int;
const TRUE: BOOL = 1;

type ProcessPrngFn = unsafe extern "system" fn(pbdata: *mut u8, cbdata: usize) -> BOOL;

#[cfg(not(all(target_env = "gnu", not(target_arch = "x86"))))]
#[cfg_attr(
    target_arch = "x86",
    link(
        name = "bcryptprimitives",
        kind = "raw-dylib",
        import_name_type = "undecorated"
    )
)]
#[cfg_attr(
    not(target_arch = "x86"),
    link(name = "bcryptprimitives", kind = "raw-dylib")
)]
unsafe extern "system" {
    fn ProcessPrng(pbdata: *mut u8, cbdata: usize) -> BOOL;
}

#[cfg(all(target_env = "gnu", not(target_arch = "x86")))]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryA(lp_lib_file_name: *const core::ffi::c_char) -> *mut core::ffi::c_void;
    fn GetProcAddress(
        h_module: *mut core::ffi::c_void,
        lp_proc_name: *const core::ffi::c_char,
    ) -> *mut core::ffi::c_void;
}

#[cfg(all(target_env = "gnu", not(target_arch = "x86")))]
static PROCESS_PRNG: AtomicPtr<core::ffi::c_void> = AtomicPtr::new(core::ptr::null_mut());

#[cfg(all(target_env = "gnu", not(target_arch = "x86")))]
#[inline]
unsafe fn resolve_process_prng() -> Option<ProcessPrngFn> {
    let cached = PROCESS_PRNG.load(Ordering::Acquire);
    if !cached.is_null() {
        return Some(unsafe { core::mem::transmute::<*mut core::ffi::c_void, ProcessPrngFn>(cached) });
    }
    let module = unsafe { LoadLibraryA(c"bcryptprimitives.dll".as_ptr()) };
    if module.is_null() {
        return None;
    }
    let proc = unsafe { GetProcAddress(module, c"ProcessPrng".as_ptr()) };
    if proc.is_null() {
        return None;
    }
    PROCESS_PRNG.store(proc, Ordering::Release);
    Some(unsafe { core::mem::transmute::<*mut core::ffi::c_void, ProcessPrngFn>(proc) })
}

#[inline]
pub fn fill_inner(dest: &mut [MaybeUninit<u8>]) -> Result<(), Error> {
    #[cfg(all(target_env = "gnu", not(target_arch = "x86")))]
    let result = {
        let Some(func) = (unsafe { resolve_process_prng() }) else {
            return Err(Error::UNEXPECTED);
        };
        unsafe { func(dest.as_mut_ptr().cast::<u8>(), dest.len()) }
    };
    #[cfg(not(all(target_env = "gnu", not(target_arch = "x86"))))]
    let result = unsafe { ProcessPrng(dest.as_mut_ptr().cast::<u8>(), dest.len()) };

    if result == TRUE {
        Ok(())
    } else {
        Err(Error::UNEXPECTED)
    }
}
