# Structured Shell Pre-Judge

iCode can optionally inspect Bash commands with Tree-sitter and literal YAML rules before ordinary tool approval. It is **off by default** and returns only **ALLOW** (auto-approve shortcut) or **DEFER** (continue to normal approval); Pre-Judge never denies a command on its own. Existing hooks, the read-only shortcut, remembered approvals, and the pre-execution Shell Command Filter retain their normal behavior.

Structured `ALLOW` applies **only to Bash and Git Bash**; zsh (macOS default) and PowerShell (Windows default) always `DEFER` to ordinary approval. On macOS, launch with `SHELL=/bin/bash icode` to use Bash; on Windows, only calls made through the `git_bash` tool (available when Git Bash is installed) qualify.

Place `prejudge.yaml` in your trusted user configuration directory (`~/.chrys/prejudge.yaml` on macOS/Linux, `%APPDATA%\chrys\prejudge.yaml` on Windows). The policy applies across all agent profiles and workspaces using that configuration directory.

```yaml
schema_version: 1
mode: "shadow"
policy_id: example-v1
rules:
  - id: allow-git-status
    effect: allow
    target: command
    match:
      argv_exact: [git, status]
  - id: allow-echo
    effect: allow
    target: command
    match:
      argv_first: [echo]
```

## Matchers and modes

Each rule requires `effect: allow`, `target: command`, and **one** literal matcher under `match` (a non-empty list of literal strings; regexes, globs, and boolean logic are not supported, and unmatched commands default to `DEFER`):

| Matcher | Meaning |
| --- | --- |
| `argv_exact: [git, status]` | Full static argument list equals the exact sequence |
| `argv_first: [echo]` | First command token of the complete static argument list matches (single-element list) |

> Prefer `argv_exact` for commands with risk-bearing subcommands or flags: `argv_first: [git]` allows *all* static Git subcommands, including mutating or destructive ones. Matching uses literal command words without path normalization (`rm` does not match `/bin/rm`).

Control behavior with `mode` (quoted strings recommended; an empty file, `mode: false`, or unquoted `mode: off` disables Pre-Judge without loading Tree-sitter):

- **`"off"`**: Disabled.
- **`"shadow"`**: Logs proposed `ALLOW`/`DEFER` decisions without changing approval behavior. Parseable configs with invalid rules warn and stop observing.
- **`"enforce"`**: Applies eligible `ALLOW` shortcuts. Invalid configs fail to load.

In any mode, malformed YAML syntax raises an error naming the file at ordinary approval startup.

## Install the optional parser

`shadow` and `enforce` modes require the pinned parser packages in the same Python environment that runs iCode. Standard wheels and offline binaries omit these packages. The `off` mode does not need them.

The examples use Python 3.14. For a Python 3.15 installation, use `--python 3.15` with uv. The pinned tree-sitter version needs a C compiler to build from source on 3.15.

| Installation | Command |
| --- | --- |
| Source checkout | `uv sync --locked`, then run `uv run icode` |
| uv tool | `uv tool install --reinstall --python 3.14 --with tree-sitter==0.25.2 --with tree-sitter-bash==0.25.1 iCode-TUI` |
| pipx (with `iCode-TUI` installed) | `pipx inject iCode-TUI "tree-sitter==0.25.2" "tree-sitter-bash==0.25.1"` |

Verify the installed versions in that environment with `python -c "from importlib.metadata import version; print(version('tree-sitter'), version('tree-sitter-bash'))"`.

## Eligibility and isolated launch

Structured `ALLOW` triggers only when syntax coverage is complete, no sensitive target is touched, and **every executable command** matches an `ALLOW` rule:

- Dynamic expansions, redirections, globs, most control-flow constructs, wrappers (such as `command`, `env`, `time`, `eval`, or child shells), and directory-changing compound commands (such as `cd sub && git status`) all `DEFER` to ordinary approval (the existing read-only shortcut still applies after `DEFER`).
- For a quoted Bash here-document with clear boundaries, Pre-Judge treats the body as literal input and still checks the header and any commands that follow.
- Each iCode process can run up to four Pre-Judge launch checks at once. A cancelled check still counts until its filesystem read finishes. When all slots are busy, new commands follow ordinary approval (`reason=launch_check_busy`). A command already approved by Pre-Judge waits up to 250 ms for a slot to recheck its launch. If no slot opens, iCode stops the launch with a capacity error. Retry when the filesystem responds. A successful recheck is always required.
- Eligible commands run via `bash --noprofile --norc` with `BASH_ENV`, `ENV`, and `BASH_FUNC_*` stripped, so commands relying on shell startup scripts or inherited functions may behave differently.
- If any `PATH` entry or target executable is relative or inside a workspace (such as an activated project `.venv` or using your home directory as a workspace), structured `ALLOW` is skipped (`reason=untrusted_launch_context`) and the call falls back to normal approval. Keep trusted executables and search directories outside paths the agent can modify.

## Approval boundaries and policy lifetime

- **Skipped in `BYPASS`**: `BYPASS` mode (including `icode run` and `icode workflow run`) skips Pre-Judge completely, including shadow logging and file validation.
- **Approval order**: Mandatory sensitive-target checks run first. An eligible structured `ALLOW` or the existing read-only shortcut can satisfy `shell: require` before remembered approvals, the AUTO judge, or manual prompts. In `enforce` mode, if Pre-Judge detects a hidden sensitive target in decoded arguments or an uninspectable subshell/wrapper command, it routes the call to normal approval even under `shell: auto` or `rules: []`.
- **Human edits and command filter**: Commands edited and approved by a user are not re-evaluated by Pre-Judge or the judge model, but still pass through `before_tool_call` hooks and the pre-execution Shell Command Filter (see [Configure approval modes](./approval.md)). Pre-Judge is an approval shortcut—not a sandbox—and is independent of the `shell_filter: read_only` preset.
- **Process-level snapshot**: `prejudge.yaml` loads once per iCode process (or on the first switch to `MANUAL`/`AUTO` if started in `BYPASS`). `/new`, resuming chats, and switching agents do not reload it—**restart iCode** after editing the policy or installing the parsers.

## Shadow diagnostics

`shadow` mode evaluates the same eligibility rules as `enforce` without changing approvals. Diagnostics omit command previews and policy excerpts:

- **TUI**: Search for `shadow route=` in `logs/debug.log` under the iCode configuration directory.
- **ACP**: Set `CHRYS_OTEL=true` (leaving telemetry endpoints and sensitive-data collection unset) and inspect `otel/logs.jsonl` in the session directory.

In the logs, `policy_candidate` indicates whether rules matched, `route` shows whether structured `ALLOW` applies, and `decoded_sensitive_target=true` or `unresolved_carrier=true` indicates a detected sensitive target or uninspectable wrapper/subshell (which requires normal approval in `enforce` mode). `shell_review` shows why the shell command needs review, and `launch` shows whether iCode prepared an isolated launch or only previewed it in Shadow mode.
