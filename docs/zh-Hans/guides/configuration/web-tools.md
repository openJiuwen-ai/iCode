# 配置网络工具

网络工具让智能体可以检索互联网资料：`web_search` 搜索网页并返回链接与摘要，`web_fetch` 按指定 URL 读取页面文本。本指南介绍如何启用这两个工具、请求去向、搜索提供方配置以及网络访问限制。

**网络工具默认关闭。** iCode 自带的智能体（Code、QA、Explore、General）均未启用网络工具；在你主动启用前，iCode 不会发送搜索或网页抓取请求。

`web_search` 与仅搜索本地文件的“文件搜索”工具（`grep`、`glob`）相互独立。

## 启用网络工具

### 为智能体添加工具

输入 `/agents tools`，选中目标智能体，勾选“网络搜索”或“网页读取”并点击“保存”即可生效。未配置其他提供方时，网络搜索默认发送至 Exa（exa.ai），启用前建议先了解[网络请求的去向](#网络请求的去向)。

也可以在智能体配置文件的 `tools.builtins` 中启用：

```yaml
tools:
  builtins: [filesystem.read, search, web_search, web_fetch]
```

网络工具按智能体独立配置，子智能体只有在自身配置中启用后才能使用。在 TUI 中编辑并保存内置智能体时，iCode 会保存一份你的自定义覆盖配置（参见[覆盖内置智能体](../../reference/agent-profile.md#覆盖内置智能体)）。

### 关闭网络工具

按 **F10** 打开“设置 → 工具”，可将“网络搜索模式”（默认 `auto`）或“网页读取模式”（默认 `on`）设为 `off`。这项设置是默认值，仅影响未单独配置 `mode` 的智能体。

智能体配置文件中的 `mode` 优先级高于用户设置。如果某个智能体已显式配置为 `auto` 或 `on`，将其关闭需要在该智能体配置中改设为 `mode: off`（或取消启用对应的 `web_search` / `web_fetch` 工具）：

```yaml
tools:
  web_fetch:
    mode: off
```

用户设置的修改在关闭窗口后生效；智能体工具修改对后续请求生效。

## 网络请求的去向

启用 `web_search` 且未指定提供方时，默认 `auto` 模式会将搜索请求发往 **Exa 的公开匿名端点 `https://mcp.exa.ai/mcp`**（第三方免费服务，无需密钥，有速率限制）。iCode 只发送搜索词与结果数量，不会发送你的本地文件或完整对话；但搜索词由智能体生成，可能包含任务上下文，请注意隐私。如需更换提供方，参见[选择搜索提供方](#选择搜索提供方)。

`web_fetch` 直接向目标网站发起请求（配置代理时经由[网络代理](#控制网络访问)），User-Agent 为 `Chrys-Web/1.0`，不发送 Cookie 或本地凭据。

搜索结果和抓取的页面文本会作为工具结果返回给模型。所有网络请求仅在智能体调用工具时发起，启动时不发请求。

## 审批网络工具调用

`web_search` 和 `web_fetch` 默认需要审批，即使智能体配置了 `approval.default: auto` 也不例外（显式 `approval.overrides` 仍可覆盖，例如 `approval.overrides: {web_search: auto}`）：

- **手动模式**：每次调用均弹出审批对话框。
- **自动模式**：由审批裁判模型评估是否放行。
- **绕过模式**（含 `icode run`）：不经询问直接执行。

详见[配置审批模式](./approval.md)。

## 选择搜索提供方

在智能体配置文件的 `tools.web_search` 下配置提供方（完整字段见[智能体配置文件参考](../../reference/agent-profile.md#toolsweb_search)）：

| 模式 | 行为 |
| --- | --- |
| `auto` | 未配置 `providers` 时使用匿名 Exa；配置了 `providers` 时须同时通过 `fallback_chain` 指定尝试顺序。 |
| `provider` | 仅使用 `provider` 指定的单个提供方（不能设置 `fallback_chain`）。 |
| `off` | 为该智能体关闭网络搜索。 |

也支持布尔简写：`true` 等同 `auto`（`web_fetch` 为 `on`），`false` 等同 `off`。配置组合无效时，智能体会不带网络工具启动并显示警告；未知模式或格式错误会使配置文件加载失败。

### 无需密钥的搜索服务

| 类型 | 服务 |
| --- | --- |
| `exa_mcp` | Exa 公开端点（`auto` 默认） |
| `bing_html` | Bing 网页搜索结果 |
| `duckduckgo_html` | DuckDuckGo HTML 搜索结果 |
| `keenable` | Keenable 公开搜索 API（keenable.ai，按 IP 限流） |

这些类型端点固定、无需凭据，仅需填写 `type`。例如改用 DuckDuckGo：

```yaml
tools:
  builtins: [filesystem.read, search, web_search, web_fetch]
  web_search:
    mode: provider
    provider: ddg
    providers:
      ddg:
        type: duckduckgo_html
```

`bing_html` 和 `duckduckgo_html` 解析普通网页结果，可用性取决于网络与目标站点；遇到验证码或拦截页时会返回错误，不会伪装为空结果。

### 需要密钥的搜索 API

| 类型 | 服务 | 常用环境变量 |
| --- | --- | --- |
| `tavily` | Tavily Search API | `TAVILY_API_KEY` |
| `brave` | Brave Search API | `BRAVE_SEARCH_API_KEY` |
| `exa` | Exa Search API（认证版） | `EXA_API_KEY` |

通过 `api_key_env` 指定环境变量名：

```yaml
tools:
  web_search:
    mode: auto
    fallback_chain: [primary, backup]
    providers:
      primary:
        type: tavily
        api_key_env: TAVILY_API_KEY
      backup:
        type: exa
        api_key_env: EXA_API_KEY
```

密钥从启动 iCode 的环境变量中读取（不读取 `.env` 文件），修改环境变量后需重启 iCode。

### 回退到其他提供方

在 `auto` 模式下，iCode 按 `fallback_chain` 顺序尝试提供方，并返回第一个有效结果（含空结果）：

- 提供方超时、临时网络/服务端故障（重试一次后仍失败）、无法连接，或免费服务触发限流/拦截（如 `exa_rate_limited`）时，自动尝试链中的下一个提供方。
- 需要密钥的提供方或自定义端点返回 HTTP 4xx（如密钥错误）或请求本身无效时，回退链立即中止并报告状态码。
- iCode 仅尝试你列出的提供方，不会暗中回退到其他服务。

### 使用自己的搜索端点

`custom_http` 可接入任意返回 JSON 的 HTTP 搜索接口：

```yaml
tools:
  builtins: [web_search]
  web_search:
    mode: provider
    provider: corporate
    providers:
      corporate:
        type: custom_http
        endpoint: https://search.example.com/v1/search
        method: POST
        auth:
          location: header
          name: Authorization
          prefix: "Bearer "
          key_env: CORP_SEARCH_API_KEY
        request:
          json:
            query: {$input: query}
            limit: {$input: limit}
        response:
          results_pointer: /data/items
          url_pointer: /link
          title_pointer: /title
          snippet_pointer: /summary
```

自定义端点必须在用户设置中显式授权（在“设置 → 工具 → 自定义搜索端点”或用户 `settings.yaml` 中添加），列出精确的端点 URL 及允许读取的环境变量名：

```yaml
tools:
  web_search:
    custom_endpoints:
      - url: https://search.example.com/v1/search
        credential_env_names: [CORP_SEARCH_API_KEY]
```

映射说明：

- `{$input: NAME}` 替换搜索参数（`query`、`limit`、`allowed_domains`、`blocked_domains`）；`{$env: NAME}` 替换已授权的环境变量。
- `method` 支持 `GET`（使用 `request.query_params`）或 `POST`（支持 `request.json`）；`auth.location` 支持 `header`、`query` 或 `none`。
- `*_pointer` 使用 JSON Pointer 语法，`results_pointer` 和 `url_pointer` 必填。
- 内置两种预设：`preset: searxng`（需填写实例 `endpoint` 并开启 SearXNG 的 JSON 输出）和 `preset: serpapi`（需授权 `https://serpapi.com/search` 及 `SERPAPI_API_KEY`）。

### DeepSeek Search API

可通过 `custom_http` 让本地 `web_search` 调用 DeepSeek 独立 Search API。在智能体配置文件中配置：

```yaml
tools:
  builtins: [filesystem.read, search, web_search]
  web_search:
    mode: provider
    provider: deepseek
    providers:
      deepseek:
        type: custom_http
        endpoint: https://api.deepseek.com/v1/tools/search
        method: POST
        auth:
          location: header
          name: Authorization
          prefix: "Bearer "
          key_env: DEEPSEEK_API_KEY
        request:
          json:
            query: {$input: query}
            count: {$input: limit}
        response:
          results_pointer: /results
          url_pointer: /url
          title_pointer: /title
          snippet_pointer: /summary
```

并在用户 `settings.yaml` 中授权端点、在启动环境中设置 `DEEPSEEK_API_KEY`：

```yaml
tools:
  web_search:
    custom_endpoints:
      - url: https://api.deepseek.com/v1/tools/search
        credential_env_names: [DEEPSEEK_API_KEY]
```

接口字段、计费与限制见 [DeepSeek 网页搜索与抓取文档](https://api-docs.deepseek.com/zh-cn/guides/search/)。iCode 的 `web_fetch` 直接读取网页，不调用 DeepSeek Fetch API。

## 控制网络访问

网络访问限制只能在**用户设置**中配置（工作目录设置和智能体配置无法放宽），常用搜索项可在“设置 → 工具”中修改，完整键名见[设置文件参考](../../reference/settings.md#网络工具)。

来源列表中的条目均为精确的 origin（协议 + 主机 + 可选端口，如 `https://docs.example.com`、`http://127.0.0.1:8080`，不支持路径、凭据和通配符），每个条目仅匹配这一个来源，不会自动匹配子域名或 `www.` 变体（如需一并限制或放行，请分别列出）：

- **仅限 HTTPS**：拒绝明文 `http://`，除非来源位于对应的 `http_origins`。
- **仅限公网地址**：拒绝解析到私有、回环或链路本地地址的目标，除非来源位于对应的 `private_origins`。
- **网页读取黑白名单**：`web_fetch.denied_origins` 始终优先；`web_fetch.allowed_origins` 非空时仅允许读取所列来源。搜索与网页读取的例外列表互不通用。
- **独立代理**：网络工具忽略 `HTTP_PROXY` / `HTTPS_PROXY`，如需代理请配置 `tools.web_egress.proxy_url`（仅 `http://` 或 `https://`，不含凭据与路径）；环境变量中的证书设置（如 `SSL_CERT_FILE`）仍生效。

例如，访问本机 `http://127.0.0.1:8080/search` 的 SearXNG 实例时，除了在 `custom_endpoints` 授权外，还需将 `http://127.0.0.1:8080` 同时加入 `tools.web_search.private_origins` 和 `tools.web_search.http_origins`。

### 使用 fake-IP 代理

Clash、Surge 等开启 TUN / fake-IP 模式的代理会返回 `198.18.0.0/15` 占位地址，导致请求被拦截并提示 `private_address_blocked`。配置方法：

1. 将 `tools.web_egress.proxy_url` 设为代理的 HTTP 端口（如 `http://127.0.0.1:7890`）。
2. 将 `tools.web_egress.proxy_dns` 设为 `remote`：

```yaml
tools:
  web_egress:
    proxy_url: http://127.0.0.1:7890
    proxy_dns: remote
```

设为 `remote` 后由代理解析主机名并承担对域名解析结果的私有地址拦截（也能经代理访问仅支持 IPv6 的站点）；iCode 仍会强制执行仅限 HTTPS、来源列表、TLS 证书校验，并继续拦截 URL 中直接写入的私有地址（如 `https://127.0.0.1`、`https://localhost`，除非该来源已加入 `private_origins`）。iCode 不会自动切换为 `remote`。

## 域名筛选、超时与内容限制

- **域名筛选**：智能体调用 `web_search` 时可通过 `allowed_domains` 限定域名或 `blocked_domains` 排除域名（二者不可同时使用，包含子域名）。
- **超时与重试**：搜索默认超时 30 秒、网页读取默认超时 60 秒（可在用户设置或智能体配置中设为 1～120 秒）。临时连接错误或 HTTP 5xx/408/429 会在超时预算内自动重试一次。
- **网页内容与大小限制**：`web_fetch` 通过 GET 读取文本、HTML（转为 Markdown）、JSON 和 XML，不执行 JavaScript，拒绝 PDF、图片等二进制文件；跨站重定向不自动跟随，会返回新 URL 供智能体按需读取。单次响应上限 2 MiB；返回内容默认限制为 `web_fetch` 16,000 token（`tools.web_fetch.max_tokens` 最高 64,000）和 `web_search` 约 8,000 token。
- **外部数据提示**：搜索结果和网页文本均来自外部并标记为不可信数据，采纳关键信息前请核对原始链接。

## 由提供方运行的网络工具

若模型配置在 `chat_options` 中声明了服务端网络工具（例如 DeepSeek Responses API 的 `tools: [{"type": "web_search"}]`，参见 [Chat 选项](./chat-options.md)），提供方的工具会接管同名工具；如果智能体同时启用了本地同名工具，本地工具会在该次运行中自动停用并提示（不影响另一工具）。

服务端网络工具在模型提供方侧执行，不受 iCode 审批与网络访问限制约束；如需改用本地工具，从 `chat_options` 中移除该声明即可。

## 网络工具没有出现时

若缺少密钥环境变量或自定义端点未授权，智能体仍会启动但不加载网络工具，并在启动时提示原因。请检查：

- 智能体的 `tools.builtins` 是否已勾选或包含 `web_search` / `web_fetch`。
- 工具模式是否被设为 `off`（智能体配置或“设置 → 工具”）。
- 所需环境变量是否已在启动环境中设置（修改后需重启 iCode）。
- 模型配置的 `chat_options` 是否声明了同名的服务端网络工具。

输入 `/runtime` 可查看当前实际加载的工具列表（参见[工具类别和名称](../../reference/tool-kinds-and-names.md)）。
