# OpenTelemetry 参考

iCode 支持通过 OpenTelemetry 记录智能体运行时的追踪（traces）、日志（logs）和指标（metrics），可保存在本地，也可通过 OTLP/gRPC 导出到收集器。

## 启用与数据去向

### 启用配置

OpenTelemetry 默认关闭。可在 TUI 的[设置 → 安全管控 → 遥测](../guides/configuration/settings.md#遥测)中开启，或设置以下环境变量。**本页所有配置均在重启 iCode 后生效。**

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `CHRYS_OTEL` | `false` | 启用 OpenTelemetry 导出 |
| `CHRYS_OTEL_ENDPOINT` | 空 | 收集器端点，对应 TUI 中的“遥测端点” |
| `CHRYS_OTEL_SENSITIVE_DATA` | `false` | 在遥测中包含提示词、模型回复和工具参数等敏感内容 |

布尔值接受 `1`、`true`、`yes`、`on` 和 `0`、`false`、`no`、`off`（不区分大小写）。

TUI 中的修改会保存到 `settings.yaml`。若设置了有效的环境变量，环境变量优先且不会改写文件，TUI 中对应项将显示环境变量的值并禁止编辑。

关闭 `CHRYS_OTEL` 或 TUI 中的“OpenTelemetry 导出”后，即使配置了端点或敏感数据选项，也不会记录或发送任何遥测数据。

### 数据去向

启用后，若未配置收集器端点，追踪和日志保存在本地；配置任一端点后转为远端导出。每类数据使用的端点由[端点优先级](#端点优先级)决定：

| 数据类型 | 本地保存 | 远端导出（已为该类配置端点） |
| --- | --- | --- |
| 追踪 | 当前会话目录的 `otel/traces.jsonl` | 发送到收集器 |
| 日志 | 当前会话目录的 `otel/logs.jsonl` | 发送到收集器 |
| 指标 | 不保存 | 发送到收集器 |

本地文件在产生相应记录时创建，会话目录位置见[查找会话 ID 和会话保存位置](../guides/daily-use/sessions.md#查找会话-id-和会话保存位置)。

配置任一收集器端点并重启后，iCode 不再写本地文件；远端导出失败时也不会回退到本地，可能导致数据丢失。

## 敏感数据

开启“遥测中包含敏感数据”或设置 `CHRYS_OTEL_SENSITIVE_DATA=true` 后，追踪和日志会记录提示词、模型回复、工具参数和工具结果，其中可能包含文件内容、凭据或其他私密信息。该设置同时影响本地保存和远端导出。

**开启敏感数据后，工具调用耗时指标也会附带工具参数**，因此即使仅导出指标，也可能向收集器发送这些参数。

启用前请确认存储位置、访问权限与保留策略。关闭后不会删除此前已保存或已发送的记录。

## 连接收集器

远端导出需要支持 OTLP/gRPC 的收集器。请在启动 iCode 的环境中设置下文的标准 `OTEL_*` 环境变量并重启（iCode 不加载 `.env` 文件）。

### 端点优先级

三类数据共用的地址为**基础端点**，可通过 TUI 的“遥测端点”、`CHRYS_OTEL_ENDPOINT` 或 `OTEL_EXPORTER_OTLP_ENDPOINT` 设置。如需分别指定接收地址，可配置类型专用端点（仅覆盖对应类型）：

| 数据类型 | 专用端点环境变量 |
| --- | --- |
| 追踪 | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` |
| 日志 | `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` |
| 指标 | `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` |

同时存在多项配置时，每类数据按以下顺序取第一个非空值：

1. 对应类型的专用端点环境变量
2. `OTEL_EXPORTER_OTLP_ENDPOINT`
3. `CHRYS_OTEL_ENDPOINT`
4. TUI 中保存的“遥测端点”

若未设置基础端点、仅设置了某类数据的专用端点，则只导出该类数据，其余类型既不发送也不保存到本地。

标准 `OTEL_EXPORTER_OTLP_*` 变量不会显示在 TUI 的“遥测端点”中。若修改 TUI 端点后数据仍发往旧地址，请检查是否设置了优先级更高的环境变量。

### 协议与地址格式

iCode 仅支持 OTLP/gRPC，不支持 HTTP 导出。`OTEL_EXPORTER_OTLP_PROTOCOL` 应保持未设置或设为 `grpc`：设为 `http/protobuf` 或 `http` 会导致 OpenTelemetry 初始化完全失败（连本地记录也不可用）；设为其他不支持的值则不会导出任何数据。

端点须包含协议前缀：`http://` 用于未加密连接（适合本机收集器），`https://` 用于 TLS 加密连接（连接远端收集器时请使用 `https://` 并按要求配置认证）。

### 认证请求头

收集器需要请求头认证时，可使用以下环境变量：

| 环境变量 | 作用范围 |
| --- | --- |
| `OTEL_EXPORTER_OTLP_HEADERS` | 所有数据类型 |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | 追踪 |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | 日志 |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | 指标 |

格式为逗号分隔的 `名称=值`。请求头名称须全部小写（gRPC 拒绝大写名称），值按原样发送不做 URL 解码：

```bash
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <token>"
```

类型专用请求头会与通用请求头合并；同名时专用值优先。

### 本机连接示例

将追踪、日志和指标发送到本机未加密的 `http://localhost:4317`：

```bash
export CHRYS_OTEL=true
export CHRYS_OTEL_ENDPOINT=http://localhost:4317
icode
```

## 在接收端查看数据

### 服务标识

默认服务名（`service.name`）为 `chrys`，服务版本为当前 iCode 版本。多实例共用收集器时，可通过 `OTEL_SERVICE_NAME` 和 `OTEL_RESOURCE_ATTRIBUTES` 附加区分标签：

```bash
export OTEL_SERVICE_NAME=icode-test
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=staging,service.instance.id=test-01"
```

`OTEL_RESOURCE_ATTRIBUTES` 为逗号分隔的 `名称=值`，可覆盖同名默认属性；若其中包含 `service.name`，优先级高于 `OTEL_SERVICE_NAME`。

### 指标与验证

配置指标端点（或继承基础端点）后，iCode 每 5 秒导出以下指标：

| 指标 | 单位 | 统计内容 |
| --- | --- | --- |
| `gen_ai.client.operation.duration` | 秒 | 模型请求耗时 |
| `gen_ai.client.token.usage` | token | 模型请求的输入与输出 token 数（通过 `gen_ai.token.type` 区分 `input` / `output`） |
| `chrys.function.invocation.duration` | 秒 | 工具调用耗时 |

token 用量仅在模型响应返回统计数据时记录。启用并配置端点后，触发一次模型请求或工具调用即可在接收端查询上述指标验证导出是否正常。

若未收到数据，可依次检查：

1. 是否已启用 OpenTelemetry 并在修改配置后重启 iCode。
2. 收集器是否在该端点接收 OTLP/gRPC、`OTEL_EXPORTER_OTLP_PROTOCOL` 是否未设置或为 `grpc`，以及是否存在优先级更高的端点环境变量。
3. 认证请求头是否正确（名称须小写）。
