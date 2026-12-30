# iCode Teams 三方适配器插件仓库模板（`acme-connector`）

本目录提供独立仓库开发 iCode Teams 三方业务插件的最小脚手架，演示以下核心契约：

- **三方边界清单**（`manifest.json`）：声明 `sourceKind: "third-party"`、统一前缀 `acme-`、`startup: "optional"`，禁止申请宿主特权字段；服务端声明实现 `connection.connector` v1 SPI，客户端声明挂载到 `connections.provider.status` 区域槽位。
- **服务端插件**（`src/service/index.ts`）：仅依赖 `@icode-teams/plugin-sdk/host` 与 `@icode-teams/plugin-sdk/foundation/connection-vault`，通过 `PluginDatabase` 在代码内完成幂等建表，并从插件隔离的 `config.secrets` 读取自身密钥。
- **客户端与 UI 插件**（`src/client/index.ts`、`src/client/ui/index.tsx`）：通过 `@icode-teams/plugin-sdk/ui` 挂载到宿主容器，严格使用 `--ui-color-*` CSS 变量与 `context.observation.tracedJson`，不使用裸 hex 色值、裸 `fetch` 或直接访问 `document.body`。
- **三段式部署配置**（`deploy.example.yaml`）：展示 `artifacts.feeds`（`sourceKind: third-party`、`prefix: acme-`）与 `plugins.secrets.acme-connector` 隔离注入。

## 目录结构

```text
.
├── package.json
├── manifest.json
├── deploy.example.yaml
└── src/
    ├── shared/contract.ts
    ├── service/index.ts
    └── client/
        ├── index.ts
        └── ui/index.tsx
```

## 在主仓外构建

本模板依赖 `@icode-teams/plugin-sdk` 1.x 的 `/host`、`/ui` 和 `/foundation` 出口。主仓的 `framework/sdk` 使用同名的 0.1.x 原生插件 SDK，提供不同的子路径。

在主仓根目录用 Node.js 24.14.1 和 npm 执行以下命令。先打出两个 npm 包，再复制模板到独立临时目录。第三方依赖从公开 npm 源下载，Teams 包直接安装本地文件。

```sh
npm ci --no-audit
work=$(mktemp -d)
npm run pack:sdk --workspace @icode-teams/plugin-sdk -- --out "$work"
npm run build:plugin-cli
npm pack --workspace @icode-teams/plugin-cli --ignore-scripts --pack-destination "$work"
cp -R examples/third-party-plugin-template "$work/connector"
cd "$work/connector"
npm install --no-save --no-audit --ignore-scripts --registry=https://registry.npmjs.org \
  "$work"/icode-teams-plugin-sdk-*.tgz "$work"/icode-teams-plugin-cli-*.tgz
npm run check
npm run build
```

检查通过后，`dist/acme-connector.json` 包含客户端和 UI，`dist/acme-connector-server.json` 包含服务端。SDK 和 CLI 的 Apache-2.0 全文及第三方声明随包提供。分发自己的插件前，还需核对插件实际包含的依赖和素材许可。

## 签名打包

在自己的插件仓库中设置 `ICODE_PLUGIN_SIGNING_KEY_FILE`，指向仓外的 Ed25519 私钥。使用已获授权的仓库和发布范围替换示例值。每次签名使用空的输出目录。

```sh
npm run pack -- --sign --repository acme-org/acme-connector \
  --commit "$(git rev-parse HEAD)" --scope teams-private-acme
```

签名包保存在 `dist/package/`。发布前将公钥和仓库、范围、前缀一并交给接收方核验。

## 开发环境侧载

侧载会以开发机进程的权限运行代码，仅在隔离的开发环境加载已审查的插件。先设置 `ICODE_DEPLOYMENT_ENVIRONMENT=dev`，把独立目录下 `dist/` 的绝对路径作为 `--sideload` 参数传给源码态 Core 和 Service 启动命令。已安装客户端和生产环境禁用此入口。服务端配置参考 [deploy.example.yaml](deploy.example.yaml)，密钥仅授权给对应服务端插件。
