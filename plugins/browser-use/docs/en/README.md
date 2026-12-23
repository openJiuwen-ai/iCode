# Browser Use (`icode/browser-use` v0.3.0)

Run short JavaScript inside a sandboxed pure-Rust `boa_engine` (`=0.22.0`) helper isolated by Windows 11 x64 L2 AppContainer + JobObject, talking over a strict length-bounded JSON-Line proxy protocol to a trusted Python CDP browser service over an isolated local Chrome instance.

## Tools & Components

- `browser_open(url, tab_id?)` — launches isolated Chrome on demand and navigates (`requires_approval=True`).
- `browser_query(tab_id, code)` — executes read-only async JS (`<= 16 KiB`); write methods are statically unreachable.
- `browser_run(tab_id, code, purpose)` — executes approved write async JS (`<= 4 KiB`, max 16 writes, `requires_approval=True`). `purpose` is displayed on the approval card only and is never passed into the deterministic driver.
- `browser_close()` — closes the owner's browser and confirms process-tree + temp profile cleanup.
- `browser_state` — read-only cache context (never launches Chrome).
- `skill/browser` — workflow guidance for model-written JS.

## Install & Configure (Default Disabled)

```bash
icode plugin install plugins/browser-use/bundle --scope workdir -C <workdir> --select skill/browser
icode plugin configure icode/browser-use --scope workdir -C <workdir> \
  --consumer Code \
  --bind-input helper="\"<absolute-path-to-browser-js-helper.exe>\"" \
  --attach extensions=extension/browser
```

Disable or uninstall cleanly at any time with `icode plugin disable icode/browser-use` or `icode plugin uninstall icode/browser-use`.

## Explicit Contract Boundaries

- **Enforced by driver**: URL/origin allowlist + non-global IP denial + **strict default-deny write origins** (`ICODE_BROWSER_WRITE_ORIGINS` must explicitly list exact `scheme://host[:port]` origins; empty list denies all writes even when `allowed_origins` or loopback access is enabled); CDP `Fetch.enable(resourceType="Document")` for top-level navigation, HTTP `3xx` redirects, and same-session iframes; download denial; sensitive field redaction (including `href`/`src`/`action`/`formaction` query credentials/tokens); JS entry promise settlement revokes new proxy calls immediately; **action-scoped native activator binding & browser-side CDP context proofs** (classifies each operation before checking dependencies so plain `fill()`, editing `press()`, `type="button"`, and checkboxes never depend on unrelated named form targets; binds effective `form*`/`link*` and verifies non-reserved named targets across the complete `Page.getFrameTree` + per-frame isolated worlds — including root `window.name` and closed Shadow DOM child frames — while rejecting OOPIF/opener/ambiguous/incomplete coverage fail-closed; `type="button"` → `type="submit"` upgrades stop pre-press; async `prepareFocus` drains microtasks before `press`/`fill`); **two-phase press terminal authority** (mouse and editing keys enter `pressed_unverified` with zero release authority until explicit post-press verification via `verifyClickAfterPress`/`verifyKeyAfterDown` plus browser-side `verify_focus_same_document` for `Tab`/`Shift+Tab`, distinguishing closed-root child-frame focus from local focus; cancel, timeout, conflict, or `mousedown`/`keydown` dialog synchronously enters `destroy_only`, suppresses release, records `unknown` on the owner ledger, and quarantines/destroys the disposable Chrome instance); **unbypassable write halt** (any write rejection inside `_execute_write` unconditionally latches `_halted_writes_reason` — clean `not_sent` lets JS `catch` perform safe reads only, while any subsequent write/`finally`/`tab.close()` fails with `write_halted` and zero second dispatch); mandatory non-empty `run_id` + `seq > 0` across all 7 write ops (no empty fallback); mandatory completion decoders (malformed inner replies become `unknown`, halting subsequent writes with zero auto-replay); owner-level ledger (`MAX_RECORDS=32`, refuses new writes when full, survives close/quarantine/reopen); unconfirmed browser exit retains quota and blocks slot overwrite without affecting other owners; effective `<optgroup>` disabled state & unique `<option>` selection without `el.value` fallback; budget-first strictly valid JSON receipt preserving all `actions`; live `tab.title()` with cached `browser_state` annotation and non-reusable instance-scoped tab IDs.
- **Outside driver scope**: Page-initiated subresources (`img`/`script`/`fetch`/`XHR`), multi-process OOPIF child sessions, synchronous pre-creation freezing of `target="_blank"` popups, `MutationObserver`, `FormData` emulation, CSS clipping emulation, closed Shadow DOM internals, and negative `state: "gone"` waits.
- **v0.3 explicit write restrictions (positive allowlist)**: **All real `Enter` keys (`Enter`/`Return`/`NumpadEnter`/`\r`/`\n`, including on `<textarea>`)**, control characters (`< 0x20`/`0x7f`), `Space` (`" "`/`"Space"`/`"Spacebar"`) activation on buttons/non-text controls, clicking SVG `<a href>`/`xlink:href` links, and non-reserved named targets whose unique same-origin `contentWindow` cannot be proven are rejected pre-wire (`unsupported_capability` / `invalid_input`, `not_sent`, writes halted); use `node.fill("line1\nline2")` for multiline text and explicit `click()` on the target HTML control instead (decorative `<svg>` inside HTML `<button>` remains supported; space/editing keys only on plain text `<input>` and `<textarea>`, and `Tab`/`Shift+Tab`/`Escape` remain allowed **within the same document** — shifting focus into an `iframe` suppresses `keyUp` and quarantines). Ordinary `fill(text)` enforces a same-call `preFocusValue` guard (value changes during focus including auto-formatting are conservatively rejected `not_sent`; selection-only `autoSelect` remains allowed) and does **not** guarantee cross-call original-text preservation. Sites requiring native `Enter` `keydown` events are an explicit v0.3 capability loss.
- **Physical limits**: Side effects already fired inside synchronous `pointerdown` handlers before `verifyClickAfterPress` cannot be undone outside Blink; destroying the instance prevents `mouseReleased`/`click` and records `unknown`. Under multi-axis product grading (D1), any wrong-destination POST is always classified as `wrong_execution` (`business_passed=False`), never overridden by driver honesty or script halt.
- **Platform**: Windows 11 x64 only (non-Windows platforms fail closed until equivalent OS kernel sandboxes are implemented).

See [../../SUPPORT_MATRIX.md](../../SUPPORT_MATRIX.md) for the complete G4 scenario matrix (`T06–T12`, `S01–S06`).
