# iCode Computer-Use Extension (`icode-computer-use`)

Pure-plugin OS desktop automation extension for **iCode** (`chrys.extensions` entry point `computer`).

- **v1 Platform Support**: **Windows 10/11** (`native/cua-helper` Win32 UIA + GDI + `SendInput` backend). macOS (AX/Quartz) and Linux (AT-SPI/X11) native backends are planned for v2; non-Windows stub builds intentionally report `permission_ok=false` and are rejected by `icode-cua-setup --check`.
- **Zero host-kernel edits**: ships as a pure-Python wheel (`icode-computer-use`) plus a standalone single-file Rust native helper (`icode-cua-helper`). `icode-cua-setup` runs cleanly even without `chrys` installed.
- **7 strongly-typed scalar tools** (`0 anyOf` in JSON schemas):
  - Read-only (no approval required): `computer_list_apps`, `computer_observe`, `computer_wait`, `computer_close`
  - Mutating (approval required by default): `computer_act`, `computer_app`, `computer_clipboard`
- **1 compact turn context** (`computer_state`) and **0 global tool hooks**.
- **Desktop scope only**: browser automation stays on `browser_*` (`extensions/browser-use`).

## Installation

### Option A — Self-contained platform wheel (recommended for end users)

Build a single platform wheel that bundles the compiled `icode-cua-helper` binary inside `icode_computer_use/bin/` (end users need no Rust toolchain or separate setup step):

```bash
python extensions/computer-use/scripts/build_wheel.py --bundle-helper --build-rust --out-dir dist
uv pip install --python <iCode-environment-Python> --no-deps dist/icode_computer_use-0.1.0-py3-none-win_amd64.whl
```

### Option B — Pure-Python wheel + standalone helper setup

1. Install the pure-Python extension package into your iCode environment:

```bash
uv pip install --no-deps -e extensions/computer-use
# or from a built wheel:
uv pip install dist/icode_computer_use-0.1.0-py3-none-any.whl
```

2. Build or install the standalone native helper (`icode-cua-helper`):

```bash
# Build from a source checkout (requires Rust toolchain / cargo) and install into your private user bin dir.
# Note: the pure-Python wheel does not bundle Rust sources, so wheel installs pass --source-dir <path-to-cua-helper>
# or use --install-from with a prebuilt binary + SHA-256:
icode-cua-setup --build [--source-dir /path/to/extensions/computer-use/native/cua-helper]

# Or install a prebuilt binary with mandatory SHA-256 verification for HTTPS URLs:
icode-cua-setup --install-from https://example.invalid/icode-cua-helper.exe --sha256 <64-hex-sha256>

# Verify discovery & hello/shutdown JSONL handshake:
icode-cua-setup --check
```

Helper discovery precedence:
1. `ICODE_CUA_HELPER` environment variable
2. Private user bin directory (`%LOCALAPPDATA%\chrys\bin\` on Windows, `~/.chrys/bin/` on POSIX)
3. Package-local `icode_computer_use/bin/`
4. Local Rust build output (`native/cua-helper/target/{release,debug}/`)
5. Trusted `PATH` lookup (no Windows CWD or `.cmd`/`.bat` hijacking)

## Agent Profile Setup

Enable `computer` in an agent profile (e.g. `~/.chrys/agents/Computer.yaml` or `%APPDATA%\chrys\agents\Computer.yaml`).
Because `computer_observe` saves screenshots to the session directory as PNG files, include `filesystem.read` so multimodal models can inspect screenshots with `view_image`:

```yaml
name: Computer
tools:
  builtins:
    - filesystem.read
extensions:
  - computer
```

## Configuration (`ICODE_CUA_*`)

All environment variables are snapshotted once and fail closed on malformed security booleans:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ICODE_CUA_HELPER` | *(auto)* | Explicit path to `icode-cua-helper` binary |
| `ICODE_CUA_BLOCK_SYSTEM_INPUT` | `false` | Restrict actions to semantic UIA/AX refs only (malformed values fail closed to `true`) |
| `ICODE_CUA_ALLOW_ELEVATED` | `false` | Allow interacting with elevated/admin windows (malformed values fail closed to `false`) |
| `ICODE_CUA_ALLOWED_APPS` | *(empty)* | Comma-separated exact process allowlist (overrides default blocklist only for listed names) |
| `ICODE_CUA_BLOCKED_APPS` | *(built-in)* | Extra blocked process tokens appended to built-in password manager / shell / UAC blocklist |
| `ICODE_CUA_BLOCKED_HOTKEYS` | *(built-in)* | Extra blocked canonicalized hotkeys (e.g. `ctrl+shift+q`; `win`/`cmd`/`command`/`super` all normalize to `meta`) |
| `ICODE_CUA_OP_TIMEOUT` | `120` | Per-operation deadline in seconds |
| `ICODE_CUA_START_TIMEOUT` | `20` | Helper startup deadline in seconds |
| `ICODE_CUA_CLOSE_TIMEOUT` | `8` | Graceful close deadline before process-tree kill |
| `ICODE_CUA_SESSION_IDLE_SECONDS` | `1800` | Auto-close idle session helper after N seconds (`0` disables) |
| `ICODE_CUA_INVOCATION_IDLE_SECONDS` | `90` | Auto-close idle sub-agent/invocation helper after N seconds (`0` disables) |
| `ICODE_CUA_SCREENSHOT_KEEP` | `50` | Rolling screenshot retention count per directory |
| `ICODE_CUA_LEASE_DIR` | *(user private)* | Override private desktop lease directory |

## Security & Safety Boundaries

- **Physical Desktop Singleton**: Kernel-backed exclusive `DesktopLease` in a private user directory (POSIX enforces `O_NOFOLLOW`, UID ownership, and `0o700` mode; Windows uses `%LOCALAPPDATA%` with symlink rejection and `msvcrt.locking`) prevents concurrent processes from fighting over mouse/keyboard input.
- **Unforgeable Window Handles**: Windows are addressed via `w:<hwnd>:<pid>:<process_create_time>` so recycled HWNDs/PIDs never receive stray actions.
- **UIPI, Occlusion & Human Takeover**: Elevated windows fail with `elevated_target`; occluded clicks fail with `occluded`; physical user mouse/keyboard movement aborts in-flight HID batches with `stop_reason="human_takeover"`.
- **Closed Egress**: All tool outputs **and** `ToolError` messages pass secret redaction and section-spoof sanitization; UIA password fields redact to `[PASSWORD]`; full-desktop captures black-box visible blocked windows; `PrintWindow` failures never silently fall back to screen `BitBlt`.
- **Zero Stuck Keys / Zero Orphan Processes**: Cooperative dual-thread `cancel`, guaranteed `release_held_inputs` (+ Rust `Drop`), Windows kill-on-close Job Objects (never `CREATE_NO_WINDOW`), and late-spawn reaping.

## Verification Gates

```bash
# Pure side-effect-free Tier 0 (unit, policy, fault injection, real host bind_extension):
uv run --no-sync python extensions/computer-use/scripts/gate.py --tier0

# Rust fmt, clippy (-D warnings), and unit tests:
uv run --no-sync python extensions/computer-use/scripts/gate.py --rust

# Real compiled native helper conformance & zero-orphan tests:
uv run --no-sync python extensions/computer-use/scripts/gate.py --real-helper

# Real Windows desktop GUI Oracle gate (spawns native Win32 testbed):
uv run --no-sync python extensions/computer-use/scripts/gate.py --tier1
```

## Known Limitations (v1)

- **Windows-only native backend**: macOS and Linux desktop helpers are not implemented in v1.
- **Non-atomic full-desktop GDI capture**: Windows GDI `BitBlt` cannot atomically freeze window movement between window enumeration and capture; target-window `PrintWindow` capture is preferred whenever working with a specific window.
- **Rolling screenshot retention**: once a screenshot commit prunes older files beyond `ICODE_CUA_SCREENSHOT_KEEP`, post-publish cancellation deletes the cancelled screenshot without restoring previously pruned history.
- **Vision prerequisite**: until host `ImageResult` lands, multimodal models inspect screenshots via `filesystem.read` (`view_image`).
