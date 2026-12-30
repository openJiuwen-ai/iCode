# `@icode-teams/plugin-sdk` 0.1.x

本目录提供 Host API 6 原生插件使用的 0.1.x 契约、ESM 实现和 TypeScript 类型。插件可以直接从包根导入 `defineClientPlugin`。

[独立连接器模板](../../examples/third-party-plugin-template/README.md) 使用 [1.x 工作区 SDK](../../packages/plugin-sdk/package.json) 和 `teams-plugin`。这两个 SDK 的 npm 包名相同，子路径和 API 不同。模板中的 `/host`、`/foundation` 和 `/node` 来自 1.x，按模板说明在单独目录安装。

无论插件是**独立工具页面**、**后台/定时任务**、**终端/WebSocket 中继**、**无头外部数据源（`external-records-v1`）**，还是**第三方 IM 渠道适配器（`im-channel-v1`）**，都从这一个包按子路径按需引入标准契约与测试工具，直接复用 Teams 宿主单一事实源。

## 模块结构（Subpath Exports）

| 子路径 | 适用场景 | 主要导出 |
| --- | --- | --- |
| `@icode-teams/plugin-sdk` | **所有三方插件通用** | Host API 6 Manifest / 运行时类型、`defineThirdPartyManifest`、`defineClientPlugin`、`createPluginHttpError`、`PluginError`、`pluginStateError`、`schedules` |
| `@icode-teams/plugin-sdk/ui` | **带独立页面/设置页/卡片的插件** | UI API 契约、`SlotContribution`、`UiMountContext`、`UI_TOKENS`（`--ui-*` 变量）、`uiVar`、`uiClasses`、`createTeamsAntdThemeConfig`、`createPluginBrowserClient`、`confirmAction`、`trackUiDrafts` |
| `@icode-teams/plugin-sdk/external-records` | **只读外部数据源插件** | `EXTERNAL_RECORDS_CAPABILITY`、`EXTERNAL_RECORDS_DISPATCH_ACTIONS`、`defineExternalRecordsProvider`、`externalRecordsManifestDefaults`、`externalRecordNotFound`、`externalRecordsLoginRequired` 与全套响应校验器 |
| `@icode-teams/plugin-sdk/im-channel` | **第三方 IM 渠道插件（如企业内网 IM）** | `IM_CHANNEL_CAPABILITY`、`IM_CHANNEL_DISPATCH_ACTIONS`、`defineIMChannelProvider`、`imChannelManifestDefaults`、`IMChannelError`、`readIMChannelErrorKind`、`encodeIMCursor`/`decodeIMCursor`、`imMessageKey`/`imConversationKey` 与能力接口 |
| `@icode-teams/plugin-sdk/terminal` | **终端/长连接插件** | `TerminalServiceContract`、`TerminalLeaseHandle`、`browserContext`、`terminalRoute`、`buildTerminalWebSocketPath` |
| `@icode-teams/plugin-sdk/testing` | **本地单测与上线前合规检查** | `validateThirdPartyManifest`、`validateThirdPartyPackageJson`、`createMockPluginHarness`、`verifyExternalRecordsProvider`、`verifyIMChannelProvider` |

## 快速上手

### 1. 通用 Host API 6 插件（非数据源）

```ts
import {
  defineClientPlugin,
  defineThirdPartyManifest,
  createPluginHttpError,
} from '@icode-teams/plugin-sdk'

export const version = '1.0.0'

export const manifest = defineThirdPartyManifest({
  id: 'my-tool',
  version,
  business: 'business.js',
  contract: 'contract.js',
  ui: 'ui.js',
  uiApi: '2',
  contributions: [
    { id: 'my-page', slot: 'page', title: '我的工具', icon: 'appstore' },
  ],
})

export default defineClientPlugin({
  id: 'my-tool',
  version,
  setup(ctx, config) {
    const logger = ctx.logger('my-tool')
    ctx.effect(() => () => logger.info('disposed'))
    return {
      async call(input) {
        if (!input || typeof input !== 'object') {
          throw createPluginHttpError(400, 'invalid-input', '请求体必须是对象')
        }
        return { ok: true, dataDir: config.dataDir }
      },
    }
  },
})
```

### 2. UI 样式与主题对齐（跨框架，不绑定 React / antd）

Teams 宿主页面已全局注入 `--ui-*` CSS 变量与基础语义类，取值随用户选择的明暗与调色板（紫藤、松烟、青瓷、夜航、钴蓝、高对比）自动切换。插件可自由选择任意前端技术栈：

```ts
import {
  UI_TOKENS,
  uiClasses,
  uiVar,
  createPluginBrowserClient,
  createTeamsAntdThemeConfig,
} from '@icode-teams/plugin-sdk/ui'

// 1) 任意框架 / 原生 CSS 直接引用 Token（明暗与调色板切换均自动跟随）
const cardStyle = `background: ${uiVar(UI_TOKENS.color.surface)}; border: 1px solid ${uiVar(UI_TOKENS.color.border)};`

// 2) 调用自身业务模块（自动处理 /api/browser-session CSRF 与 observation 追踪）
const rpc = createPluginBrowserClient('my-tool')
const status = await rpc.call({ action: 'status' })

// 3) 若插件恰好使用 antd 6，可传入 antd 的 theme 算法对象实现视觉一致（SDK 本身不依赖 antd/react）；
//    第三个参数传当前调色板，并在 context.appearance.subscribe 回调里重算（明暗或调色板变化都会触发）
// const themeConfig = createTeamsAntdThemeConfig(context.appearance.mode(), antdTheme, context.appearance.palette?.())
```

### 3. 无头外部数据源插件（`external-records-v1`）

```ts
import { defineClientPlugin, defineThirdPartyManifest } from '@icode-teams/plugin-sdk'
import {
  defineExternalRecordsProvider,
  externalRecordNotFound,
  externalRecordsLoginRequired,
  externalRecordsManifestDefaults,
} from '@icode-teams/plugin-sdk/external-records'

export const version = '1.0.0'

export const manifest = defineThirdPartyManifest({
  id: 'jira-connector',
  version,
  business: 'business.js',
  contract: 'contract.js',
  ...externalRecordsManifestDefaults(),
  dependencies: [
    { componentId: 'auth-management', range: '>=0.1.0 <1.0.0-0', host: 'core' },
  ],
})

const handleExternalRecords = defineExternalRecordsProvider({
  descriptor: {
    displayName: 'Jira 问题单',
    itemLabel: '问题单',
    match: { keyPrefixes: ['PROJ'], urlHosts: ['jira.example.com'] },
    views: [{ key: 'assigned', label: '指派给我', default: true }],
    sections: [{ key: 'comments', label: '评论' }],
  },
  async listSources() {
    return [{ key: 'jira-prod', name: 'Jira 生产', status: 'authenticated' }]
  },
  async listItems(req) {
    if (req.sourceKey === 'unauth') return externalRecordsLoginRequired(req.sourceKey)
    return { items: [], hasMore: false, total: 0 }
  },
  async getItem(req) {
    throw externalRecordNotFound(req.key)
  },
  async listSection() {
    return { items: [], total: 0 }
  },
})

export default defineClientPlugin({
  id: 'jira-connector',
  version,
  setup: () => ({ call: handleExternalRecords }),
})
```

### 4. 第三方 IM 渠道插件（`im-channel-v1`）

适合企业内网 IM 或自定义消息渠道插件：通过 `capabilities: ['im-channel-v1']` 与 `dispatchActions` 声明可被业务插件动态发现并按最小权限调用的公共 `im.*` 动作；CLI 安装、扫码登录或后台保活等渠道私有运维动作通过 `managementCall` 仅供自身页面与定时任务调用，不暴露给其他插件。

```ts
import { defineClientPlugin, defineThirdPartyManifest } from '@icode-teams/plugin-sdk'
import { defineIMChannelProvider, imChannelManifestDefaults } from '@icode-teams/plugin-sdk/im-channel'

export const version = '1.0.0'

export const manifest = defineThirdPartyManifest({
  id: 'corp-im-channel',
  version,
  business: 'business.js',
  contract: 'contract.js',
  ...imChannelManifestDefaults(['im.message.send', 'im.message.history']),
})

const handleCall = defineIMChannelProvider({
  descriptor: {
    channel: 'corp-im',
    displayName: '企业 IM',
    executionHost: 'client',
    authModel: 'user-interactive',
    capabilities: ['connection.probe', 'message.send', 'history.cursor'],
    messageSend: {
      supportedTargets: ['group', 'user'],
      supportsText: true,
      supportsImage: false,
      supportsFile: false,
      supportsTextWithAttachment: false,
      supportsImageAndFileTogether: false,
      localPathAttachments: true,
      deliveryReceipt: 'accepted',
    },
    historyCursor: { directions: ['older', 'newer'], supportsRecallDetection: false },
  },
  async probeConnection() {
    return { state: 'ready', channel: 'corp-im', connectionId: 'default', checkedAt: new Date().toISOString() }
  },
  async sendMessage(request) {
    return { channel: 'corp-im', connectionId: 'default', target: request.target, messageIds: ['m-1'], sentAt: new Date().toISOString() }
  },
  async readCursorHistory(query) {
    return { channel: 'corp-im', connectionId: 'default', conversationId: query.conversationId, direction: query.direction, messages: [], hasMore: false }
  },
  async managementCall(input) {
    return { ok: true, input }
  },
})

export default defineClientPlugin({
  id: 'corp-im-channel',
  version,
  setup: () => ({ call: handleCall }),
})
```

### 5. 本地合规测试（上线前防翻车）

```ts
import {
  createMockPluginHarness,
  validateThirdPartyManifest,
  validateThirdPartyPackageJson,
  verifyExternalRecordsProvider,
  verifyIMChannelProvider,
} from '@icode-teams/plugin-sdk/testing'

validateThirdPartyManifest(manifest)
validateThirdPartyPackageJson(pkgJson, manifest)

const harness = createMockPluginHarness()
const service = await harness.mount(pluginEntry, 'jira-connector', '1.0.0')
await verifyExternalRecordsProvider(service.call, {
  sampleSourceKey: 'jira-prod',
  missingKey: 'PROJ-999999',
  unauthenticatedSourceKey: 'unauth',
})
await harness.dispose()
```

### 6. 安装到本机 Teams 客户端联调

无需拉取 Teams 源码或发布到 npm Registry，可直接用已安装的客户端 CLI（正式版 `icode-teams` 或测试版 `icode-teams-test`）从构建目录或 `npm pack` 产物安装并热重载：

```sh
icode-teams plugin-install-local ./dist          # 或 ./my-plugin-1.0.0.tgz
icode-teams plugin-install-local ./dist --watch  # 监听目录变更自动热重载（支持同版本原地重载）
icode-teams plugin-local-uninstall my-tool
```

## 仓内构建与打包

在主仓根目录安装依赖后执行以下命令。

```sh
mkdir -p dist
node framework/sdk/scripts/build.mjs
(cd framework/sdk && npm pack --ignore-scripts --pack-destination ../../dist)
```

编译文件和 Apache-2.0 许可全文输出到 `framework/sdk/dist/`。打包后的 `dist/icode-teams-plugin-sdk-0.1.0.tgz` 可通过 `npm install /path/to/icode-teams-plugin-sdk-0.1.0.tgz` 安装。
