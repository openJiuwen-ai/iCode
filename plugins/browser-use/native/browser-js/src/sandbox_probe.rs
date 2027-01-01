// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
// Test-only OS kernel isolation probe for Windows L2 AppContainer + JobObject verification.
// NEVER bundled into the published plugin artifact.

use serde_json::json;
use std::env;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::process::Command;
use std::time::Duration;

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 || args[1] != "--probe" {
        println!("{}", json!({"ok": false, "error": "usage: --probe <mode> [arg]"}));
        std::process::exit(2);
    }

    let mode = args[2].as_str();
    let result = match mode {
        "net_loopback" => {
            let port: u16 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(0);
            let addr = SocketAddr::from(([127, 0, 0, 1], port));
            match TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
                Ok(_) => json!({"probe": mode, "ok": true, "connected": true}),
                Err(err) => json!({
                    "probe": mode,
                    "ok": false,
                    "error_code": err.raw_os_error(),
                    "error": err.to_string(),
                }),
            }
        }
        "fs_read" => {
            let path = args.get(3).map(String::as_str).unwrap_or("");
            match fs::read(path) {
                Ok(data) => json!({"probe": mode, "ok": true, "bytes": data.len()}),
                Err(err) => json!({
                    "probe": mode,
                    "ok": false,
                    "error_code": err.raw_os_error(),
                    "error": err.to_string(),
                }),
            }
        }
        "spawn_cmd" => {
            let cmd_path = r"C:\Windows\System32\cmd.exe";
            match Command::new(cmd_path).args(["/c", "echo hi"]).output() {
                Ok(out) => json!({
                    "probe": mode,
                    "ok": true,
                    "status": out.status.code(),
                    "stdout": String::from_utf8_lossy(&out.stdout).trim(),
                }),
                Err(err) => json!({
                    "probe": mode,
                    "ok": false,
                    "error_code": err.raw_os_error(),
                    "error": err.to_string(),
                }),
            }
        }
        "alloc_256m" => {
            let mut blocks: Vec<Vec<u8>> = Vec::new();
            let chunk = 8 * 1024 * 1024;
            let mut allocated_mb = 0usize;
            let mut error: Option<String> = None;
            for _ in 0..32 {
                let mut v: Vec<u8> = Vec::new();
                if let Err(err) = v.try_reserve_exact(chunk) {
                    error = Some(err.to_string());
                    break;
                }
                v.resize(chunk, 1u8);
                blocks.push(v);
                allocated_mb += 8;
            }
            let ok = allocated_mb >= 256 && error.is_none();
            json!({
                "probe": mode,
                "ok": ok,
                "allocated_mb": allocated_mb,
                "error": error,
            })
        }
        "spin" => {
            let mut x: u64 = 0;
            loop {
                x = x.wrapping_add(1);
                std::hint::black_box(x);
            }
        }
        other => json!({"probe": other, "ok": false, "error": "unknown_probe"}),
    };
    println!("{}", result);
}
