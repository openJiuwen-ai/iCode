# Chat 选项

Chat 选项用于给模型配置的每个请求附加额外字段，可用来设置推理强度、开关思考、启用提示词缓存，或传递网关和自部署服务所需的参数。本文先介绍配置方式，再列出常见服务的常用选项与官方文档。

以下提供商文档核对日期为 **2026-09-30**。示例按需选用，具体支持情况以所用模型和接口文档为准。

## 添加 Chat 选项

1. 打开“模型配置”窗口（参见[配置模型](./models.md#打开模型配置窗口)），选中目标模型配置。
2. 在“其他选项”区域找到“Chat 选项（额外请求字段）”，点击“+ 添加”新增一行。
3. 左侧填写字段名，右侧填写值。
4. 点击“保存”。

保存并关闭窗口后对后续请求生效。点击行尾的 ✕ 并保存即可删除该选项。

### 值的解析方式

iCode 会尽量按 JSON 解析填入的值：

- `0.2` 作为数字，`true` 作为布尔值。
- `{"type": "adaptive"}` 作为对象，`["a", "b"]` 作为数组。
- 其他内容作为字符串发送（例如 `high` 发送为 `"high"`）；如需把看似数字或布尔值的内容作为字符串发送，请加引号（如 `"1"`）。

每个值必须写在一行内。若 JSON 对象格式有误（如多余逗号），普通字段会被当作纯文本发送并可能被服务端拒绝；要求必须为对象的字段（如 `extra_body`）会在保存时直接报错阻止保存。

### 服务专有字段的位置

顶层字段仅接受所选提供商和 API 样式的标准请求字段（例如 `temperature`、Chat Completions 的 `reasoning_effort`、Anthropic 的 `thinking`）。服务扩展字段或新增字段若直接写在顶层，可能在发出前触发 `unexpected keyword argument` 错误，请放入 `extra_body`：

| 字段名 | 值 |
| --- | --- |
| `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}, "top_k": 20}` |

一个模型配置只能有一行 `extra_body`，请将所有此类字段合并进同一个 JSON 对象。若某字段同时出现在顶层和 `extra_body` 中，以 `extra_body` 中的值为准。

`extra_body` 仅负责把字段合并进 HTTP 请求体，服务端是否支持仍取决于接口本身。例如 `top_k` 对 OpenAI 兼容服务是扩展字段，对 Anthropic API 则是原生字段。

### 有专门字段的设置

以下设置请使用表单中的对应项，不要写在 Chat 选项里：

- **输出长度**：使用“最大输出词元数”，保存时会拒绝 `max_tokens` 等字段。
- **流式输出**：使用“流式输出”复选框，不要添加 `stream`。
- **模型**：使用“模型”字段。若设置了 `extra_body.model`，请求体、`Chrys-Model-Id` 请求头以及智能体和对话两层的追踪记录都会使用该模型。该值必须是非空字符串，并遵守与表单相同的[模型 ID 规则](./models.md)。如果模型 ID 是数字或布尔值，客户端会在创建后台任务前报错。直接传入 JSON Schema 时，Chat Completions 和 Responses 也会根据该模型判断是否启用严格模式。Responses 轮询后台任务、恢复中断的流、回传工具结果或继续同一服务端会话时，都会沿用原模型。如需切换模型，请新建会话。
- **HTTP 请求头**：使用“HTTP 附加请求头”或 JSON 对象形式的 `extra_headers`。对于 Anthropic 的 `anthropic-beta` 请求头，“HTTP 附加请求头”会追加在默认标志之后，而 `extra_headers` 会替换默认标志（详见 [Anthropic](#anthropic)）。
- **Claude 思考设置**：在配置文件中设置 `thinking_block_binding` 和 `auto_interleaved_thinking`（详见 [Claude 思考设置](./models.md#claude-思考设置)）。

消息、工具、系统提示词以及上下文截断与压缩由 iCode 自动管理，在“模型配置”窗口保存时会拒绝 `messages`、`truncation`、`context_management` 等保留字段；若配置文件中已包含这些字段，加载时会忽略并发出警告。

### 不在配置中保存密钥

可用双花括号引用环境变量，例如把网关令牌作为请求头发送：

| 字段名 | 值 |
| --- | --- |
| `extra_headers` | `{"X-Api-Token": "{{MY_GATEWAY_TOKEN}}"}` |

配置文件仅保留占位符，请求发送时再读取实际值。启动 iCode 前需先设置好环境变量，未设置时会报错提示变量名。

请求头也支持命令占位符，例如 `{"X-Api-Token": "{{!tokenprovider gettoken}}"}`（参见[通过命令获取 API 密钥](./models.md#通过命令获取-api-密钥)）。命令占位符仅可用于 `extra_headers`，在其他字段中使用会报错；如需按原样发送该文本，请转义为 `{{{{!...}}}}`。

### 哪些请求使用 Chat 选项

使用同一模型配置的所有请求共用这些选项，包括主智能体、子智能体、工作流节点、会话标题生成、自动审批判断模型和上下文压缩（具体操作可能按需覆盖部分字段）。较高的推理强度也会增加辅助请求的耗时与费用。

## 提示词缓存

在默认本地历史模式下，每次请求都会携带当前上下文。提示词缓存可让服务端复用未变化的前缀，减少重复计算并通常降低输入费用（不同于服务端会话存储）。写入缓存可能有额外费用，实际节省取决于复用频率。

OpenAI、DeepSeek、GLM、Kimi 的 Chat Completions 接口和通义千问在支持的模型上默认提供自动缓存；vLLM 和 SGLang 由服务端参数控制前缀缓存。

**Anthropic Claude API 需要显式配置缓存。** 添加以下项即可自动缓存增长中的对话前缀：

| 字段名 | 值 |
| --- | --- |
| `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |

如已有 `extra_body` 行，请直接将 `"cache_control": {"type": "ephemeral"}` 合并进去。Anthropic 默认 5 分钟缓存写入为基准输入价的 1.25 倍，读取为 0.1 倍或更低；1 小时缓存使用 `{"type": "ephemeral", "ttl": "1h"}`（写入为 2 倍）。具体最短前缀和计费规则见 [Anthropic 提示词缓存文档](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)。

### “提示词缓存未开启”提醒

首次将配置保存为 Anthropic 提供商下的 Claude 模型且未设置 `cache_control` 时，iCode 会弹出提醒：

- **添加并保存**：自动向 `extra_body` 写入 `"cache_control": {"type": "ephemeral"}` 并保存。
- **直接保存**：按原样保存。
- 按 **Esc** 或点击弹窗外部：返回表单不保存。

兼容 Anthropic 协议的第三方服务对 `cache_control` 的支持不一；若服务端拒绝该字段，将其从 `extra_body` 中移除并保存即可。

### 检查缓存是否生效

按 **Ctrl+G** 打开侧边栏，切换到“上下文”标签页。在“词元用量”区域中，“缓存命中”会显示本会话累计上报的缓存读取量。显示 `-` 表示暂无命中或服务端未返回缓存用量。

若“缓存命中”始终为 `-` 或不再增长：

- 核对配置是否包含该服务所需的缓存参数（见[常见模型服务的设置](#常见模型服务的设置)）。
- 确认输入达到模型的最短可缓存前缀要求，且缓存未过期。
- 尽量保持前缀稳定；切换模型、工具、推理配置或触发上下文压缩都可能降低命中率。
- 多后端路由场景下自动缓存不保证每次命中。

## 常见模型服务的设置

以下按提供商列出推荐的接口设置与常用选项，具体字段和取值请以对应官方文档为准。

### OpenAI

提供商选“OpenAI”，API 样式选“Responses”，服务地址留空使用默认值（部分新模型仅在 Responses 下支持工具调用）。提示词缓存自动生效。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 推理强度（Responses） | `reasoning` | `{"effort": "high"}` |
| 推理摘要（Responses） | `reasoning` | `{"effort": "high", "summary": "auto"}` |
| 推理强度（Chat Completions） | `reasoning_effort` | `high` |
| 回答更简短 | `verbosity` | `low` |
| 更便宜、处理更慢 | `service_tier` | `flex` |
| GPT-5.6 及之后模型的缓存有效期（Responses） | `extra_body` | `{"prompt_cache_options": {"mode": "implicit", "ttl": "30m"}}` |

使用 Responses 时请使用 `reasoning` 而非 `reasoning_effort`；`verbosity` 会自动映射为 `text.verbosity`。Flex 服务可能返回资源不可用错误，详见 [Flex processing](https://developers.openai.com/api/docs/guides/flex-processing)。

GPT-5.6 及之后模型使用 `prompt_cache_options`（保持 `mode: "implicit"`），更早模型使用 `prompt_cache_retention`（`in_memory` 或 `24h`），两者不可混用。使用 OpenAI 官方 Responses 接口时，iCode 默认以会话 ID 作为 `prompt_cache_key`（可自行设置，或设为 `null` 关闭）。

除非需要服务端续接，请勿设置 `store: true`：iCode 默认发送 `false`（仍支持缓存），开启 `store: true` 会禁用本地上下文压缩。

在 Responses 后台任务运行期间关闭存储，轮询和回传工具结果仍会使用创建任务时的模型。之后新生成的响应不再存储。

官方文档：[Reasoning](https://developers.openai.com/api/docs/guides/reasoning)、[Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)、[Responses API 参考](https://developers.openai.com/api/reference/resources/responses/methods/create)、[Chat Completions API 参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。

### Anthropic

提供商选“Anthropic”，服务地址为 `https://api.anthropic.com`（末尾不加 `/v1`）。**请开启提示词缓存**（参见[提示词缓存](#提示词缓存)）。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 提示词缓存 | `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |
| 自适应思考并返回可读摘要 | `thinking` | `{"type": "adaptive", "display": "summarized"}` |
| 固定预算的思考（较早的模型） | `thinking` | `{"type": "enabled", "budget_tokens": 8000}` |
| 投入程度（effort） | `output_config` | `{"effort": "medium"}` |
| 非官方地址上较早模型的交错思考 | `additional_beta_flags` | `["interleaved-thinking-2025-05-14"]` |

- `adaptive` 仅适用于支持自适应思考的模型，较新模型不再接受 `enabled`/`budget_tokens`。使用固定预算思考时，“最大输出词元数”须大于 `budget_tokens`。
- 较新 Claude 模型（如 Opus 5.5、Fable 5.1）默认隐藏思考摘要，在 `thinking` 中加入 `"display": "summarized"` 可显示摘要；改为 `"omitted"` 可隐藏摘要（不减少思考 token 计费）。
- 较新 Claude 模型会拒绝非默认的 `temperature`、`top_p` 和 `top_k`，请留空。
- `additional_beta_flags`、`betas` 和“HTTP 附加请求头”中的 `anthropic-beta` 都会追加到 iCode 的默认 Beta 标志中；`extra_headers` 中的 `anthropic-beta` 则会替换默认标志。在 Anthropic 官方地址上，iCode 会自动处理交错思考与思考块绑定，详见 [Claude 思考设置](./models.md#claude-思考设置)。

官方文档：[Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[Adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)、[Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)、[Effort](https://platform.claude.com/docs/en/build-with-claude/effort)、[Beta headers](https://platform.claude.com/docs/en/api/beta-headers)。

### DeepSeek

提供商选“DeepSeek (OpenAI)”，API 样式选“Chat Completions”，服务地址使用默认值 `https://api.deepseek.com`。提示词缓存自动生效。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 关闭思考 | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| 推理强度 | `reasoning_effort` | `high` |

当前接口默认开启思考，推理强度支持 `low`、`high`、`max`。思考模式下 `temperature`、`presence_penalty`、`frequency_penalty` 不生效，`top_p` 仅在 0.95–1.0 间生效。

使用服务端联网工具时，将 API 样式切换为 `Responses`，从下表选择一种配置。切换时请移除 Chat Completions 的 `reasoning_effort` 字段。如需保留高推理强度，将 `reasoning` 设为 `{"effort": "high"}`。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| DeepSeek 联网搜索和网页读取 | `tools` | `[{"type": "deepseek_web_search"}, {"type": "deepseek_read_url"}]` |
| `deepseek-v4-pro` 联网搜索 | `tools` | `[{"type": "web_search"}]` |

第一行的两个工具可单独启用或同时启用，均不能与 `web_search` 混用。压缩对话或恢复已压缩的会话后，仍可继续使用这两个工具。详见 [DeepSeek 联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/)。

服务端搜索不受 iCode 审批与网络策略约束；如需使用本地 `web_search` 调用 DeepSeek Search API，参见[配置网络工具](./web-tools.md#deepseek-search-api)。

官方文档：[思考模式](https://api-docs.deepseek.com/guides/thinking_mode)、[上下文硬盘缓存](https://api-docs.deepseek.com/guides/kv_cache)、[API 参考](https://api-docs.deepseek.com/api/create-chat-completion)。

### GLM（智谱 / Z.ai）

提供商选“GLM (OpenAI)”。默认地址为 `https://open.bigmodel.cn/api/paas/v4`（中国大陆以外为 `https://api.z.ai/api/paas/v4`）；Coding Plan 请使用 `https://open.bigmodel.cn/api/coding/paas/v4` 或 `https://api.z.ai/api/coding/paas/v4`。提示词缓存自动生效。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 关闭思考 | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| 在上下文中保留之前的推理 | `extra_body` | `{"thinking": {"type": "enabled", "clear_thinking": false}}` |
| 推理强度（GLM-5.2 及之后） | `reasoning_effort` | `high` |

GLM-5.3 始终开启思考（请勿传 `thinking.type: disabled`），强度支持 `low`、`high`、`max`；更早型号支持情况各异。`temperature` 取值范围为 0 到 1。

官方文档：[Thinking mode](https://docs.z.ai/guides/capabilities/thinking-mode)、[Context caching](https://docs.z.ai/guides/capabilities/cache)、[API 参考](https://docs.z.ai/api-reference/llm/chat-completion)。

### Kimi（月之暗面）

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址为 `https://api.moonshot.cn/v1`（中国大陆以外为 `https://api.moonshot.ai/v1`）。提示词缓存自动生效。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 推理强度（Kimi K3） | `reasoning_effort` | `high` |
| 关闭思考（Kimi K2.6） | `extra_body` | `{"thinking": {"type": "disabled"}}` |
| 延长缓存有效期（Chat Completions） | `extra_body` | `{"prompt_cache_options": {"mode": "implicit", "ttl": "1h"}}` |

Kimi K3 始终思考，强度支持 `low`、`high`、`max`，不接受 `thinking` 字段；K2.7 Code 和 K2.6 不支持 `reasoning_effort`。采样参数请按具体模型文档设置，且不要将 `n` 设为非 `1` 值。Chat Completions 默认 5 分钟缓存，1 小时选项写入价格更高且不影响尚未过期的缓存。

使用 Kimi 的 Anthropic 兼容接口（提供商选“Anthropic”，地址 `https://api.moonshot.ai/anthropic`）时，需显式添加[提示词缓存](#提示词缓存)中的 `cache_control`。

官方文档：[Chat API](https://platform.kimi.ai/docs/api/chat)、[使用思考模型](https://platform.kimi.ai/docs/guide/use-thinking-models)、[上下文缓存](https://platform.kimi.ai/docs/guide/context-caching)、[Anthropic 兼容 API](https://platform.kimi.ai/docs/api/messages)。

### 通义千问（阿里云百炼）

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址使用百炼控制台的 OpenAI 兼容地址，推荐使用工作空间专属地址，例如 `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（北京）或 `https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`（新加坡）；旧版 `dashscope.aliyuncs.com` 和 `dashscope-intl.aliyuncs.com` 仍可用。API 密钥须与接口地域一致。支持的模型默认启用隐式缓存。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 关闭思考 | `extra_body` | `{"enable_thinking": false}` |
| 限定思考预算 | `extra_body` | `{"enable_thinking": true, "thinking_budget": 4096}` |
| 采样 | `extra_body` | `{"top_k": 20}` |
| 允许模型联网搜索 | `extra_body` | `{"enable_search": true}` |

`enable_thinking: false` 仅适用于混合思考模型，纯思考模型无法关闭。部分开源模型开启思考时要求同时开启“流式输出”。

官方文档：[OpenAI 兼容](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope)、[深度思考](https://www.alibabacloud.com/help/en/model-studio/deep-thinking)、[上下文缓存](https://www.alibabacloud.com/help/en/model-studio/context-cache)。

### vLLM

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址为 `http://<主机>:<端口>/v1`，API 密钥填写服务端 `--api-key`（未设置时留空）。前缀缓存由服务端 `--enable-prefix-caching` / `--no-enable-prefix-caching` 控制。

使用工具时，启动服务需加上 `--enable-auto-tool-choice` 和对应模型的 `--tool-call-parser`；推理模型还需配置 `--reasoning-parser`。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 关闭思考（Qwen3 等） | `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}}` |
| 推理强度 | `reasoning_effort` | `low` |
| 采样 | `extra_body` | `{"top_k": 20, "min_p": 0.0, "repetition_penalty": 1.05}` |

具体参数取决于模型模板和 vLLM 版本，请以对应版本文档为准。

官方文档：[Tool calling](https://docs.vllm.ai/en/latest/features/tool_calling/)、[Reasoning outputs](https://docs.vllm.ai/en/latest/features/reasoning_outputs/)、[OpenAI-compatible server](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/)、[Server arguments](https://docs.vllm.ai/en/latest/cli/serve/)。

### SGLang

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址为 `http://<主机>:<端口>/v1`。按需配置工具解析器和推理解析器；前缀缓存默认开启（除非指定 `--disable-radix-cache` 或模型不支持）。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 关闭思考（混合思考的 Qwen3 模型） | `extra_body` | `{"chat_template_kwargs": {"enable_thinking": false}}` |
| 开启思考（DeepSeek-V3.1） | `extra_body` | `{"chat_template_kwargs": {"thinking": true}}` |
| 推理强度 | `reasoning_effort` | `low` |
| 采样 | `extra_body` | `{"top_k": 20, "min_p": 0.0, "repetition_penalty": 1.05}` |

推理解析器仅用于分离推理输出，不会主动开启思考；保持 `separate_reasoning` 开启即可分开显示。`reasoning_effort` 请勿在请求和服务端模板中同时设置。

官方文档：[OpenAI-compatible API](https://docs.sglang.io/docs/basic_usage/openai_api_completions)、[Server arguments](https://docs.sglang.io/docs/advanced_features/server_arguments)、[Tool parser](https://docs.sglang.io/docs/advanced_features/tool_parser)、[Reasoning parser](https://docs.sglang.io/docs/advanced_features/separate_reasoning)。

### LiteLLM 代理

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址为 `http://<主机>:4000`，API 密钥填写虚拟密钥（`sk-...`）。使用 Claude 模型时也可选提供商“Anthropic”并填入相同地址。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 为费用统计打标签 | `extra_body` | `{"metadata": {"tags": ["team-a"]}}` |
| 按标签路由 | `extra_body` | `{"tags": ["free"]}` |

标签路由和费用统计需在代理侧完成对应配置。代理的 `drop_params` 可忽略不支持的通用参数，但无效的扩展字段或错误取值仍需在模型配置中修正。

官方文档：[Virtual keys](https://docs.litellm.ai/docs/proxy/user_keys)、[Cost tracking](https://docs.litellm.ai/docs/proxy/cost_tracking)、[Tag routing](https://docs.litellm.ai/docs/proxy/tag_routing)、[Drop unsupported params](https://docs.litellm.ai/docs/completion/drop_params)、[Anthropic `/v1/messages` 接口](https://docs.litellm.ai/docs/anthropic_unified)。

### OpenRouter

提供商选“OpenAI”，API 样式选“Chat Completions”，服务地址为 `https://openrouter.ai/api/v1`。

| 用途 | 字段名 | 值 |
| --- | --- | --- |
| 指定由哪些提供商提供模型 | `extra_body` | `{"provider": {"order": ["anthropic"], "allow_fallbacks": false}}` |
| 推理强度 | `extra_body` | `{"reasoning": {"effort": "high"}}` |
| Claude 模型的提示词缓存 | `extra_body` | `{"cache_control": {"type": "ephemeral"}}` |

多项设置可合并写进同一个 `extra_body` 对象，例如 `{"provider": {"order": ["anthropic"]}, "cache_control": {"type": "ephemeral"}}`。保留 `allow_fallbacks: false` 可限制仅由所列提供商处理请求。

官方文档：[Quickstart](https://openrouter.ai/docs/quickstart)、[Provider selection](https://openrouter.ai/docs/guides/routing/provider-selection)、[Reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)、[Prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching)。

## 添加选项后请求失败时

- **保存时提示“Chat 选项第 N 行：……”**：按提示修正对应行并重新保存。
- **报错包含 `unexpected keyword argument 'x'`**：将字段 `x` 移入 `extra_body`（参见[服务专有字段的位置](#服务专有字段的位置)）。
- **服务端提示不支持某字段**：只删除该字段（如在 `extra_body` 中，仅移除该键）并保存。
- **报错提到环境变量**：设置该变量后重启 iCode，或删除对应的 `{{...}}` 占位符。
- **报错提示命令失败**：在终端运行 `{{!...}}` 内的命令排查，修好后输入 `/new` 或重启 iCode（参见[通过命令获取 API 密钥](./models.md#通过命令获取-api-密钥)）。
- **无明显报错原因**：逐条删除最近添加的行排查，并核对所用模型的官方文档。
