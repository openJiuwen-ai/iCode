// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Shim for windows-link 0.2.1 so x86_64-pc-windows-gnu self-contained builds link
// kernel32.dll via rustup's bundled libkernel32.a without invoking external GNU as.exe.

#![no_std]

#[cfg(all(windows, target_env = "gnu", not(target_arch = "x86")))]
#[macro_export]
macro_rules! link {
    ("kernel32.dll" $abi:literal $($link_name:literal)? fn $($function:tt)*) => (
        #[link(name = "kernel32")]
        extern $abi {
            $(#[link_name = $link_name])?
            pub fn $($function)*;
        }
    );
    ($library:literal $abi:literal $($link_name:literal)? fn $($function:tt)*) => (
        #[link(name = $library, kind = "raw-dylib", modifiers = "+verbatim")]
        extern $abi {
            $(#[link_name = $link_name])?
            pub fn $($function)*;
        }
    );
}

#[cfg(all(windows, not(all(target_env = "gnu", not(target_arch = "x86"))), target_arch = "x86"))]
#[macro_export]
macro_rules! link {
    ($library:literal $abi:literal $($link_name:literal)? fn $($function:tt)*) => (
        #[link(name = $library, kind = "raw-dylib", modifiers = "+verbatim", import_name_type = "undecorated")]
        extern $abi {
            $(#[link_name = $link_name])?
            pub fn $($function)*;
        }
    );
}

#[cfg(all(windows, not(target_env = "gnu"), not(target_arch = "x86")))]
#[macro_export]
macro_rules! link {
    ($library:literal $abi:literal $($link_name:literal)? fn $($function:tt)*) => (
        #[link(name = $library, kind = "raw-dylib", modifiers = "+verbatim")]
        extern $abi {
            $(#[link_name = $link_name])?
            pub fn $($function)*;
        }
    );
}

#[cfg(not(windows))]
#[macro_export]
macro_rules! link {
    ($library:literal $abi:literal $($link_name:literal)? fn $($function:tt)*) => (
        extern $abi {
            pub fn $($function)*;
        }
    );
}
