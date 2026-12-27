# TUI development

Read the [repository rules](../../../../AGENTS.md) first.

## TUI boundaries
- Keep widgets independent of Screens at runtime and concrete widgets out of main-screen controllers. Use the existing ports and adapter.
- Refresh live chrome on locale changes. Pass prose as substitutions in fixed markup templates. Convert Textual colors for Rich. Resolve composite and alpha colors through component styles.

## Protect user input and output
- Textual can interpret dynamic strings as markup. Render them literally. Markup escaping still lets terminal control characters through, so sanitize external text for display and keep the original for copying.
- Never replace a live draft with a snapshot taken before an await. Preserve reference identity through history, undo and redo. Expand bound references on copy or cut. A typed lookalike stays literal. If expansion is rejected, preserve the draft, selection and clipboard. Test what gets copied and submitted across drafts.
- On failed startup restore, including browser sessions, cancel the screen's pending restore and await engine reset before offering a choice.

## Textual traps
- Message dispatch visits each class in the MRO. If a handler performs the base behavior itself, call `prevent_default()` first to skip later classes. `stop()` only stops bubbling. A control consuming a click needs both. Never shadow `MessagePump._running` on a widget. Private handlers take precedence. Watchers use ordinary lookup and both private and public watchers run.
- Even `on_mount` can run after children were pruned. Use `composed_live(owner)` before touching children and recheck after awaits. A mount can silently fail. Verify attachment before reporting success.
- Cancellation during removal can break the message loop. Use the shielded helpers in `util/removal.py` even in EventBus handlers. Recheck prerequisites under structural locks. Move focus off a departing subtree without scrolling and batch removal and remount to avoid scroll jumps.
- Never hold `widget.prevent()` across an await. It suppresses messages app-wide. Use `messages_disabled` to scope suppression to the target pumps and avoid overlapping blocks for the same pump and type.
- Use `exit_on_error=False` for recoverable workers so a failed refresh cannot exit the App. Handle failures inside the worker or when awaiting it.
- Unsubscribing leaves queued callbacks alive. Reject stale deliveries and release pending state if scheduling fails. `call_after_refresh` can run before sizing.
- `dismiss()` pops the top screen, so require `screen is app.screen`. Dismissal can precede the result callback. Tie cleanup to resource ownership and guard against a second decision.
- Screen `CSS_PATH` is global. Non-default stylesheets can override even important defaults. Scoped selectors missing the defining class may match descendants only. A widget mounted hidden may miss Show. Pause UI timers on Hide or the first hidden tick. Resume on Show. Avoid `is_on_screen` for paint checks because it can trigger layout.

## Keep local interactions independent of history size
- Focus, overlays, bindings and small panels must never restyle, recompose or relayout MainScreen. Do not recompose covered widgets. Let modal loading paint before heavy I/O. Keep CSS scoped and test global style changes with a populated transcript. Skip unchanged updates and refresh footer bindings only on real changes while current. Theme changes get one global repaint without recomposition.
- Hide with `widget.display`, not CSS classes. Use the no-layout visibility helpers for frequently toggled fixed chrome. Give fast-changing labels fixed width and `update(..., layout=False)`.
- Batch replay and throttle streaming without losing the last update. Stream main chat answers and readable reasoning, but show nested answers only as complete segments. Preserve the deliberate jump to the bottom on final answers and error, interrupt or retry banners even after manual scrolling.
- Read history without forcing a full mount. Merge pending and mounted entries in transcript order.
- UI idle can precede save and after-turn hooks. Never freeze during the engine's active turn lifecycle. Request absorption after the final update of large late mounts and idle reclamation after awaited removal. Register cache-heavy participants or prove retained memory stays in budget. Retained threads can pin the App via stderr.

## Verify at the UI boundary
- For performance tests exercise real events on a populated transcript. Arm performance spies only after `screen_is_settled`. Check for unwanted MainScreen restyles and layout passes and Footer recomposition.
- Pilot drains handler messages but leaves workers, timers and layout outstanding. Wait for the asserted state. Use `click_when_settled` and `resize_when_settled` to avoid acting on stale coordinates. Never poll with `pilot.pause()`. Use `MAIN_SCREEN_BUILD_TIMEOUT` when the wait includes startup of MainScreen.
- Tests asserting the entire mounted tree must wait for replay completion.
- Dispatch caches handlers per class. Patch a fresh subclass before first dispatch and pair negative assertions with a positive control. Use `real_css_parse` when shared parses could mask a cache regression. Set input selection explicitly after focus.
- Assert rendered text from the Visual. Under `run_test()`, stdout acts like a TTY. Use `Console(force_terminal=False, _environ={})` for assertion output. Pin color depth and trim cell padding for style comparisons.
- Harness Apps outside `tests/app/tui` need `TuiVariableDefaultsMixin`. Merge theme defaults when overriding them.
- Local bootstrap can patch installed Textual files. CI applies runtime patches only. Never import patch-added symbols in tests. On upgrades recheck all patches and private adapters. Version guards can silently disable behavior. Exercise shutdown, mouse recovery, tabs, undo, history scrolling and cross-widget selection.
