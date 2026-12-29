# Chat Options

Chat Options add extra fields to every request sent by a model profile. Use them to configure reasoning effort, toggle thinking, enable prompt caching, or pass parameters required by gateways and self-hosted servers.

Provider documentation last checked: **2026-09-30**. Pick only the options you need—exact support depends on the model and endpoint.

## Add a Chat Option

1. Open the "Model Configuration" window (see [Configure models](./models.md#open-the-model-configuration-window)) and select a profile.
2. Under "Extra Options", locate "Chat Options" and click "+ Add".
3. Enter the field name on the left and its value on the right.
4. Click "Save".

Changes apply to subsequent requests after you save and close the window. Click ✕ at the end of a row and save to remove an option.

### How values are read

iCode parses each value as JSON whenever possible:

- `0.2` is sent as a number, and `true` as a boolean.
- `{"type": "adaptive"}` is sent as an object, and `["a", "b"]` as a list.
- Everything else is sent as a string (`high` becomes `"high"`). Wrap values in quotes to force string type (such as `"1"`).

Keep each value on a single line. Malformed JSON objects (such as a trailing comma) are saved as plain text for general fields and may be rejected by the service; fields that must be objects (such as `extra_body`) fail validation and cannot be saved.

### Where service-specific fields go

Top-level rows accept only standard fields for the chosen provider and API style (such as `temperature`, `reasoning_effort` for Chat Completions, or `thinking` for Anthropic). Unknown top-level keys can fail before sending with `unexpected keyword argument`. Put provider extensions or newer API fields inside `extra_body`:

| Key | Value |
| --- | --- |
| `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}, "top_k": 20}` |

A profile can have only one `extra_body` row—combine all extension fields into a single JSON object. If a field appears both at top level and in `extra_body`, the value in `extra_body` takes precedence.

`extra_body` merges keys into the HTTP request body; the server still decides what it supports. For example, `top_k` is an extension on OpenAI-compatible servers but a native field on Anthropic's API.

### Settings that have their own fields

Use the dedicated form controls instead of Chat Options for these settings:

- **Output length**: Use "Max Output Tokens". Keys like `max_tokens` are rejected on save.
- **Streaming**: Use the "Streaming" checkbox instead of adding a `stream` row.
- **Model**: Use the "Model" field. If you set `extra_body.model`, the request body, `Chrys-Model-Id` header and both agent and chat traces use that model. The override must be a non-empty string and follows the same [model ID rules](./models.md) as the form field. A numeric or boolean model ID is rejected before a background task can start. Chat Completions and Responses also use it to decide whether to enable strict mode for a bare JSON Schema. Responses keeps the original model when polling, resuming a stream, submitting tool results or continuing the same live server-side conversation. Start a new conversation to use a different model.
- **HTTP headers**: Use "HTTP Extra Headers" or an `extra_headers` JSON object. For Anthropic's `anthropic-beta` header, "HTTP Extra Headers" appends to iCode's default flags, while `extra_headers` replaces them (see [Anthropic](#anthropic)).
- **Claude thinking settings**: Use `thinking_block_binding` and `auto_interleaved_thinking` in the profile file (see [Claude thinking settings](./models.md#claude-thinking-settings)).

Messages, tools, system prompts, and context truncation or compaction are managed by iCode, so reserved keys such as `messages`, `truncation`, and `context_management` are rejected on save in Model Configuration and ignored with a warning if present in profile files.

### Keep secrets out of the profile

Reference environment variables with double braces—for example, to pass a gateway token as a header:

| Key | Value |
| --- | --- |
| `extra_headers` | `{"X-Api-Token": "{{MY_GATEWAY_TOKEN}}"}` |

The profile stores only the placeholder, and iCode resolves it at request time. Set the variable before launching iCode; unset variables produce an error naming the variable.

Headers also support command placeholders, such as `{"X-Api-Token": "{{!tokenprovider gettoken}}"}` (see [Get an API key from a command](./models.md#get-an-api-key-from-a-command)). Command placeholders work only inside `extra_headers` and cause an error elsewhere; escape literal text as `{{{{!...}}}}`.

### Which requests use Chat Options

All requests made with a model profile share its Chat Options, including the main agent, sub-agents, workflow agents, session title generation, automatic approval review, and context compaction (individual operations may override specific fields). Higher reasoning effort also increases latency and cost for these auxiliary calls.

## Prompt caching

In default local-history mode, each request resends the current conversation context. Prompt caching lets the service reuse an unchanged prefix to reduce repeated input processing and usually lower input cost (separate from server-side conversation storage). Cache writes may carry extra cost, so net savings depend on reuse frequency.

OpenAI, DeepSeek, GLM, Kimi's Chat Completions API, and Qwen enable automatic caching on supported models. vLLM and SGLang control prefix caching through server launch flags.

**Anthropic's Claude API requires explicit caching.** Add this row to cache the growing conversation prefix automatically:

| Key | Value |
| --- | --- |
| `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |

If an `extra_body` row already exists, merge `"cache_control": {"type": "ephemeral"}` into it. Standard 5-minute writes cost 1.25× base input price and reads cost 0.1× or less; 1-hour entries use `{"type": "ephemeral", "ttl": "1h"}` (2× write price). See [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) for minimum prefix lengths and current pricing.

### The "Prompt Caching Is Off" reminder

The first time you save a profile as an Anthropic Claude model without `cache_control`, iCode displays a reminder dialog:

- **Add and Save**: Adds `"cache_control": {"type": "ephemeral"}` to `extra_body` and saves.
- **Save as Is**: Saves without changes.
- Press **Esc** or click outside: Returns to the form without saving.

Third-party Anthropic-compatible services vary in their support for `cache_control`; if a service rejects it, remove `"cache_control"` from `extra_body` and save.

### Check that caching works

Press **Ctrl+G** to open the sidebar and select the "Context" tab. Under "Token Usage", the "Cached" row shows cumulative reported cache reads for the session. `-` means no hits were reported or the service omits cache metrics.

If "Cached" stays at `-` or stops growing:

- Verify the profile includes any caching option the service requires (see [Settings for common model services](#settings-for-common-model-services)).
- Ensure the prompt meets the model's minimum cacheable prefix length and hasn't expired.
- Keep the prefix stable—changing models, tools, reasoning settings, or compacting history can reduce cache reuse.
- Requests routed across multiple backends may miss even with identical input.

## Settings for common model services

Each section below gives recommended connection settings and common options. Check the linked provider documentation for exact model support.

### OpenAI

Provider "OpenAI", API style "Responses", default base URL (some newer models support tool calls only on Responses). Prompt caching is automatic.

| What you want | Key | Value |
| --- | --- | --- |
| Reasoning effort (Responses) | `reasoning` | `{"effort": "high"}` |
| Reasoning summaries (Responses) | `reasoning` | `{"effort": "high", "summary": "auto"}` |
| Reasoning effort (Chat Completions) | `reasoning_effort` | `high` |
| Shorter answers | `verbosity` | `low` |
| Cheaper, slower processing | `service_tier` | `flex` |
| Cache lifetime on GPT-5.6 and later (Responses) | `extra_body` | `{"prompt_cache_options": {"mode": "implicit", "ttl": "30m"}}` |

On Responses, use `reasoning` rather than `reasoning_effort`; `verbosity` maps automatically to `text.verbosity`. Flex processing can return resource-unavailable errors; see [Flex processing](https://developers.openai.com/api/docs/guides/flex-processing).

GPT-5.6 and later use `prompt_cache_options` (keep `mode` set to `"implicit"`), while earlier models use `prompt_cache_retention` (`in_memory` or `24h`); do not mix them. On OpenAI's official Responses endpoint, iCode sends the session ID as `prompt_cache_key` by default (override it with your own value, or set it to `null` to omit).

Leave `store` unset unless you need server-side continuation: iCode sends `false` by default (which still supports caching), and setting `true` disables local context compaction.

If you turn off storage while a Responses background task is running, polling and tool results still use the model that created the task. New responses are no longer stored.

Documentation: [Reasoning](https://developers.openai.com/api/docs/guides/reasoning), [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create), [Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).

### Anthropic

Provider "Anthropic", base URL `https://api.anthropic.com` (do not append `/v1`). **Enable prompt caching** as shown in [Prompt caching](#prompt-caching).

| What you want | Key | Value |
| --- | --- | --- |
| Prompt caching | `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |
| Adaptive thinking with readable summaries | `thinking` | `{"type": "adaptive", "display": "summarized"}` |
| Thinking with a fixed budget (older models) | `thinking` | `{"type": "enabled", "budget_tokens": 8000}` |
| Effort | `output_config` | `{"effort": "medium"}` |
| Interleaved thinking on older models at another address | `additional_beta_flags` | `["interleaved-thinking-2025-05-14"]` |

- Use `adaptive` only on supported models; newer models reject `enabled`/`budget_tokens`. For fixed-budget thinking, set "Max Output Tokens" higher than `budget_tokens`.
- Newer Claude models (including Opus 5.5 and Fable 5.1) hide thinking text by default. Add `"display": "summarized"` to `thinking` to show summaries, or `"omitted"` to hide them (thinking tokens are still billed).
- Newer Claude models reject non-default `temperature`, `top_p`, and `top_k`; leave them unset.
- `additional_beta_flags`, `betas`, and `anthropic-beta` in "HTTP Extra Headers" append to iCode's default beta flags; `anthropic-beta` inside `extra_headers` replaces them. On Anthropic's official endpoint, iCode automatically handles interleaved thinking and thinking-block binding; see [Claude thinking settings](./models.md#claude-thinking-settings).

Documentation: [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [Adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/thinking), [Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking), [Effort](https://platform.claude.com/docs/en/build-with-claude/effort), [Beta headers](https://platform.claude.com/docs/en/api/beta-headers).

### DeepSeek

Provider "DeepSeek (OpenAI)", API style "Chat Completions", default base URL `https://api.deepseek.com`. Prompt caching is automatic.

| What you want | Key | Value |
| --- | --- | --- |
| Turn thinking off | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| Reasoning effort | `reasoning_effort` | `high` |

Thinking is enabled by default and accepts `low`, `high`, or `max` effort. In thinking mode, `temperature`, `presence_penalty`, and `frequency_penalty` are ignored, and `top_p` applies only between 0.95 and 1.0.

For server-side web tools, switch the API style to `Responses` and choose one of the following configurations. Remove the Chat Completions field `reasoning_effort` when switching. To keep high reasoning effort, set `reasoning` to `{"effort": "high"}`.

| What you want | Key | Value |
| --- | --- | --- |
| DeepSeek web search and URL reading | `tools` | `[{"type": "deepseek_web_search"}, {"type": "deepseek_read_url"}]` |
| Web search on `deepseek-v4-pro` | `tools` | `[{"type": "web_search"}]` |

You can enable either DeepSeek tool on its own or use both together. Keep them separate from `web_search`. They remain available after you compress the conversation or resume a compressed session. See [DeepSeek web tools](https://api-docs.deepseek.com/guides/web_tools/).

Server-side search bypasses iCode's approval and network settings. To use local `web_search` with DeepSeek's Search API instead, see [Configure web tools](./web-tools.md#deepseek-search-api).

Documentation: [Thinking mode](https://api-docs.deepseek.com/guides/thinking_mode), [Context caching](https://api-docs.deepseek.com/guides/kv_cache), [API reference](https://api-docs.deepseek.com/api/create-chat-completion).

### GLM (Zhipu / Z.ai)

Provider "GLM (OpenAI)". Default base URL is `https://open.bigmodel.cn/api/paas/v4` (outside mainland China: `https://api.z.ai/api/paas/v4`); for GLM Coding Plan use `https://open.bigmodel.cn/api/coding/paas/v4` or `https://api.z.ai/api/coding/paas/v4`. Prompt caching is automatic.

| What you want | Key | Value |
| --- | --- | --- |
| Turn thinking off | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| Keep earlier reasoning in context | `extra_body` | `{"thinking": {"type": "enabled", "clear_thinking": false}}` |
| Reasoning effort (GLM-5.2 and later) | `reasoning_effort` | `high` |

GLM-5.3 always thinks (do not send `thinking.type: disabled`) and accepts `low`, `high`, or `max` effort; earlier models vary. `temperature` ranges from 0 to 1.

Documentation: [Thinking mode](https://docs.z.ai/guides/capabilities/thinking-mode), [Context caching](https://docs.z.ai/guides/capabilities/cache), [API reference](https://docs.z.ai/api-reference/llm/chat-completion).

### Kimi (Moonshot AI)

Provider "OpenAI", API style "Chat Completions", base URL `https://api.moonshot.ai/v1` (in mainland China: `https://api.moonshot.cn/v1`). Prompt caching is automatic.

| What you want | Key | Value |
| --- | --- | --- |
| Reasoning effort (Kimi K3) | `reasoning_effort` | `high` |
| Turn thinking off (Kimi K2.6) | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| Longer cache lifetime (Chat Completions) | `extra_body` | `{"prompt_cache_options": {"mode": "implicit", "ttl": "1h"}}` |

Kimi K3 always thinks, accepts `low`, `high`, or `max` effort, and rejects the `thinking` field; K2.7 Code and K2.6 do not support `reasoning_effort`. Check model docs before setting sampling parameters, and keep `n` omitted or `1`. Chat Completions defaults to a 5-minute cache; 1-hour writes cost more and do not alter existing entries before expiry.

On Kimi's Anthropic-compatible endpoint (provider "Anthropic", base URL `https://api.moonshot.ai/anthropic`), add the `cache_control` setting from [Prompt caching](#prompt-caching).

Documentation: [Chat API](https://platform.kimi.ai/docs/api/chat), [Thinking models](https://platform.kimi.ai/docs/guide/use-thinking-models), [Context caching](https://platform.kimi.ai/docs/guide/context-caching), [Anthropic-compatible API](https://platform.kimi.ai/docs/api/messages).

### Qwen (Alibaba Cloud Model Studio)

Provider "OpenAI", API style "Chat Completions", using the OpenAI-compatible base URL from your Model Studio console—recommended workspace endpoints such as `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` (Beijing) or `https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` (Singapore). Legacy `dashscope.aliyuncs.com` and `dashscope-intl.aliyuncs.com` endpoints remain available. API keys must match the endpoint region. Implicit caching is automatic on supported models.

| What you want | Key | Value |
| --- | --- | --- |
| Turn thinking off | `extra_body` | `{"enable_thinking": false}` |
| Thinking with a budget | `extra_body` | `{"enable_thinking": true, "thinking_budget": 4096}` |
| Sampling | `extra_body` | `{"top_k": 20}` |
| Let the model search the web | `extra_body` | `{"enable_search": true}` |

`enable_thinking: false` applies only to hybrid thinking models; thinking-only models cannot disable it. Some open-source Qwen models require "Streaming" when thinking is enabled.

Documentation: [OpenAI compatibility](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope), [Deep thinking](https://www.alibabacloud.com/help/en/model-studio/deep-thinking), [Context cache](https://www.alibabacloud.com/help/en/model-studio/context-cache).

### vLLM

Provider "OpenAI", API style "Chat Completions", base URL `http://<host>:<port>/v1`, and the server's `--api-key` value as API key (or leave blank if unset). Prefix caching is controlled on the server via `--enable-prefix-caching` / `--no-enable-prefix-caching`.

For tool-calling agents, start the server with `--enable-auto-tool-choice` and the matching `--tool-call-parser`; add `--reasoning-parser` for reasoning models.

| What you want | Key | Value |
| --- | --- | --- |
| Turn thinking off (Qwen3 and similar) | `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}}` |
| Reasoning effort | `reasoning_effort` | `low` |
| Sampling | `extra_body` | `{"top_k": 20, "min_p": 0.0, "repetition_penalty": 1.05}` |

Supported fields depend on the model template and vLLM version; consult the docs for your installed version.

Documentation: [Tool calling](https://docs.vllm.ai/en/latest/features/tool_calling/), [Reasoning outputs](https://docs.vllm.ai/en/latest/features/reasoning_outputs/), [OpenAI-compatible server](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/), [Server arguments](https://docs.vllm.ai/en/latest/cli/serve/).

### SGLang

Provider "OpenAI", API style "Chat Completions", base URL `http://<host>:<port>/v1`. Configure the tool and reasoning parsers as needed; prefix caching is on by default unless disabled with `--disable-radix-cache` or unsupported by the model.

| What you want | Key | Value |
| --- | --- | --- |
| Turn thinking off (hybrid Qwen3 models) | `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}}` |
| Turn thinking on (DeepSeek-V3.1) | `extra_body` | `{"chat_template_kwargs": {"thinking": true}}` |
| Reasoning effort | `reasoning_effort` | `low` |
| Sampling | `extra_body` | `{"top_k": 20, "min_p": 0.0, "repetition_penalty": 1.05}` |

A reasoning parser separates reasoning output without turning thinking on; keep `separate_reasoning` enabled to display it separately. Set `reasoning_effort` in either the request or the server template defaults, not both.

Documentation: [OpenAI-compatible API](https://docs.sglang.io/docs/basic_usage/openai_api_completions), [Server arguments](https://docs.sglang.io/docs/advanced_features/server_arguments), [Tool parser](https://docs.sglang.io/docs/advanced_features/tool_parser), [Reasoning parser](https://docs.sglang.io/docs/advanced_features/separate_reasoning).

### LiteLLM proxy

Provider "OpenAI", API style "Chat Completions", base URL `http://<host>:4000`, and a virtual key (`sk-...`) as API key. For Claude models, you can also select provider "Anthropic" with the same base URL.

| What you want | Key | Value |
| --- | --- | --- |
| Tag spend for cost tracking | `extra_body` | `{"metadata": {"tags": ["team-a"]}}` |
| Route by tag | `extra_body` | `{"tags": ["free"]}` |

Tag routing and spend tracking require matching proxy configuration. While `drop_params` can omit unsupported standard parameters, invalid extension fields or values must still be removed or corrected in the profile.

Documentation: [Virtual keys](https://docs.litellm.ai/docs/proxy/user_keys), [Cost tracking](https://docs.litellm.ai/docs/proxy/cost_tracking), [Tag routing](https://docs.litellm.ai/docs/proxy/tag_routing), [Dropping unsupported parameters](https://docs.litellm.ai/docs/completion/drop_params), [Anthropic `/v1/messages` endpoint](https://docs.litellm.ai/docs/anthropic_unified).

### OpenRouter

Provider "OpenAI", API style "Chat Completions", base URL `https://openrouter.ai/api/v1`.

| What you want | Key | Value |
| --- | --- | --- |
| Choose which providers serve the model | `extra_body` | `{"provider": {"order": ["anthropic"], "allow_fallbacks": false}}` |
| Reasoning effort | `extra_body` | `{"reasoning": {"effort": "high"}}` |
| Prompt caching for Claude models | `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |

Combine multiple options inside a single `extra_body` object, such as `{"provider": {"order": ["anthropic"]}, "cache_control": {"type": "ephemeral"}}`. Keep `allow_fallbacks: false` to restrict routing strictly to the listed providers.

Documentation: [Quickstart](https://openrouter.ai/docs/quickstart), [Provider selection](https://openrouter.ai/docs/guides/routing/provider-selection), [Reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [Prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching).

## If requests fail after you add an option

- **Saving shows `Chat Options row N: ...`**: Fix the named row and save again.
- **Error contains `unexpected keyword argument 'x'`**: Move `x` into `extra_body` (see [Where service-specific fields go](#where-service-specific-fields-go)).
- **Service rejects a field**: Remove only that field (or that key inside `extra_body`) and save.
- **Error names an environment variable**: Set the variable and restart iCode, or remove the `{{...}}` placeholder.
- **Error says a command failed**: Run the command from `{{!...}}` in a terminal to diagnose, then run `/new` or restart iCode (see [Get an API key from a command](./models.md#get-an-api-key-from-a-command)).
- **No obvious cause**: Remove recently added rows one by one until requests succeed, and check your model's documentation.
