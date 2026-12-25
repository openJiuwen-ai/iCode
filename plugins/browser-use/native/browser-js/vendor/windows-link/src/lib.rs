// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

//! Minimal `windows-link` import-library shim for `icode-browser-js-helper`.
//!
//! Maps `kernel32.dll` imports to the standard `kernel32` import library so
//! self-contained `x86_64-pc-windows-gnu` builds link against rustup's bundled
//! `libkernel32.a` without invoking external GNU `dlltool.exe`/`as.exe`.

#![no_std]

#[macro_export]
macro_rules! link {
    ("kernel32.dll" $abi:literal $($symbol:literal)? fn $($signature:tt)*) => {
        #[cfg_attr(windows, link(name = "kernel32"))]
        extern $abi {
            $(#[link_name = $symbol])?
            pub fn $($signature)*;
        }
    };
    ($dll:literal $abi:literal $($symbol:literal)? fn $($signature:tt)*) => {
        compile_error!(concat!(
            "local windows-link shim only links kernel32.dll; unsupported DLL: ",
            $dll
        ));
    };
}
