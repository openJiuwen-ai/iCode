# Configure models

A model profile stores the connection settings for a model service. This guide covers creating, cloning, editing, switching, and deleting model profiles in the TUI so you can switch models across tasks without re-entering connection parameters.

While F4 saves your changes, you can’t edit the form or switch profiles. If you press **Esc**, click "Close" or click outside the window, F4 waits for the result. A successful save closes the window and reloads the profiles. If the save fails, the window stays open so you can copy or revise your draft.

Editing a profile preserves a newer default chosen in another window and a plugin default that is unavailable in this project. If another window edited the same profile and you see a conflict, keep a copy of your changes, reload the profiles and apply your changes to the latest version.

## Open the model configuration window

Open the "Model Configuration" window in any of these ways:

- Press **F4**.
- Click `f4 Models` at the bottom of the interface.
- Enter `/models` in the input field.

The list on the left shows existing profiles, and the form on the right shows the selected profile.

While a task is running, the window opens in read-only mode. Wait for the task to finish before making changes.

## Manage model profiles

### Create a model profile

1. Click "New".
2. Enter a "Profile Name", such as `My Model`.
3. Select the "Provider" and "API Style". Only OpenAI and DeepSeek (OpenAI) offer `Chat Completions` and `Responses`; check your provider's docs to pick the right one (DeepSeek's server-side `web_search` requires `Responses`).
4. Fill in "Base URL" and "API Key" as needed (leave blank to use the default address and environment variable shown in gray), then enter the model ID. Click "Fetch" next to "Model" to pick from the service's model list; if "API Key" uses a `{{!command}}` placeholder, fetching is disabled and you must enter the model ID manually.
5. Set "Max Context Window" and "Max Output Tokens" according to the provider's documentation.
6. Adjust "Streaming", "Vision Model", and "Connection Options" as needed ("Streaming" is enabled by default).
7. Click "Save".

**Notes:**

- Clicking "New" immediately creates a blank profile; subsequent edits take effect only after you click "Save", and closing the window does not remove the blank profile.
- Profile names are for display only and are not sent to the model service. Names must be non-empty and unique (case-insensitive).
- Profiles missing required fields such as the model ID or token limits do not appear in the model selection list.
- Model IDs may use characters from any language, as some gateways name models that way. The request body sends the name exactly as written. The `Chrys-Model-Id` header carries an all-ASCII ID unchanged, and percent-encodes an ID only when it contains other characters, so a literal `%` in an ASCII ID is not encoded. A gateway should decode that header only for non-ASCII IDs, or match on the request body's `model` instead. A model ID still cannot contain control characters or start or end with whitespace.
- With "Streaming" enabled, replies appear incrementally. Long replies do not trigger "HTTP Read Timeout (s)" as long as the service keeps sending data; the timeout applies only when the stream stalls for that duration.
- With "Vision Model" enabled, images are sent as PNG, JPEG, GIF, or WebP and resized automatically if they exceed the size limit (see [Images](./settings.md#images)). Unsupported image formats returned by tools are replaced with a brief note so the conversation can continue.
- If no usable profile existed before, saving and closing the window activates the new profile automatically; otherwise, your current model stays unchanged.
- To configure reasoning effort, prompt caching, or extra request fields, use "Chat Options" (see [Chat Options](./chat-options.md)). On the first save of an Anthropic Claude profile without caching configured, iCode prompts to add it.

For an OpenAI-compatible service that requires no authentication, leave "API Key" blank and make sure the provider’s key environment variable is unset. You do not need a placeholder key.

### Provide an API key through an environment variable

An API key entered directly is saved locally in the model profile file. When editing model profile files manually, use UTF-8 encoding.

To read the key from an environment variable, enter the following in "API Key":

```text
{{PROVIDER_API_KEY}}
```

Replace `PROVIDER_API_KEY` with the environment variable name and ensure it is set before starting iCode. Variable names may contain only letters, numbers, and underscores, and cannot start with a number.

### Get an API key from a command

If your key expires and a local command can fetch a fresh one, put the command in "API Key" inside double braces with a leading `!`:

```text
{{!tokenprovider gettoken}}
```

iCode runs the command on first use and keeps the returned key in memory without writing it to disk; the profile file keeps only the placeholder. You can also use command placeholders in "HTTP Extra Headers", including as part of a value such as `Bearer {{!tokenprovider gettoken}}`.

**Automatic refresh:** Without restarting iCode, the command runs again:

- Before the next request once the key is an hour old (adjustable under [Credentials](./settings.md#credentials)).
- Immediately when the model service rejects the key with HTTP 401, after which the request is retried.

**Command requirements:** Print one line of plain ASCII text to stdout and exit with code `0`. Commands run in your shell (`cmd.exe` on Windows) from your home directory with a 30-second timeout and no interactive prompts (sign in from a terminal first if needed). Escape literal `}}` as `}}}}` or wrap the command in a script.

**Troubleshooting:**

- If the command fails on first use, the error names the field and failure mode without printing output; run the command in a terminal to diagnose, then run `/new` or restart iCode.
- If a later refresh fails, iCode keeps using the previous key until the service rejects it; fix the command in a terminal and retry the request.

### Clone a model profile

Clone an existing profile when you want to reuse most settings (for example, another model ID from the same provider or different context limits):

1. Select the profile to copy in the left list.
2. Click "Clone". iCode immediately saves and selects a copy with a unique name.
3. Update the profile name and any fields you want to change.
4. Click "Save".

Cloning does not switch your active model. If another window changes or deletes the source profile, iCode stops before saving a copy. Run `/reload` and reopen the editor to see the latest profiles.

### Edit a model profile

1. Select a model profile in the left list.
2. Edit the desired fields.
3. Click "Save".

Edits to the active profile apply to subsequent requests after you save and close the window.

### Claude thinking settings

To enable adaptive thinking with readable summaries, add a `thinking` row with `{"type": "adaptive", "display": "summarized"}` in [Chat Options](./chat-options.md#anthropic).

On Anthropic's official endpoint, when supported Claude models (Opus 5.5, Fable 5.1, Sonnet 5.5) use adaptive thinking, iCode asks the service to omit thinking blocks that no longer match an edited/compacted conversation instead of refusing the request. For fixed-budget thinking (`"type": "enabled"`) on the official endpoint, iCode also enables interleaved thinking automatically (except on models that do not support it in that mode).

To override these defaults, add fields to the profile YAML file (`~/.chrys/models/` on macOS/Linux, `%APPDATA%\chrys\models\` on Windows) and run `/reload` in the TUI (saving from the TUI preserves them):

| `thinking_block_binding` | What iCode asks the service |
| --- | --- |
| `auto` (default) | Omit mismatched thinking blocks for supported models using adaptive thinking on Anthropic's official endpoint. |
| `drop_block` | Omit mismatched thinking blocks at any endpoint and with any model (adaptive or fixed-budget thinking). |
| `error` | Refuse requests with mismatched thinking blocks at any endpoint and with any model (adaptive or fixed-budget thinking). |
| `off` | Send no preference (any `block_binding` written in `thinking` under Chat Options is still sent as written). |

If the service still refuses a request due to mismatched thinking, iCode retries once without earlier thinking blocks—except under `error`, which reports the refusal instead. To turn off automatic interleaved thinking for fixed-budget thinking, add `auto_interleaved_thinking: false`.

### Delete a model profile

Deleting a profile removes its local file and **cannot be undone**:

1. Open the "Model Configuration" window and select the profile.
2. Click "Delete", verify the name in the confirmation dialog, and click "Delete" again.

iCode requires at least one profile, so "Delete" is disabled when only one remains. Deleting the active profile automatically switches to another available profile when you close the window.

If another window has changed the profile, F4 stops the deletion. Close F4, run `/reload`, and check the updated profile before deleting it.

F4 checks the current default when you delete a profile. If you delete the default, iCode picks another available profile for new sessions. A different default selected in another window stays in effect.

## Switch and verify model profiles

### Switch the current model profile

You can switch model profiles in two ways:

**From the status bar:**

1. Click the model profile name in the status bar above the input field.
2. Click a profile, or select one with the Up/Down arrow keys and press **Enter**.

**From the input field:**

1. Type `$` in the input field and keep typing to filter profiles.
2. Select a profile with the Up/Down arrow keys and press **Enter**.

The status bar updates to the new profile name, and the conversation continues with it. If the new profile points to a different service address, provider-specific reasoning from earlier turns (such as Claude thinking or OpenAI encrypted reasoning) is omitted automatically while your messages and tool results remain intact. Profiles missing required fields are hidden from the list.

If the model name in the status bar is grayed out, the current agent is bound to a specific model and typing `$` will not show the model list. Update [the agent's model settings](./agents.md#set-the-model-an-agent-uses) first to switch. Switching is also disabled while a task is running.

### Verify a model profile

Click "Test" in the "Model Configuration" window to send a short test request before saving (uses a few tokens).

After switching models, send `Hello` in the input field to verify normal replies. If errors persist after checking the model ID, base URL, and API key, check these common causes:

- **Error contains `The Chat Completions client supports only n=1`**: Chat Completions supports only a single completion per request. Remove `n` or set it to `1` in [Chat Options](./chat-options.md) (including inside `extra_body`).
- **`HTTP 200` with a non-reply body** (such as an HTML error page or empty body): A gateway or proxy wrapped a backend error as HTTP 200. Verify your API style, base URL, and proxy route.
- **Empty or thinking-only reply**: Raise "Max Output Tokens" if the error indicates the output budget was spent on thinking; otherwise resend your message.
- **Blocked by content filtering**: Rephrase your request and try again.
- **Reply failed partway through**: The partial text stays in the conversation. Send a follow-up message to continue, or click **Retry** / **Continue** to regenerate it.
- **Chat Completions stream drops silently without an error**: Add `stream_requires_finish_reason: true` to the profile file and run `/reload` so streams ending without a `finish_reason` fail instead of truncating silently.
- **Service or gateway does not support streaming**: Uncheck "Streaming" and save, or add `stream: false` to the profile file and run `/reload`.

### If iCode can't reach the model service

When a request fails, iCode shows a readable cause along with the raw error text below it, and also warns if your device appears offline.

| Message | What to check |
| --- | --- |
| Can't resolve the address | Network connection, DNS settings, and the base URL in the model profile. |
| The host refused the connection | Host and port in the base URL, and whether the model service is running. |
| Connecting or waiting for a response timed out | Network, firewall, or VPN settings. |
| Can't connect to the proxy | Whether the proxy is running and configured properly; enable **Bypass proxy** in the profile to connect directly. |
| The proxy requires authentication | Proxy username and password. |
| Couldn't establish a secure connection | Proxy certificate configuration on corporate networks. |
| The API key is invalid or lacks access | API key and permissions in the model profile. |
| The request exceeds the model's context window | Whether the profile's context window matches the model's actual limit. With compaction enabled, iCode compacts and retries once automatically (see [Configure context compaction](./compaction.md)). |
| The model profile's maximum context window is larger than the server's limit | Lower "Max Context Window" to the server limit shown in the message (or less) and save. |

iCode reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` (case-insensitive) and supports `http://`, `https://`, `socks5://`, and `socks5h://` proxies. If iCode warns at startup about an unsupported scheme such as `socks://`, switch to a supported URL such as `socks5h://127.0.0.1:7897` and restart iCode.

To connect directly to local services, set `NO_PROXY=localhost,127.0.0.1,::1` before starting iCode. You can also write `[::1]` for the IPv6 loopback address. If an entry is invalid, iCode lists it in a startup warning and keeps the valid entries.

## Route model requests by purpose

iCode automatically attaches `Chrys-Request-Role` (alongside `Chrys-Model-Id`) to model requests it sends so a gateway can route traffic to different upstreams within a service:

| `Chrys-Request-Role` | Request |
| --- | --- |
| `main_agent` | Main chat agent or workflow node agent |
| `sub_agent` | Delegated subagent |
| `compaction` | Context compaction summary |
| `approval_judge` | Automatic approval review |
| `pet` | Buddy companion reply |
| `context_recall` | Query against compressed conversation history |
| `session_title` | Session title generation |
| `side_question` | `/btw` side question |
| `rsi_optimizer` | RSI optimizer request |
| `model_test` | Model profile **Test** request |

Requests made on behalf of a workflow also carry `Chrys-Request-Scope: workflow` (omitted for non-workflow calls). Combine both headers to target workflow node agents (`main_agent` + `workflow`), or match the scope header alone for all workflow subagents, compaction, and approval reviews. Requests sent directly by external ACP agents use those agents' own headers.

Keep a default gateway route for missing or unfamiliar header values. For stateful Responses calls, keep polls and continuation requests on the upstream holding their state; route compaction requests without rebinding the parent agent's session so cached prompt prefixes can still be reused.
