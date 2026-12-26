# iCode Computer-Use Extension (`icode-computer-use`)

## Use Computer Use with Code

On Windows 10 or 11, Computer Use can read windows and control the desktop. Review the Python package and the native helper source before proceeding. The ZIP contains the Python extension only. Build the helper with Rust and the MSVC toolchain, then bind its absolute path in PowerShell 7.3 or later. Only bind a trusted executable in a location protected from replacement. The path binding does not pin the binary contents. Run these commands from the source checkout root.

```powershell
icode plugin validate ./plugins/computer-use/bundle
icode plugin pack ./plugins/computer-use/bundle --out ./computer-use.icode-plugin.zip
icode plugin inspect ./computer-use.icode-plugin.zip
icode plugin install ./computer-use.icode-plugin.zip --scope workdir --inactive
uv run cargo build --locked --release --manifest-path plugins/computer-use/native/cua-helper/Cargo.toml
$helper = (Resolve-Path ./plugins/computer-use/native/cua-helper/target/release/icode-cua-helper.exe).Path
$inputRef = 'helper=' + (ConvertTo-Json -Compress -InputObject $helper)
icode plugin configure icode/computer-use --scope workdir --consumer Code --attach extensions=extension/computer --bind-input $inputRef
icode plugin show icode/computer-use --scope workdir
```

Reload iCode in this directory. The attachment applies only to Code chat. Ask Code to list windows with `computer_list_apps`, then inspect a specific window with `computer_observe` in `ui_tree` mode. Review requests to send input, change apps or use the clipboard. Run `computer_close` to release the desktop.

Screenshots are saved locally. To also send them directly to a vision model, run `icode plugin configure icode/computer-use --scope workdir --set inline_screenshots=true` and reload. Screenshots can contain sensitive information. Close the tool before running `icode plugin disable icode/computer-use --scope workdir`.

The managed extension and the optional standalone wheel share the same implementation. Choose one per consumer to avoid tool name conflicts.

- **v1 Platform Support**: **Windows 10/11** (`native/cua-helper` Win32 UIA + GDI + `SendInput` backend). macOS (AX/Quartz) and Linux (AT-SPI/X11) native backends are planned for v2; non-Windows stub builds intentionally report `permission_ok=false` and are rejected by `icode-cua-setup --check`.
- **Zero host-kernel edits**: ships as a pure-Python wheel (`icode-computer-use`) plus a standalone single-file Rust native helper (`icode-cua-helper`). `icode-cua-setup` runs cleanly even without `chrys` installed.
- **7 strongly-typed scalar tools** (`0 anyOf` in JSON schemas):
  - Read-only (no approval required): `computer_list_apps`, `computer_observe`, `computer_wait`, `computer_close`
  - Mutating (approval required by default): `computer_act`, `computer_app`, `computer_clipboard`
- **1 compact turn context** (`computer_state`) and **0 global tool hooks**.
- **Desktop scope only**: browser automation stays on `browser_*` (`plugins/browser-use`).

## Optional standalone wheel installation

### Option A — Self-contained platform wheel (recommended for end users)

Build a single platform wheel that bundles the compiled `icode-cua-helper` binary inside `icode_computer_use/bin/` (end users need no Rust toolchain or separate setup step):

```bash
python plugins/computer-use/scripts/build_wheel.py --bundle-helper --build-rust --out-dir dist
uv pip install --python <iCode-environment-Python> --no-deps dist/icode_computer_use-0.1.0-py3-none-win_amd64.whl
```

### Option B — Pure-Python wheel + standalone helper setup

1. Install the pure-Python extension package into your iCode environment:

```bash
uv pip install --no-deps -e plugins/computer-use
# or from a built wheel:
uv pip install dist/icode_computer_use-0.1.0-py3-none-any.whl
```

2. Build or install the standalone native helper (`icode-cua-helper`):

```bash
# Build from a source checkout (requires Rust toolchain / cargo) and install into your private user bin dir.
# Note: the pure-Python wheel does not bundle Rust sources, so wheel installs pass --source-dir <path-to-cua-helper>
# or use --install-from with a prebuilt binary + SHA-256:
icode-cua-setup --build [--source-dir /path/to/plugins/computer-use/native/cua-helper]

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

Run `icode-cua-setup --check` in the Python environment that runs iCode. It prints the resolved file, selection source, SHA-256, protocol and missing capabilities. A legacy helper can pass the connection check while lacking features. An invalid explicit path or unsupported protocol fails the check. Upgrade both components and restart iCode before relying on new features.

## Standalone wheel profile setup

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
| `ICODE_CUA_HELPER` | *(auto)* | Standalone wheels only. Managed installations use the required helper input. |
| `ICODE_CUA_BLOCK_SYSTEM_INPUT` | `false` | Restrict actions to semantic UIA/AX refs only (malformed values fail closed to `true`) |
| `ICODE_CUA_ALLOW_ELEVATED` | `false` | Allow interacting with elevated/admin windows (malformed values fail closed to `false`) |
| `ICODE_CUA_ALLOW_AGENT_HOST` | `false` | Allow targeting ancestor/host windows of the running agent process (malformed values fail closed to `false`) |
| `ICODE_CUA_ALLOWED_APPS` | *(empty)* | Comma-separated exact process allowlist (overrides built-in blocklist only on exact token match; word-delimited prefix blocks such as `hyper-*` from remaining `ICODE_CUA_BLOCKED_APPS` rules still take precedence) |
| `ICODE_CUA_BLOCKED_APPS` | *(built-in)* | Extra blocked process tokens appended to built-in password manager / shell / UAC blocklist |
| `ICODE_CUA_BLOCKED_HOTKEYS` | *(built-in)* | Extra blocked canonicalized hotkeys (e.g. `ctrl+shift+q`; `win`/`cmd`/`command`/`super` all normalize to `meta`) |
| `ICODE_CUA_INCREMENTAL` | `false` | Opt in to differential action replies with a `delta_view` helper |
| `ICODE_CUA_LOCAL_REFRESH` | `false` | Opt-in display-only local UIA refresh on Windows (requires `ICODE_CUA_INCREMENTAL=true`; never used for verified checks) |
| `ICODE_CUA_GUARDED_ACTIONS` | *(empty)* | Comma-separated exact accessible button names requiring live `require` checks and UIA-only mode |
| `ICODE_CUA_REQUIRED_CHECKS` | *(empty)* | Comma-separated required check types (e.g. `edit.value,checkbox.checked`) for guarded actions |
| `ICODE_CUA_SEMANTIC_CONTINUATION` | `false` | Opt in to UIA-only continuation for verified same-root changes or passive, disjoint tool windows. Unknown relations and modal transitions still stop. |
| `ICODE_CUA_OP_TIMEOUT` | `120` | Per-operation deadline in seconds |
| `ICODE_CUA_START_TIMEOUT` | `20` | Helper startup deadline in seconds |
| `ICODE_CUA_CLOSE_TIMEOUT` | `8` | Graceful close deadline before process-tree kill |
| `ICODE_CUA_SESSION_IDLE_SECONDS` | `1800` | Auto-close idle session helper after N seconds (`0` disables) |
| `ICODE_CUA_INVOCATION_IDLE_SECONDS` | `90` | Auto-close idle sub-agent/invocation helper after N seconds (`0` disables) |
| `ICODE_CUA_SCREENSHOT_KEEP` | `50` | Rolling screenshot retention count per directory |
| `ICODE_CUA_LEASE_DIR` | *(user private)* | Override private desktop lease directory |

## Using a snapshot

Read `target` and `view_id` from `[STATE]`. `active` describes the foreground window, which can differ from the target. `mode=uia_only` means system input is disabled. `caps` comes from the running helper handshake. A legacy helper advertises `base`. Upgrade it before using `set_checked`, role-constrained waits or refs after an in-batch text wait.

Once a provider read or another checkpoint observes the target in the foreground, user activity monitoring continues through the action, its refresh and a requested follow-up screenshot. On `human_takeover`, end the turn. A completed action remains recorded even when its screenshot is discarded. A separate read-only observation remains available. An entirely passive background action retains its scope during capture. Without `continuous_capture`, the action result retains its confirmed state. Upgrade the helper or take a separate screenshot without replaying the action.

Prefer direct operations on `uia=invoke`, `uia=value` and `uia=toggle` controls. For example, given refs and a view ID from the same snapshot, send the following `computer_act` steps.

```json
{
  "view_id":"52da091ca5be",
  "steps":[
    {"op":"type","ref":"e2","text":"sample","clear":true},
    {"op":"set_checked","ref":"e3","checked":true},
    {"op":"wait_text","text":"Confirmed","match_role":"text","timeout_ms":2000}
  ]
}
```

- Use `timeout_ms` for waits and `amount` for scrolling. If you pass `view_id` on individual refs, all IDs must agree with the batch.
- Omitting `clear` appends on the UIA `ValuePattern` path; on HID typing fallback, insertion depends on the live cursor and selection. `set_checked` reads the live toggle state, skips an already satisfied request and checks the result after at most one toggle. Mixed and unreadable states stop the batch.
- `view_id` is optional for compatibility when a current UI tree view is published. Passing it detects stale snapshots even if a restarted helper reuses a short ref. Any non-deferred ref fails with `stale_ref` once no view is active (including after a screenshot or a failed observation). Each new published tree replaces the previous tree. A screenshot alone clears refs. Listing windows keeps the previous refs valid. An in-batch `wait_text` rechecks the remaining referenced controls against the matched sample. A standalone `computer_wait` publishes a new view.
- Use `match_role` with the role shown in the tree to avoid matching text inside an edit field. A match can predate the action. Check the actual receipt or expected state change.
- `[RESULT]` reports batch completion separately from the application outcome. `unreported` counts steps with no receipt. For `uncertain` or a lost reply, inspect the target before deciding what remains. Never resend the entire batch.
- After `human_takeover`, end the turn. The plugin blocks further actions, window management, clipboard writes and waits for that invocation, even after closing the helper or an automatic workflow `FRESH` retry (`scope.restart()`) that reuses the same invocation ID. Inspection and closing remain available. Resume only on a new user turn or a new invocation ID. If the host supplies no invocation ID, start a new session. Never switch to shell input.

- The helper checks for takeover again after reading foreground control properties, immediately before writing or invoking an action. If a target error accompanies `human_takeover`, keep the error for diagnosis and end the turn immediately. Unrelated desktop activity alone does not stop passive work on background controls.
- User activity during focus or keyboard validation takes precedence over a simultaneous target error. A positioning click may already have been sent when typing stops. After the final verified mouse or keyboard action, a change to the Windows input timestamp alone cannot distinguish software-generated events from typing in the same focused control. Leave the desktop idle until the tool returns.
- A double-click rechecks the live target before each press. If verification consumes the Windows double-click interval, the second press is withheld. Verify the effect of the first press. On `human_takeover`, end the turn. A saved image can outlive its frame ID after a disconnect. Observe again before using coordinates.
- The optional continuation policy requires a verified, enabled foreground target and the same root before and after the step. A new window must also be a non-active, non-elevated, non-activating tool window of the same process instance with disjoint bounds. Remaining steps cannot fall back to HID. Keep the option off to retain conservative stops and inspect the warning.

## Working with a window image

If `uia=no_actionable_refs` appears, inspect the image with `view_image` before choosing a location. `uia=partial` means the sample can omit controls. Use `computer_app(action="focus", window_id=..., screenshot=true)` for a fresh foreground window image. With `hid=focus_required`, focus and observe the target before issuing system input. With `hid=upgrade_required`, install a helper that advertises `targeted_hid`. Existing UIA-only policy still applies.

For a small control, pass the following arguments to `computer_observe`, replacing the window ID. The optional `region` requires the helper's `region` capability and uses unscaled window pixels in the order left, top, width, height.

```json
{"mode":"screenshot","window_id":"<current window id>","region":[120,80,160,72]}
```

Inspect the saved 320 × 144 image. Substitute the latest `frame_id` in this example for `computer_act` to address the center of the crop.

```json
{"steps":[{"op":"click","x":160,"y":72}],"frame_id":"<current frame id>","screenshot":true}
```

- With `frame_id`, use pixels of the saved file measured from its top left. The resulting screen origin can be negative on secondary displays. The plugin handles those offsets and the 2× zoom. Without `frame_id`, coordinates are physical screen pixels. Never apply DPI scaling.
- If Windows declines focus, ask the user to activate the window. Avoid repeated attempts or shell workarounds. Observe the foreground target again before continuing.
- Take one coordinate click, drag or scroll per call, even with screen coordinates. Request a fresh screenshot to check the result. A desktop-wide screenshot cannot establish an input target. The helper rechecks foreground identity, bounds, DPI and pointer hits.
- For typing without a UI ref, keys and shortcuts (including paste), use one step per fresh window `frame_id` with a helper that supports `keyboard_focus`. Use a value ref for multiline text. Request `screenshot=true` when typing a draft. Inspect the new image before sending Enter or Ctrl+Enter with its own fresh `frame_id`. A changed Windows keyboard target cancels input. Custom controls may share a single target, so check the conversation title and draft visually.
- On a completed action, `screenshot=true` requests a new target image and replaces prior UI refs. If capture fails, inspect the reported steps before continuing. Never repeat a submission based on a missing screenshot.
- `effect=unverified` indicates dispatched input. `effect=checks_verified` covers only the requested checks. `effect=unknown` warns about partial or inconclusive results. Confirm the recipient and draft before submission, then look for a fresh receipt.
- `[TIME]` includes local time, call duration and elapsed time since the first computer call in this invocation while the helper remains open. Debug logs include observation RPC, native capture and encoding, Python decoding and screenshot save times. Capture and encoding are part of the RPC duration.

### 窗口截图与输入

优先使用当前控件引用。界面缺少可用控件时，用 `computer_app` 聚焦目标窗口并指定 `screenshot=true`，再用 `view_image` 检查新图。需要放大时，给 `computer_observe` 传入 `window_id` 和 `region=[左, 上, 宽, 高]`，按原窗口像素裁剪并放大两倍。

给 `computer_act` 传入最新 `frame_id` 时，坐标从保存图片的左上角起算。省略时使用屏幕物理坐标。两种方式都无需手工换算 DPI。每次调用只做一次坐标点击、拖动或滚动，再看新图。`drag` 仅支持窗口内的内容拖拽，不支持通过拖动标题栏或窗口边框来移动、缩放窗口（窗口状态操作请使用 `computer_app`）；可识别的标题栏或边框拖拽会在按下前被拒绝。仅允许 UIA 的配置仍禁止系统输入。

聊天标题已匹配时跳过搜索。没有控件引用的输入、按键和快捷键（包括粘贴）每次都要单独调用，传入最新窗口截图的 `frame_id`，需要支持 `keyboard_focus` 的 helper。先确认标题和输入区，输入草稿时指定 `screenshot=true`。核对新图里的草稿和收件人后，用新 `frame_id` 单独按回车或组合回车。多行文本用可写控件引用。键盘焦点变化会中止输入，自绘界面可能共用同一个窗口句柄，仍需看图核对。

若在定位或键盘校验时发现用户接管，优先报告接管。打字停止时，定位点击可能已经发出。最后一次鼠标或键盘操作完成校验后，若焦点和指针保持不变，Windows 输入时间戳无法区分软件注入和在原控件中继续打字。请等工具返回后再操作桌面。聚焦失败时请用户将窗口切到前台，再重新观察。遇到 `human_takeover` 立即结束本轮，不要切换到命令行模拟输入。同一轮内仍可查看状态或关闭助手，等待、桌面操作和剪贴板写入会被拒绝，关闭助手或保留同一 invocation ID 的工作流自动 `FRESH` 重试（`scope.restart()`）也不会解除限制。收到新的用户请求或新的 invocation ID 后再继续。

助手在读取控件属性后检查目标是否进入前台。一旦检测到前台状态，接管检查持续到关联截图结束。全程被动的后台操作保留原监控范围。旧版助手不支持自动截图时，保留已确认的状态，升级助手或单独截图即可，不要重放动作。若回执同时包含目标错误和 `human_takeover`，请保留错误供排查，并立即结束本轮。被动操作后台控件时，无关的桌面活动不会单独触发接管。

`ok` 表示步骤已执行，`checks_verified` 只确认指定条件。提交前核对对象和内容，提交后检查新回执。截图失败或超时应先观察当前状态，避免重复提交。用 iCode 所在环境的 `icode-cua-setup --check` 核对实际加载路径、哈希和缺失能力。

## Incremental observations and postconditions

`ICODE_CUA_INCREMENTAL=true` opts into differential action replies with a `delta_view` helper. Native UIA still samples the target. Unchanged positions with identical display properties borrow the preceding payload and receive fresh refs. Python reconstructs a complete observation before verifying expectations. Only the rendered action view hides unchanged static labels. An explicit observation, a changed tree length, a missing baseline, truncation or an interrupted action leads to a full response. A corrupt delta is rejected. Inspect the target again before considering further input.

On Windows, enable `ICODE_CUA_LOCAL_REFRESH=true` together with incremental replies to try local UIA reads after semantic actions. A process-scoped WinEvent hook coalesces changes until the action boundary. The helper rereads interactive elements and changed labels. It can reuse unchanged static labels with distinct live window handles for up to eight rounds. Missing signals, structural changes, incompatible views or late changes trigger a full scan. `[SAMPLE] local:10/30 events=1` means ten entries reread from a thirty-entry view, with one dirty label. Counts describe the published sample only. This is a best-effort display optimization. Providers can omit events. Request an explicit full observation when in doubt.

### Verified preparation and stable selectors

On Windows use the exact app identifier or executable name, ignoring case. Titles never select a process. A window token and app identifier must agree if both are supplied. Use a window token to address one window of a process.

Text waits and post-action refreshes reuse the last observation limits for the same window. A skipped subtree or unreadable traversal edge makes the view incomplete. The truncation count is a lower bound. Incomplete views cannot prove a fresh receipt. Only a successful empty UIA string read sets the `value_empty` state. An empty value without this evidence remains unavailable for checks.

When the Windows helper advertises `checkpoint` and `ref_check`, use one `computer_act` to activate a preparation control, verify an intermediate status and fill the form. Supply the current `view_id` and use the original field refs. For example, when a preparation click should reveal a status label reading Ready, send:

```json
{
  "view_id": "current",
  "checkpoint": "Ready",
  "steps": [
    {"op":"click","ref":"e1"},
    {"op":"type","ref":"e2","clear":true,"text":"A12"},
    {"op":"set_checked","ref":"e3","checked":true}
  ],
  "expect": [
    {"role":"edit","ref":"e2","value":"A12"},
    {"role":"checkbox","ref":"e3","checked":true}
  ]
}
```

Use one named unprotected click. You can stop after the status check to inspect the new view or include one to six distinct UIA writes. Omit `expect` to derive an exact check for every assignment, or supply all field checks explicitly. Submission preconditions are never inferred. Use refs for existing fields. See below for delayed creation. The inserted `wait_text` counts toward the eight-step limit. It requires a unique exact text label absent from the starting view. A complete same-window sample must contain all remaining original UIA objects before any field is written. A stop preserves earlier effects. Inspect progress and never repeat the preparation blindly. Submit in a separate guarded call. To resume a partially completed form, use a normal batch for only the remaining writes and pass the current refs for every field to verify, including fields already filled.

With `ref_check`, an `expect` field may identify an observed value or toggle control by its original `ref` and `role`. A checkpoint pins every field this way, even for a unique role. A changed accessible name can be tolerated if you omit `name`. An explicit name remains an exact constraint. A replacement with identical text or coordinates cannot inherit a match by those properties. The helper compares UIA objects and returns evidence for one action only. Use the refreshed refs for `require`. For a receipt, use `role=text` and `new_text` without a ref.

Standard Windows push buttons before a checkpoint and automatic checkboxes use a bounded native button message after UIA and window identity checks. Other providers use their UIA patterns. Uncertain delivery stops the batch. Guarded submission keeps its live Invoke path. Human takeover and window transition checks remain active.

### Choosing a plan and waiting for new fields

The view identifies protected refs and required fields. A checkpoint on a click alone waits for a unique fresh exact label without inventing any follow-up actions. A missing or ambiguous condition should lead to another observation. Protected clicks still require a separate call and live checks.

With `new_field`, if a field does not exist until preparation, use `new_role` on its write without a ref. Use `edit` for `type` with `clear=true`, or `checkbox` for `set_checked`. An optional exact `new_name` maps to `name` in the corresponding expectation. For example:

```json
{
  "view_id": "current",
  "steps": [
    {"op":"click","ref":"e4"},
    {"op":"type","new_role":"edit","new_name":"Reference","clear":true,"text":"A12"}
  ],
  "checkpoint":"Ready",
  "expect":[{"role":"edit","name":"Reference","value":"A12"}]
}
```

The control must be absent in the initial view and resolve uniquely in a complete sample of the same window. A name change does not make an existing UIA object new. Replaced existing refs, disabled fields and ambiguous selectors cannot authorize a write. Use only the next published refs for submission.

On Windows `event_wait` uses process-scoped WinEvents to wake text and checkpoint waits. The helper still reads actual UIA state. It rechecks after at most 300 ms of silent waiting, or uses bounded polling when it cannot install a hook. Waits do not drain label changes needed for incremental observation. In the checkpoint step receipt, `new` counts newly bound controls and `wakes` counts observed event wakeups. A zero count is possible when the initial sample already matched.

### Guarded submission

`ICODE_CUA_GUARDED_ACTIONS=Submit Order,Confirm Purchase` protects those exact accessible names after trimming and lowercasing. It disables system input and requires clicks to be single named ref clicks. Set `ICODE_CUA_REQUIRED_CHECKS=edit.value,checkbox.checked` to require both types on protected actions. Without that list at least one live check is mandatory. Check types describe roles, not specific business fields. Use a stable exact name to disambiguate multiple controls of one role.

Send a separate `computer_act` with the current `view_id`, a single `click`, `require` for the current form and `expect` for the receipt. Example with illustrative references:

```json
{"view_id":"current","steps":[{"op":"click","ref":"e9"}],"require":[{"role":"edit","value":"A12"},{"role":"checkbox","checked":true}],"expect":[{"role":"text","new_text":"Submitted "}]}
```

The helper must support `live_guard`. Each live check targets one observed control in the same window. Failed, unreadable or ambiguous checks block the click. The helper rereads UIA values and button identity immediately before Invoke. This cannot make UI reads and an application transaction atomic. Verify the receipt even after a successful invocation. Name matching does not protect alternative submission paths or renamed controls.

Use `expect` on `computer_act` to verify multiple conditions against the same refreshed tree. Each rule uses a role and optional exact name. Choose one exact `value`, boolean `checked`, or substring `new_text` on a status label with role `text`. The last option requires a matching label whose full text was absent before the batch. A match proves an observed UI change only. A stopped batch, ambiguous selection or incomplete evidence cannot prove success. Checks run after the entire batch, so keep irreversible steps in a separate call.

## Security & Safety Boundaries

- **Physical Desktop Singleton**: Kernel-backed exclusive `DesktopLease` in a private user directory (POSIX enforces `O_NOFOLLOW`, UID ownership, and `0o700` mode; Windows uses `%LOCALAPPDATA%` with symlink rejection and `msvcrt.locking`) prevents concurrent processes from fighting over mouse/keyboard input.
- **Unforgeable Window Handles**: Windows are addressed via `w:<hwnd>:<pid>:<process_create_time>` so recycled HWNDs/PIDs never receive stray actions.
- **UIPI, Occlusion & Human Takeover**: Elevated windows fail with `elevated_target`; occluded clicks fail with `occluded`; physical user mouse/keyboard movement aborts in-flight HID batches with `stop_reason="human_takeover"`.
- **Closed Egress**: All tool outputs **and** `ToolError` messages pass secret redaction and section-spoof sanitization; UIA password fields redact to `[PASSWORD]`; full-desktop captures black-box visible blocked windows; `PrintWindow` failures never silently fall back to screen `BitBlt`.
- **Input Release & Process Cleanup Boundaries**: Cooperative dual-thread `cancel`, explicit `release_held_inputs` (+ Rust `Drop`), Windows kill-on-close Job Objects (never `CREATE_NO_WINDOW`), and late-spawn reaping. When a helper crashes, disconnects mid-action, or fails cleanup, the plugin surfaces the failure or unconfirmed release state (and blocks one subsequent admission if an earlier background release failure went unreported) rather than guaranteeing physical key/mouse recovery.

## Verification Gates

On Windows, run these commands from the repository root in the environment containing both editable packages. The host probe checks the installed entry point and its real tool schemas before adding any checkout paths. Supply the YAML path to check whether that profile enables `computer`. The standalone `icode-cua-setup --check` still probes the helper alone.

```powershell
uv run --no-sync cargo build --locked --manifest-path plugins/computer-use/native/cua-helper/Cargo.toml
$env:ICODE_CUA_HELPER = (Resolve-Path "plugins/computer-use/native/cua-helper/target/debug/icode-cua-helper.exe").Path
uv run --no-sync python plugins/computer-use/scripts/gate.py --check-host --profile "$env:APPDATA/chrys/agents/Computer.yaml"
```

Run GUI gates serially on an idle, unlocked Windows desktop. Tier 1 enables semantic continuation only in its test configuration, disables HID, and checks a normal batch, a replaced edit control, a blocking popup and a passive tool window. Exit code 3 indicates human takeover. Compare the reported helper path and SHA-256 across runs.


```bash
# Pure side-effect-free Tier 0 (unit, policy, fault injection, real host bind_extension):
uv run --no-sync python plugins/computer-use/scripts/gate.py --tier0

# Rust fmt, clippy (-D warnings), and unit tests:
uv run --no-sync python plugins/computer-use/scripts/gate.py --rust

# Real compiled native helper conformance & zero-orphan tests:
uv run --no-sync python plugins/computer-use/scripts/gate.py --real-helper

# Real Windows desktop GUI Oracle gate (spawns native Win32 testbed):
uv run --no-sync python plugins/computer-use/scripts/gate.py --tier1
```

### Live trajectory regression

On an idle Windows desktop with the editable extension, a configured `Computer` profile and `ICODE_CUA_HELPER` pointing to your test build, run from the repository root. Each live run invokes `icode run` using your configured model and can incur provider charges. The harness uses a fresh Win32 form, restricts the helper to Python windows and disables HID. Use a dedicated test desktop. Stop on takeover.

```powershell
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py false --record full.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py true --record delta.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py replay --record delta.json --baseline full.json
```

Replay scores the saved fixture evidence and the local iCode session without executing any tool. Use `--sessions` for a custom session directory. Each order must have its own verified form and subsequent fresh receipt. The fixture independently checks ordered text, counter, checkbox, exact submission count and receipts. A final answer alone cannot pass. Compare `view_chars` (characters after each `[VIEW]`), `calls`, `requests`, provider `input_tokens` and `turn_ms` only for successful pairs with the same model and helper hash. Include interrupted runs separately. Records contain session IDs and synthetic fixture data, so keep them local.

To compare Windows sampling strategies with identical guards and delta replies, use `guarded` and `local`. Alternate their order and use fresh filenames per pair. Add `--fixed-path` to both live commands to request one list, one observation, six action batches and close. The model may still deviate. Replay rejects comparisons across prompt variants. Replay compares tool time only when both runs pass with matching tools, model, request count, helper and delta count, and the local run actually reused labels. Always report the success denominator and end-to-end time independently.

```powershell
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py guarded --record guarded1.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py local --record local1.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py replay --record local1.json --baseline guarded1.json
```

For a paired comparison of model requests, run both variants against the same helper and profile. Both use local refresh and the same protected submission checks. `local` requests six action calls, `staged` requests four. The fixed-path prompt controls the comparison and does not measure how often an unconstrained model discovers the feature.

```powershell
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py local --fixed-path --record separate.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py staged --fixed-path --record staged.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py replay --record staged.json --baseline separate.json
```

Pair comparison requires both ordered tasks, verified checkpoints on the staged path, two live guarded invocations and the planned tool sequence. `passed` on the comparison means fewer model requests. Inspect `turn_ms` separately and include interruptions in overall success rates.

### Natural task regression

Run both scenarios against each build on the same model and an idle Windows desktop. Use a fresh file per run. Both prompts describe the business task only. The dynamic form creates its edit field 350 ms after preparation and removes it on submission. The test never prescribes a tool path.

```powershell
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py natural --record regular.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py dynamic --record delayed.json
uv run --no-sync python plugins/computer-use/scripts/agent_regression.py replay --record delayed.json --baseline prior-delayed.json
```

Select the iCode model with `--model PROFILE`. Use the same prompt and settings across builds. Compare total input (including cache hits) plus output tokens, requests started and turn duration. Count checkpoint attempts, dispatches with step reports, and confirmed intermediate labels separately. A click alone never counts as a multi-stage write. Count `proposals` separately from `verified_batches`. Report the proportion of sessions with at least one verified checkpoint and the fraction of orders covered. Score success independently using the test form, both ordered receipts, live checks on both submissions and absence of takeover. Extra inspection tools count toward cost. A pair reports timing differences only if both tasks passed.

## Supported Scope & Explicit Boundaries (v1)

The following boundaries are intentional v1 design contracts, not implicit guarantees:

- **Platform, packaging & binary binding**:
  - Only **Windows 10/11** (`Win32 + UIA + WinEvent + Job Objects`) has a native desktop helper in v1; macOS and Linux can install/import the Python package and run non-native tests but have no desktop backend.
  - Managed plugin installs (`--bind-input helper=...`) bind the helper by absolute `.exe` path only and do not pin its SHA-256 hash at runtime; standalone `icode-cua-setup --install-from` enforces HTTPS (including redirects), `--sha256` on remote downloads, and a **64 MiB** binary cap (`--no-probe` skips handshake verification for headless/cross-arch staging).
  - `build_wheel.py` auto-derives wheel platform tags for Windows targets only; non-Windows or cross-compiled builds require an explicit single matching `--platform-tag` (single-platform native wheels reject `any` and multi-platform tags).
- **Invocation scoping, single-start driver & single-loop registry**:
  - Main chat (`turn`) holds one session-scoped helper across turns; `sub_agent` and `workflow_node` get invocation-scoped access under the same singleton desktop lease (concurrent active owners fail fast with `lease_busy`; idle helpers from another owner are reclaimed); `side_question` and unknown invocation kinds are rejected with `unavailable`.
  - Each `HelperDriver` instance represents one subprocess lifetime and is not reusable after close or failure (`ComputerRegistry` always constructs a fresh driver). Standalone `HelperDriver.close()` returns without raising if the subprocess had already exited before `close()` was invoked (preserving direct-caller compatibility), while `peek_shutdown_error()` and `ComputerRegistry` always surface unconfirmed in-flight input release.
  - A live `ComputerRegistry` serves one running event loop at a time; switching to a new loop is supported only after the previous loop has closed.
- **Cooperative single-desktop lease & process cleanup**:
  - `DesktopLease` is an advisory kernel file lock coordinating cooperative iCode processes under the same OS user account on one interactive desktop. It does not defend against hostile same-user processes or multi-session RDP virtualization. On Windows, `DesktopLease` rejects symlinks/junctions and uses `msvcrt.locking`, but does not inspect or modify NTFS ACLs—callers overriding `ICODE_CUA_LEASE_DIR` must supply a private local directory.
  - Best-effort `atexit` teardown calls `terminate_all_sync()`; abrupt parent death is backed by Windows kill-on-close Job Objects, Linux `PR_SET_PDEATHSIG(SIGKILL)`, and a macOS pipe watchdog. If a child process cannot be terminated, the registry intentionally retains quota and `DesktopLease` until exit is confirmed. Event-loop liveness queries (`is_open` / `alive`) never block on slow termination or `taskkill` fallbacks and stay conservatively alive while rundown probes run.
  - Native helper JSONL framing bounds inbound requests to **1 MiB**, outbound replies to **32 MiB** (decoded screenshots to **24 MiB**), queue depth to **16**, and internal startup init to **10 s**.
- **Human takeover detection & process-local admission notices**:
  - Windows human takeover detection uses `GetLastInputInfo` plus a **12 px** cursor delta (no global low-level `WH_MOUSE_LL`/`WH_KEYBOARD_LL` hook); cursor micro-movements (`<= 12 px` without a tick change) and third-party synthetic input ticks are OS physical limits, and after the final confirmed HID send a tick change alone cannot distinguish software-injected messages from user typing in the same focused control.
  - `TakeoverGate` is in-memory and one-shot within the current host process—it blocks the next desktop admission once after an unreported input-release failure (including background cancel, idle reclaim, or host `ExtensionScope.aclose()`), without cross-process persistence or proving the user physically inspected the desktop. `human_takeover` stays latched for the entire host `invocation_id` across helper closes and automatic workflow `FRESH` retries (`scope.restart()`), bounded in memory (FIFO 512 entries); resuming requires a new user turn or a new `invocation_id`.
- **Asynchronous OS, capture & clipboard boundaries**:
  - `computer_app(action="close")` sends `WM_CLOSE` and returns the live post-action window list without inferring whether the application exited, minimized to tray, or opened a save dialog—the model inspects `[STATE]`/`[VIEW]`. On forceful kill, helper crash, or an unkillable child process, the plugin reports `confirmed` / `failed` / `unknown` and process exit status honestly rather than promising physical key/mouse recovery.
  - Native capture enforces **8192 px** per axis and **16,000,000 pixels** (~64 MiB BGRA) total (half per axis / quarter pixels for 2× `region` crops); larger multi-monitor desktops must scope `computer_observe` to a specific `window_id`. Target-window capture uses `PrintWindow(PW_RENDERFULLCONTENT)` without silent fallback to screen `BitBlt`; DRM/anti-capture (`WDA_EXCLUDEFROMCAPTURE`) or custom swapchain surfaces are OS rendering boundaries. Full-desktop `BitBlt` masks visible disallowed windows non-atomically between enumeration and capture.
  - Inline vision attachments (`inline_screenshots=true`) apply only when the model advertises `vision`, PNG size is `<= 8 MiB`, and pixel area is `<= 80,000,000` pixels; larger screenshots are still saved to disk and referenced by path.
  - `computer_clipboard` supports plain Unicode text (`CF_UNICODETEXT`) only: max **32,000 chars** on write and **65,536 UTF-16 code units** on read (surrogate-safe, marked `[truncated]` when cut). It does not read/write rich formats or retry concurrent `OpenClipboard` contention.
- **Defense-in-depth policy filters (not an OS sandbox)**:
  - `DEFAULT_BLOCKED_APPS`, `DEFAULT_BLOCKED_HOTKEYS`, environment/inline secret redaction regexes, and `HOST_CHAIN_BOUNDARY_EXES` are defense-in-depth safety filters rather than a hardened sandbox against renamed binaries, custom shortcuts, or novel secret formats. Host self-protection snapshots ancestor PIDs at helper startup and does not track dynamically reparented host windows created later.
  - `ICODE_CUA_ALLOWED_APPS` exact entries override only identical blocked tokens; word-delimited safety prefix blocks take precedence and log a diagnostic warning when shadowing an allowlist entry. `ICODE_CUA_*` environment settings are snapshotted at load/configure time (no runtime `os.environ` hot-reload).
- **Input, view, verification & experimental flags**:
  - `drag` is restricted to in-window content (`HTCLIENT`, `HTHSCROLL`, `HTVSCROLL`; 200 ms `WM_NCHITTEST` fail-closed); window chrome, caption buttons, `HTNOWHERE`, and hit-test timeout/errors fail closed before mouse-down. Client-drawn custom title bars that report `HTCLIENT` remain guarded only by post-move frame geometry checks.
  - `type(ref=...)` appends when `clear` is omitted only on the `ValuePattern` path (HID fallback depends on target caret/selection); non-text and select-only controls (buttons, checkboxes, select-only ComboBoxes without writable `ValuePattern`) are rejected with `blocked` before clicking. Multiline text (`\r`/`\n`) is rejected on HID typing and requires a writable UIA `ValuePattern` ref.
  - Raw keyboard steps require a fresh `frame_id` (1 step per call) and verify Win32 `GUITHREADINFO.hwndFocus`; single-HWND custom-rendered apps (Chromium/Electron/Qt/canvas) share one focus HWND across internal widgets, so visual verification of the target and draft remains the model's responsibility.
  - `view_id` is optional only while a current UI tree view is published; any `observe` (including screenshot-only or failed lookup), `act`, `app`, or `wait` invalidates prior refs on both driver and helper, whereas `list_apps` preserves them. Custom `max_depth`/`max_elements` from the last UI tree observation stay bound to that `window_id` across ref invalidations so same-window `computer_wait(until="text")` and `computer_app` refreshes keep them, resetting to default (`14/150`) for other windows.
  - `require`/`expect` live UIA reads and `Invoke()` cannot form an atomic application transaction; password fields redact to `[PASSWORD]` and are unverifiable; `wait_text`/`checkpoint` require visible (`width > 0 && height > 0`) `text` labels; truncated trees or local refreshes are never accepted as proof.
  - Opt-in experimental flags (`ICODE_CUA_INCREMENTAL`, `ICODE_CUA_LOCAL_REFRESH`, `ICODE_CUA_SEMANTIC_CONTINUATION`) are disabled by default and fail closed back to full UIA walks or conservative batch stops; `ICODE_CUA_LOCAL_REFRESH` is display-only (never used for `expect` / `checkpoint` / `require_full_refresh`) and falls back to a full UIA walk on structural, focus, selection, child-item, or unknown-HWND events.
- **Rolling screenshot retention**:
  - Normal tool calls per owner are serialized under `_Slot.lock`. Retention ordering follows atomic publish sequence seeded from existing filenames (protecting against system clock rollbacks within one process), without cross-process locking on a shared screenshot directory or cross-caller commit-order promises for direct unserialized `save_screenshot` calls. Stale `.part` files are swept after 600 s on subsequent saves. Cancellations before commit roll back the unpublished screenshot without pruning prior history; once a save commits and begins retention pruning under `ICODE_CUA_SCREENSHOT_KEEP`, a late cancellation keeps the newly committed screenshot so retention never drops below the kept newest file.
- **Vision prerequisite**: until host `ImageResult` lands, multimodal models inspect screenshots via `filesystem.read` (`view_image`).

### Out of Scope / Non-Goals (v1)

To keep the v1 contract bounded, predictable, and free of speculative heuristics, the following rare, synthetic, or external-engine scenarios are **intentionally out of scope** for v1:

- **Synthetic multi-loop / degraded-executor lifecycles**: Running the registry across concurrent event loops, injecting artificial single-worker `ThreadPoolExecutor` starvation during loop teardown, calling `HelperDriver` standalone after process death, or concurrently interleaving `terminate_sync()` with `await close()` outside `ComputerRegistry` ownership.
- **Guaranteed containment under hostile or broken OS primitives**: Defending against hostile same-user processes, cross-session RDP virtualization, NTFS ACL enforcement on user-overridden Windows `ICODE_CUA_LEASE_DIR`, or synchronous OS-barrier liveness guarantees when Windows Job Objects fail and degrade to fallback probes.
- **OS/app semantic inference & transactional UI guarantees**: Inferring whether an application closed, minimized to tray, or opened an unsaved-changes dialog after `WM_CLOSE`; retrying concurrent `OpenClipboard` contention; making UIA `require`/`expect` + `Invoke()` atomic with application transactions; or detecting sub-12 px cursor jitter, third-party synthetic input ticks, or client-drawn custom title bars that report `HTCLIENT`.
- **Strong consistency guarantees on default-off experimental flags**: `ICODE_CUA_INCREMENTAL`, `ICODE_CUA_LOCAL_REFRESH`, and `ICODE_CUA_SEMANTIC_CONTINUATION` are best-effort opt-in optimizations that fail closed to full scans or conservative stops; providers that omit WinEvents are outside local-refresh guarantees.
- **Universal packaging & concurrent multi-process setup/storage**: Universal or multi-platform native wheel synthesis, automatic macOS min-OS binary probing, concurrent package-manager locking in `icode-cua-setup`, or cross-process locking/commit-order guarantees when external processes share one screenshot directory.
