# 与 iCode 的集成

本文面向维护 Brief 或适配新版 iCode 的开发者。适用于 iCode 0.41.0。

## 加载方式

[安装与更新](../README.md#安装与更新)支持本地目录、Git 子目录和手动复制。三种方式共用根目录 `__init__.py`，无需修改宿主或添加依赖。

受管安装遵循 [iCode 插件与 Bundle 规范](../../../docs/zh-Hans/guides/extensions/plugins.md)。`icode.plugin.yaml` 声明 `extension/brief` 的接口、构建期运行实例和模型访问权限。`shortcut/brief` 随包启用，要求当前智能体已挂载四个工具。可选的 `agent/brief-eval` 默认关闭，通过 `eval_model` 绑定已有的宿主模型，审批策略由宿主控制。

受管工具的类型名由宿主生成。后置钩子比较目标绑定与上下文的绑定，手动安装时按扩展类型识别自身调用。运行实例从 `ctx.session_data_dir` 读写当前会话，从 `ctx.data_dir` 读取维护模型设置，见[数据存储](how-it-works.md#数据存储)。

## 扩展接口

`__init__.py` 使用以下公开接口：

| 接口 | 函数 | 用途 |
| --- | --- | --- |
| `@extension.runtime` | `start` | 为主会话创建运行实例，会话关闭时释放 |
| `@extension.on_history_change` | `reconcile` | 移除失效输入，保留已执行工具的记录 |
| `@extension.on_user_input` | `capture` | 保存用户原话，识别状态查询 |
| `@extension.context` | `instructions` | 每回合提供工具说明和阅读说明，处理待整理的证据 |
| `@extension.after_tool` | `stage` | 暂存工具调用与结果，在时限内整理先前已确认的证据 |
| `extension.on_tool_result` | `confirm_tool_result` | 核对最终结果，写入证据 |
| `@extension.before_model` | `offer` | 请求模型前投递新版简报 |
| `@extension.after_model` | `reply` | 保存智能体的回复，标记回合结束时待处理的证据 |

四个工具按 `tools/brief.yaml` 注册。正式入口只装配一次扩展，兼容旧宿主的完整注册器在显式访问旧接口时才加载。

除公开接口外，插件还引用了 iCode 的模型客户端、会话与平台工具，以及弹窗使用的终端界面组件。这些内部接口可能随版本变化，集中在 `__init__.py` 和 `scripts/brief/adapters/` 中。升级 iCode 后，请重新运行插件测试，并在实际会话中检查。

### 输入与输出

![Brief 在 iCode 中的输入、处理与输出，实线为公开扩展接口，虚线为 iCode 内部接口](images/host-interfaces.svg)

简报通过 `before_model` 返回的上下文更新投递，不修改工具结果。

子智能体、工作流节点和旁路提问不创建 Brief 运行实例。

## 维护请求

- 维护请求通过 iCode 的模型客户端发送，使用模型配置中的服务地址和密钥。
- Brief 的独立请求每轮默认最多 40 次、合计 655,360 个 token，最多同时进行 2 次。自动维护、普通更新和检索最多使用前 80% 的额度。只有显式复核及其前置整理能使用最后 20%。其中检索本身另限 8 次和 65,536 个 token。这份额度由 Brief 单独管理，不与其他扩展共用。服务返回用量后，插件将其记入 iCode 会话。服务没有返回用量时，成功的请求按收到的文本估算，取消或失败的请求保留预留额度。估算值不计入宿主用量。
- 发送前预估输入长度，并为输出留出空间。如果模型窗口放不下输入和最小回答，返回 `context_window_exceeded`，不发送该请求。辅助请求不会继承主会话的存储开关或会话续接参数。
- 首次请求默认最多输出 16,384 个 token，截断后重试的预算最多为 32,768 个 token。两次都受模型配置的输出上限约束。达到上限时，Brief 会报告截断。
- OpenAI 兼容服务默认使用 `temperature=0` 和 JSON 模式。服务明确拒绝其中一项时，改用模型配置自身的选项重试一次，此后沿用。
- Anthropic 服务不发送 `temperature`、`response_format` 和 `thinking`，由提示词要求返回 JSON。
- 使用 OpenRouter 和 `deepseek-openai` 时，维护请求关闭推理。
- [固定维护模型](usage.md#维护模型)优先。未指定时，TUI 从当前会话的引擎读取生效配置，`icode run` 从当前客户端获取配置 ID 并核对服务地址、请求选项和账户信息。无界面模式依赖 iCode 0.41 的客户端内部结构，无法确认时暂停模型请求，不回退到全局默认模型或 `ctx.model`。

无界面模式通过 `ModelProfileRegistry` 按配置 ID 查找唯一的本地文件。注册表无法确定某次请求使用的连接，因此仍需读取 `wire._request_headers` 和 `wire._observer._connection` 核对会话和配置。核对请求头与账户还依赖 `sdk_client._custom_headers` 以及 `clients` 的 `_build_default_headers`、`_provider_sdk_user_agent` 和 `_resolve_profile_api_key`。凭据只在内存中比较。

升级 iCode 或 SDK 后，运行 `plugins/brief/tests/test_host_flow.py`。请确认用 `-m` 临时切换模型时跟随当前配置，同名模型指向不同服务时选对地址，配置与连接不一致时停止请求。

## 目录结构

```text
plugins/brief/
├── __init__.py          iCode 加载的入口
├── icode.plugin.yaml    插件清单
├── tools/               四个工具的定义
├── hooks/ contexts/ runtime/ model/ ui/
│                        Brief 内部适配器声明，加载时会校验
├── scripts/brief/
│   ├── adapters/        与 iCode 对接的代码
│   └── implementation/  要求、证据、结论和复核的核心逻辑
├── shortcuts/brief.md   `/brief` 快捷指令模板
├── agents/              评测用智能体配置
├── status.py            命令行状态查看，不依赖 iCode
├── patches/             iCode 源码的可选补丁
├── docs/                插件文档
└── tests/               插件测试
```

## 测试

在 iCode 源码根目录执行：

```bash
uv run icode plugin validate plugins/brief
uv run pytest plugins/brief/tests
```

`test_host_flow.py` 通过 iCode 的扩展接口运行插件，覆盖用户输入、工具结果、简报投递和复核。适配新版 iCode 时，先检查该文件的结果。

构建号同时写在 `icode.plugin.yaml` 的 `version` 和 `CHANGELOG.md` 最新一节的标题中，测试会检查两者是否一致。

修改 `shortcuts/brief.md` 时，需同步修改 `scripts/brief/adapters/shortcuts/brief.md`。插件按模板全文识别状态查询，手动安装的用户需要重新复制模板，受管安装会随包更新。
