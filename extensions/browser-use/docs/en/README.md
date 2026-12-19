# Using the browser in iCode

The main session shares one isolated browser. Each sub-agent call and workflow node activation gets its own browser. Side questions have no browser. Only navigation starts one. Opening a site after closing the browser starts a fresh temporary profile.

## Continue from the last result

1. Open a page with `browser_goto`. Check the tab in `[STATE]` and choose a control by its current reference in `[VIEW]`, such as `e12`.
2. Run 1–8 steps with `browser_act`. On the same tab and document, `*` marks a new or changed row compared with the complete rows shown in the previous view. Scrolling or truncation can expose a new row. Use a receipt to verify a submission.
3. Read `[STEPS]`. For `stale_ref`, pick a fresh reference from the accompanying view and resume only unfinished steps. For `uncertain`, check the destination page, record or receipt before retrying. Switch to a popup with `browser_tabs`. Handle a page dialog with `browser_dialog` according to the user's intent.
4. Read content with `browser_read(mode="text")` and continue at `next_offset`. Request `mode="snapshot"` for fresh references. For lists, use `browser_query` with fields and pagination. Narrow the scope and verify counts if you see `scan_capped`.
5. Finish with `browser_close`. If it returns `unavailable` and the slot remains reserved, the browser process tree has yet to confirm exit. Retry closing later.

## Local checks

From the repository root, run `uv run python extensions/browser-use/scripts/gate.py --tier0` for the plugin suite and `uv run python extensions/browser-use/scripts/gate.py --tier1` for four local browser scenarios. Add `--report <path>` to save results. Check skipped tests to verify Chrome and Node coverage. A cleanup failure blocks the remaining scenarios. The internal sets of 8 and 20 tasks measure project regressions only.
