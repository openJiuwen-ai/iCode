# Configure web tools

Web tools let an agent look up online information: `web_search` searches the web and returns links and summaries, and `web_fetch` reads page text from a URL. This guide covers enabling both tools, where requests go, configuring search providers, and controlling network access.

**Web tools are off by default.** None of iCode's built-in agents (Code, QA, Explore, General) enable them, so no search or fetch requests are made until you turn them on.

`web_search` is separate from "File search" (`grep`, `glob`), which searches only local files.

## Turn on web tools

### Add the tools to an agent

Enter `/agents tools`, select an agent, check **Web search** and/or **Web fetch**, and click **Save**. With no provider configured, web search queries go to Exa (exa.ai); review [Where web requests go](#where-web-requests-go) before enabling it.

You can also enable them in an agent profile under `tools.builtins`:

```yaml
tools:
  builtins: [filesystem.read, search, web_search, web_fetch]
```

Web tools are configured per agent; sub-agents use them only if enabled in their own profiles. Editing and saving a built-in agent in the TUI saves your personal override (see [Override built-in agents](../../reference/agent-profile.md#override-built-in-agents)).

### Turn a web tool off

Press **F10** to open **Settings → Tools** and set **Web search mode** (default `auto`) or **Web fetch mode** (default `on`) to `off`. This sets the default and only affects agents that inherit it.

A `mode` set in an agent profile takes precedence over user settings. If an agent explicitly sets `auto` or `on`, turn it off by setting `mode: off` in that agent's profile (or disabling `web_search` / `web_fetch` in its tools):

```yaml
tools:
  web_fetch:
    mode: off
```

Settings changes apply when you close the dialog; agent tool changes apply to subsequent requests.

## Where web requests go

When `web_search` is enabled without a configured provider, default `auto` mode sends queries to **Exa's public anonymous endpoint (`https://mcp.exa.ai/mcp`)**, a free third-party service with rate limits and no API key required. iCode sends only the query and result count—not your files or conversation—though queries authored by the agent may contain task context. To use another service, see [Choose a search provider](#choose-a-search-provider).

`web_fetch` requests each URL directly from the target website (or via your [web proxy](#control-network-access)) with User-Agent `Chrys-Web/1.0`, sending no cookies or stored credentials.

Search results and fetched pages are returned as tool results and therefore sent to your model provider with the conversation. Requests happen only when the agent calls a tool, never at startup.

## Approve web tool calls

`web_search` and `web_fetch` require approval by default, even when an agent sets `approval.default: auto` (explicit `approval.overrides` still win, such as `approval.overrides: {web_search: auto}`):

- **Manual mode**: Every web tool call opens the approval dialog.
- **Automatic mode**: The approval judge model decides whether to approve.
- **Bypass mode** (including `icode run`): Calls run without asking.

See [Configure approval modes](./approval.md).

## Choose a search provider

Configure providers under `tools.web_search` in an agent profile (all fields are documented in the [agent profile reference](../../reference/agent-profile.md#toolsweb_search)):

| Mode | Behavior |
| --- | --- |
| `auto` | Uses anonymous Exa if no `providers` are configured; with `providers`, requires `fallback_chain` listing provider IDs in order. |
| `provider` | Uses the single provider named in `provider` (`fallback_chain` is not allowed). |
| `off` | Disables web search for this agent. |

Booleans are also accepted: `true` means `auto` (`on` for `web_fetch`) and `false` means `off`. Invalid combinations start the agent without web tools and show a warning; unknown modes or malformed entries invalidate the profile.

### Search services that need no key

| Type | Service |
| --- | --- |
| `exa_mcp` | Exa public endpoint (`auto` default) |
| `bing_html` | Bing search result pages |
| `duckduckgo_html` | DuckDuckGo HTML search result pages |
| `keenable` | Keenable public search API (keenable.ai, IP rate-limited) |

These types use fixed endpoints with no credentials and take only `type`. For example, to use DuckDuckGo:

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

`bing_html` and `duckduckgo_html` parse standard search pages, so availability depends on the site and network; captchas or blocked pages report errors rather than empty results.

### Search APIs with a key

| Type | Service | Typical key variable |
| --- | --- | --- |
| `tavily` | Tavily Search API | `TAVILY_API_KEY` |
| `brave` | Brave Search API | `BRAVE_SEARCH_API_KEY` |
| `exa` | Exa Search API (authenticated) | `EXA_API_KEY` |

Point `api_key_env` to the environment variable holding your key:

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

Keys are read from the launch environment (`.env` files are not loaded); restart iCode after changing them.

### Fall back to another provider

In `auto` mode, iCode tries providers in `fallback_chain` order and returns the first response (including empty results):

- On timeouts, persistent connection/5xx/408/429 failures (after one retry), unreachable hosts, or free-tier limits/blocks (such as `exa_rate_limited`), iCode moves to the next provider.
- For keyed or custom providers, HTTP 4xx errors (such as bad credentials) or invalid queries stop the chain immediately and return the status code.
- iCode only tries providers you list; there is no hidden fallback.

### Use your own search endpoint

`custom_http` connects to any JSON-returning HTTP search endpoint:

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

Custom endpoints must also be granted in user settings (**Settings → Tools → Custom search endpoints**, or user `settings.yaml`) with the exact endpoint URL and allowed environment variable names:

```yaml
tools:
  web_search:
    custom_endpoints:
      - url: https://search.example.com/v1/search
        credential_env_names: [CORP_SEARCH_API_KEY]
```

Mapping notes:

- `{$input: NAME}` substitutes search inputs (`query`, `limit`, `allowed_domains`, `blocked_domains`); `{$env: NAME}` substitutes a granted environment variable.
- `method` is `GET` (using `request.query_params`) or `POST` (also supporting `request.json`); `auth.location` is `header`, `query`, or `none`.
- `*_pointer` fields use JSON Pointer syntax; `results_pointer` and `url_pointer` are required.
- Built-in presets: `preset: searxng` (set your `endpoint` and enable JSON output on SearXNG) and `preset: serpapi` (grant `https://serpapi.com/search` with `SERPAPI_API_KEY`).

### DeepSeek Search API

You can point local `web_search` at DeepSeek's standalone Search API using `custom_http`:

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

Grant the endpoint in user `settings.yaml` and set `DEEPSEEK_API_KEY` in your environment:

```yaml
tools:
  web_search:
    custom_endpoints:
      - url: https://api.deepseek.com/v1/tools/search
        credential_env_names: [DEEPSEEK_API_KEY]
```

See the [DeepSeek search guide](https://api-docs.deepseek.com/guides/search/) for query syntax, billing, and limits. iCode's `web_fetch` reads pages directly and does not call DeepSeek's Fetch API.

## Control network access

Network restrictions are configured only in **user settings** (working-directory settings and agent profiles cannot loosen them). Common search options are on **Settings → Tools**; see the [settings file reference](../../reference/settings.md#web-tools) for all keys.

Origin list entries must be exact origins (scheme, host, and optional port—such as `https://docs.example.com` or `http://127.0.0.1:8080`—with no paths, credentials, or wildcards). Each entry matches only that exact origin and does not cover subdomains or `www.` variants—list each variant separately:

- **HTTPS only**: Plain `http://` is blocked unless listed in `http_origins`.
- **Public addresses only**: Private, loopback, and link-local destinations are blocked unless listed in `private_origins`.
- **Fetch allow/deny lists**: `web_fetch.denied_origins` always wins; when `web_fetch.allowed_origins` is non-empty, only listed origins can be fetched. Search and fetch lists are independent.
- **Dedicated proxy**: Web tools ignore `HTTP_PROXY` / `HTTPS_PROXY`. Set `tools.web_egress.proxy_url` to an `http://` or `https://` proxy (no credentials or path). Environment CA settings such as `SSL_CERT_FILE` still apply.

For example, to use a local SearXNG instance at `http://127.0.0.1:8080/search`, grant it in `custom_endpoints` and add `http://127.0.0.1:8080` to both `tools.web_search.private_origins` and `tools.web_search.http_origins`.

### Use a fake-IP proxy

Proxies such as Clash or Surge in TUN/fake-IP mode return placeholder addresses in `198.18.0.0/15`, which fail with `private_address_blocked`. To use one:

1. Set `tools.web_egress.proxy_url` to the proxy's HTTP port (such as `http://127.0.0.1:7890`).
2. Set `tools.web_egress.proxy_dns` to `remote`:

```yaml
tools:
  web_egress:
    proxy_url: http://127.0.0.1:7890
    proxy_dns: remote
```

With `remote`, the proxy resolves hostnames and handles private-address filtering for resolved names (and can also reach IPv6-only sites through the proxy). iCode still enforces HTTPS-only, origin lists, TLS certificate checks, and blocks literal private URLs (such as `https://127.0.0.1` or `https://localhost`) unless the origin is listed in `private_origins`. iCode never switches to `remote` automatically.

## Domain filtering, timeouts, and content limits

- **Domain filtering**: Agents can pass `allowed_domains` or `blocked_domains` (not both; subdomains included) to `web_search`.
- **Timeouts and retries**: Defaults are 30s for search and 60s for fetch (configurable from 1 to 120s in user settings or agent profiles). Transient connection errors and HTTP 5xx/408/429 retry once within the timeout budget.
- **Content and size limits**: `web_fetch` uses GET for text, HTML (converted to Markdown), JSON, and XML; it does not run JavaScript and rejects binary files (PDFs, images). Cross-site redirects are not followed automatically—the new URL is returned to the agent. Responses cap at 2 MiB; outputs default to 16,000 tokens for `web_fetch` (`tools.web_fetch.max_tokens`, up to 64,000) and ~8,000 tokens for `web_search`.
- **Untrusted external data**: Search results and fetched pages are marked as untrusted external data; verify critical claims against the source links.

## Provider-run web tools

If a model profile declares a server-side web tool in `chat_options` (such as DeepSeek Responses API's `tools: [{"type": "web_search"}]`; see [Chat Options](./chat-options.md)), the provider's tool takes over that name and disables the matching local tool for that run with a notice (leaving the other tool unaffected).

Provider-run tools execute on the model provider's side and are not governed by iCode's approval or network rules. Remove the declaration from `chat_options` to use iCode's local tools instead.

## When web tools do not appear

If setup fails (such as a missing key variable or ungranted custom endpoint), the agent still starts without web tools and shows a warning with the reason. Check that:

- `web_search` or `web_fetch` is enabled in `tools.builtins`.
- The tool's mode is not `off` (in the agent profile or **Settings → Tools**).
- Required API key environment variables are set before starting iCode.
- The model profile does not declare a provider-run web tool with the same name.

Enter `/runtime` to inspect loaded tools (see [Tool kinds and names](../../reference/tool-kinds-and-names.md)).
