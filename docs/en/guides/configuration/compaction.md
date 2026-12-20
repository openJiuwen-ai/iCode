# Configure context compaction

When a long conversation approaches the model's context window, iCode automatically compacts earlier content to free space for subsequent requests. This guide explains how compaction works and how to configure the Last Words output limit and supplement for built-in agents (external ACP agents manage their own context).

Default settings work well for most tasks and usually need no changes.

## Understand when compaction happens

iCode automatically decides when to compact based on the active [model profile](./models.md)'s maximum context window and maximum output tokens—the "Compaction" tab has no separate trigger setting. To preserve prompt cache hits, iCode waits until the context is nearly full and then frees a substantial chunk at once rather than compacting after every turn.

If the model service reports a server-side limit smaller than your profile's "Max Context Window", the request fails immediately—lower "Max Context Window" in the model profile to that limit or less. Otherwise, if the service reports that the context window is full, iCode compacts once and retries automatically.

Compaction proceeds in three stages as needed:

1. **Trim older tool output**: Replaces earlier verbose tool results with short summaries (keeping file paths for saved outputs), and drops older tool calls and results if more room is needed.
2. **Summarize completed turns**: Replaces finished turns with a compaction summary capturing your requests, final answers, changed files, and tools used. In very long sessions, older summaries collapse into an archive index.
3. **Generate Last Words (active turn)**: If the current turn itself runs out of space, generates a concise handover note ("Last Words") of progress so far and drops earlier intermediate steps from this turn while keeping your messages and recent work.

What you see in the TUI:

- "Compacting conversation..." appears while compaction runs. During streaming, it shows estimated generated tokens, adding speed once enough data is available.
- Compacted turns appear grayed out in the sidebar's **Chat** tab. Click the "Compressed" marker in the chat (or use `/fold`) to read the summary, or expand the compaction card to view Last Words.

Compacted turns stay stored in the session so the agent can look up specific details by turn number on demand without reloading the entire history. Because summaries cannot guarantee every detail is preserved, keep durable project rules in [memory files](./memory.md) and write important outputs to files in your working directory rather than leaving them only in chat.

## Adjust compaction settings

1. Enter `/agents compaction` in the input field to open the current agent's "Compaction" tab (or select another agent on the left).
2. Adjust "Last Words Max Output Tokens" as needed (the effective limit never exceeds the active model profile's maximum output tokens).
3. To emphasize specific details in Last Words, fill in "Last Words Supplement (Optional emphasis)". This field is read-only on built-in agents—clone the agent first to customize it.
4. Click "Save". Changes take effect the next time that agent compacts context.

Keep the supplement brief and focused on details that are essential for continuing work but easy to lose—for example, for a debugging agent:

```text
Prioritize reproduction steps, causes already ruled out, key logs, and hypotheses that still need to be tested.
```
