# Configure context compaction

When a long conversation approaches the model's context window, iCode automatically compacts earlier content to make room for subsequent requests. This guide explains how to configure the Last Words supplement and output limit for agents of the "Built-in" type. External ACP agents manage their own context.

New agents use defaults suited to most tasks, so adjustments are usually unnecessary.

## Understand when compaction happens

iCode automatically calculates when to start compaction based on the maximum context window, maximum output tokens, and a safety margin for the current model profile. Set the maximum context window and maximum output tokens in the [model profile](./models.md) according to the model's capabilities and your task requirements. The "Compaction" tab does not provide a separate setting for when compaction starts.

When the context is nearly full, iCode also lowers the output limit of the next request so that its input and output fit in the context window, leaving a small margin for error in its token estimate.

The model service can still report that the context window is full, for example when the model's actual context window is smaller than the one set in the model profile. If the service's error names a limit smaller than the maximum context window in the model profile, the request fails at once and the error message names that limit: set the maximum context window in the model profile to that value or less. Otherwise, iCode compacts the context and sends the request once more by itself. If the service reports that the context window is full again, the request fails. When the model stops before writing anything because no room is left for its reply, the request can also fail. After such a failure, the next request first compacts the context to try to make room, for example when you click "Retry", send another message, or retry a workflow node. If it keeps happening, set the maximum context window in the model profile to the model's actual value.

iCode does not compact a little after every turn. Each compaction changes the earlier part of the conversation that the model service may have cached, so the next request costs more and takes longer. iCode therefore waits until the context is nearly full, then frees a large share of the context window at once, enough for many more turns. When a turn ends with the context already close to full, the compaction happens at the start of your next message instead of in the middle of the next task, also when you close iCode in between and reopen the session. That compaction leaves the turn you have just read as it is, as long as your next message does not itself bring the context to the point where compaction starts. If it does, or if the model service reports that the context window is full, iCode may compact that turn too.

During compaction, iCode first summarizes older tool results, keeping the start and the end of each result; a result that was saved to a file keeps its file path, and results that are already short stay as they are. If that does not free enough space, iCode removes older tool calls together with their results, and then replaces completed turns in the current context with a compaction summary. If these steps are still insufficient, iCode generates Last Words for the current task to preserve the information needed to continue, then removes the current turn's older tool calls, tool results, and intermediate content from the context supplied to the model. It keeps the user's messages and, where there is room, the most recent work of the turn (a small share of the context window), so the model still sees what it was doing. When the newest tool result alone is too large to keep, iCode keeps its start and end in Last Words. iCode skips this step when it would free only a little space. This changes after the model service has reported that the context window is full: iCode then takes this step whatever it frees, and may remove the most recent work too.

Last Words stay with the turn they were written for: they are still sent after the turn ends, and after you reopen the session, because they are all that is left in the context of the work that was removed.

The model service can cut Last Words off before they are complete, for example at the model's output limit. When it can, iCode asks again for a shorter version. If that one is cut off too, or iCode cannot ask again because the request no longer fits the context window or the turn's Last Words budget is used up, iCode uses the cut-off note and adds a line at its end saying that the end is missing.

A compaction summary keeps, for each turn it replaces, your messages, the agent's final answer, the files the turn changed, and the tools it used, each shortened to fit the space the turn is given. When a turn has more messages from you than fit, the summary keeps the earliest ones and says how many more there were. For a turn that had Last Words, it also keeps what they say was done; when such a turn was interrupted before a final answer, that takes the answer's place. In a very long session the summaries themselves add up, so iCode keeps the recent ones in full and replaces older ones with a single archive index that lists each compacted block by its ID, its turns, and the start of your request. When the index itself grows long, its oldest lines are joined into lines that give only a range of blocks and turns.

These three steps serve different purposes: trimming older tool calls and results only reduces the space taken up by tool use; compaction summaries replace completed turns; Last Words help continue the current unfinished task.

In the TUI, you can observe the following changes:

- "Compacting conversation..." appears during compaction.
- After compaction, compacted turns appear in gray in the sidebar's **Chat** tab. At the corresponding position in the conversation, click the one-line "Compressed" marker or use `/fold` to view the compaction summary. During a live session, consecutive compactions with nothing shown between them share one marker; expanding this combined marker shows each section labeled by turn range, message count, or summary number. When you reopen the session, each compaction appears on its own marker after its original turns. Clicking to open it keeps your reading position when the marker and the start of the summary are already in view; otherwise, the view scrolls to show them.
- If Last Words were generated, you can expand the completed compaction card to view them.

Compacted historical turns remain in the session, including those the archive index lists. The agent can list them page by page, find them by turn number, and look up specific information from them when needed, without adding the entire conversation back to the current context.

Compaction reduces context usage, but summaries cannot guarantee that every original detail is preserved. Put project rules that must be retained over time without omissions in [memory files](./memory.md), and write important work results to files in the working directory instead of leaving them only in the conversation.

## Adjust compaction settings

1. Enter `/agents compaction` in the input field to open the current agent's "Compaction" tab. To edit another agent, select it from the list on the left.
2. Adjust "Last Words Max Output Tokens" as needed, entering an integer within the range allowed by the interface. The actual generation limit will not exceed the current model profile's maximum output tokens.
3. To emphasize certain types of information in Last Words, fill in "Last Words Supplement (Optional emphasis)". For the agents included with iCode this field is read-only, because it is part of their built-in compaction prompt: clone the agent and edit the supplement on the copy. The token value above it stays editable for every agent.
4. Click "Save". The new settings take effect the next time this agent needs compaction.

"Last Words Supplement (Optional emphasis)" specifies the information that Last Words should prioritize. For example, if you often use this agent to troubleshoot issues, you could enter:

```text
Prioritize reproduction steps, causes already ruled out, key logs, and hypotheses that still need to be tested.
```

Keep the supplement brief and focus on information needed to continue the task that could easily be lost during compaction.
