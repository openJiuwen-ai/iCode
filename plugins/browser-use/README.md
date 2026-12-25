# Browser Use v0.3 (Controlled Read/Write + Single-Owner Release)

Runs short JavaScript inside a pure-Rust `boa_engine` (`=0.22.0`) helper isolated by a Windows L2 AppContainer + JobObject sandbox, speaking a strict length-bounded JSON-Line proxy protocol to a trusted Python CDP browser service over an isolated local Chrome instance.

## Current Milestone Scope
- **v0.3 Scope**:
  - Exported tools: `browser_open`, `browser_query`, `browser_run`, `browser_close`
  - Exported context: `browser_state` (read-only cache; never launches Chrome)
  - Runtime scope: `session`
  - `default_enabled: false`
  - Full capability & risk boundary matrix (`T06–T12`, `S01–S06`): [SUPPORT_MATRIX.md](SUPPORT_MATRIX.md)
  - User & contract guides: [docs/en/README.md](docs/en/README.md) · [docs/zh-Hans/README.md](docs/zh-Hans/README.md)
  - Writes are **default-deny**: `ICODE_BROWSER_WRITE_ORIGINS` must explicitly list exact `scheme://host[:port]` origins.
  - `browser_close()` confirms process-tree exit before releasing quota and surfaces `cleanup_warning` if OS file locks defer temp profile deletion (`profile_cleanup_pending`) or an in-flight op exceeds `close_deadline` (`close_pending_operation_in_flight`).

## Navigation & Network Boundary (Explicit)
- **Enforced by driver**: `validate_url` / `validate_url_async` plus CDP `Fetch.enable(resourceType="Document")` govern driver-initiated top-level navigation (`browser_open`), HTTP `3xx` document redirects, and same-session iframe document loads. Disallowed origins and non-global / loopback / private IP destinations are blocked before network send (0 HTTP hits). Automatic downloads are denied fail-closed.
- **Explicitly outside driver scope**: Page-initiated subresources (`img`, `script`, `fetch`, `XHR`, stylesheets, media) and multi-process out-of-process iframe (OOPIF) child sessions are governed by isolated Chrome and host network policy. `target="_blank"` popup attachment via `Target.targetCreated` is asynchronous best-effort (popups to disallowed origins are closed on attach or top-level navigation, not synchronously frozen before target creation). The browser-use driver does **not** act as an L7 egress firewall.

## First Delivery Platform
- Windows 11 x64 (`sandbox_win32.py` L2 AppContainer + JobObject).
- Non-Windows platforms fail closed with `BrowserError("unavailable", ...)` until equivalent OS kernel sandboxes are implemented and verified.

## Build Native Helper
```sh
cargo build --release --manifest-path plugins/browser-use/native/browser-js/Cargo.toml
```
On Windows, pass the compiled `browser-js-helper.exe` via `--bind-input helper=<path>` when configuring `icode/browser-use`.
