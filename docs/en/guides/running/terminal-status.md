# Show iCode's status in your terminal

When the iCode TUI runs inside a terminal supporting the Program Status Protocol (OSC 7501), iCode automatically reports its status—idle, working, waiting for input, done, or failed. Your terminal can surface this as a tab badge, status list, or notification so you can monitor progress from other windows.

Reporting is automatic and requires no configuration.

## What iCode reports

| Trigger | Reported state |
| --- | --- |
| Startup, interrupted turn, or cancelled workflow run | `idle` (waiting for your next message) |
| Reply or workflow run in progress | `working` |
| Waiting on you: tool approval, a question (including workflow node questions), or a retry/abort decision for a failed sub-agent or workflow node | `blocked` (message: tool name, question text, or failed task name) |
| Turn or workflow run completed | `done` (message: first line of the reply, if any) |
| Turn or workflow run failed | `error` (message: first line of the error) |

When multiple decisions are pending at once (such as two approvals, or an approval and a question), the status stays `blocked` until you respond to all of them, then returns to `working` and ends on `done` or `error`.

Creating or restoring a chat or workflow session, or switching between chat and workflow mode, clears the previous outcome. Quitting iCode sends a final `idle` report so finished runs stop notifying after you exit.

## Where it shows up

- **Terminal support**: Presentation is up to your terminal—check its documentation for OSC 7501 support. Unsupported terminals silently ignore the sequences.
- **Multiplexers**: Inside a terminal multiplexer (such as tmux), status reaches your outer terminal only if the multiplexer passes OSC 7501 through.
- **Supported entry points**: Reporting is enabled only in the native TUI (chat and workflow modes). Browser sessions (`icode serve`), headless runs (`icode run`, `icode workflow run`), and the ACP server (`icode acp`) do not emit OSC 7501 reports.

## Protocol fields (for terminal developers)

Each OSC 7501 report from iCode includes:

- Stable application ID: `app=iCode`
- State: `idle`, `working`, `blocked`, `done`, or `error`
- Wait kind (when `blocked` and applicable): `kind=permission` for tool approval, `kind=question` for a question (including workflow node questions)
- Short single-line message: tool name, question text, failed task name, or opening line of a reply/error
