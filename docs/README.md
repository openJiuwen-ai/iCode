# 项目文档

本仓保留面向开源用户与插件开发者的核心架构、契约、安装部署与工程门禁规范。实现事实以代码、测试和配置为准；发现冲突时在同一变更中修正文档。

## 使用指南 · Guides

| 主题 | 中文 | English |
| --- | --- | --- |
| 教程 | [首次启动](zh/tutorial/01-quick-start.md) | [First run](en/tutorial/01-quick-start.md) |
| 操作 | [运行测试](zh/how-to/run-tests.md) · [通用质量接入](zh/how-to/quality-onboarding.md) | [Run tests](en/how-to/run-tests.md) · [Quality onboarding](en/how-to/quality-onboarding.md) |
| 参考 | [安全工具](zh/reference/security-tools.md) · [代码审查](zh/reference/review.md) | [Security tools](en/reference/security-tools.md) · [Review](en/reference/review.md) |
| 解释 | [信任边界](zh/explanation/trust-boundaries.md) | [Trust boundaries](en/explanation/trust-boundaries.md) |

[中文首页](../README.zh.md) · [版本记录](../CHANGELOG.md) · [安全报告](../SECURITY.md) · [第三方声明](../NOTICE)

## 文档导航

### 入门与开发

| 主题 | 文档入口 |
| --- | --- |
| 项目概览、本地快速启动与代码结构 | [README](../README.md) |
| 环境准备、本地测试、编码规范与 PR 指南 | [贡献指南](../CONTRIBUTING.md) |
| 仓库工作区导览与 Agent 协作约束 | [AGENTS](../AGENTS.md) |
| PR 说明与验证记录 | [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md) |

### 架构与插件开发

| 主题 | 文档入口 |
| --- | --- |
| 组件职责、依赖方向、状态归属与运行发布边界 | [当前软件架构](./architecture/overview.md) |
| 业务插件标准结构、Manifest、Worker 隔离、UI API 与 Trace 合同 | [业务插件约束](../framework/docs/business-plugin.md) |
| `@icode-teams/plugin-sdk` 子路径导出、示例与本地测试工具 | [Plugin SDK 说明](../framework/sdk/README.md) |
| 独立三方插件仓库脚手架（`teams-plugin` 构建/签名/`--sideload`） | [三方插件模板](../examples/third-party-plugin-template/README.md) |
| 可选 npm 三方插件的发布、市场登记、安装与本地联调 | [npm 三方 Plugin 市场](../operations/applications/docs/npm-plugin-market.md) |
| 前端 `--ui-*` 样式 Token、双主题与插件 UI 规范 | [前端公共样式规范](../engineering/docs/前端公共样式规范.md) |

### 客户端与服务端部署

| 主题 | 文档入口 |
| --- | --- |
| macOS / Linux / Windows 客户端首次安装、重装、升级、卸载与 CLI | [客户端安装与升级](../framework/client/docs/client-installation.md) |
| 服务端 PostgreSQL 部署、单账号权限模型、连接方式与迁移 | [PostgreSQL 部署与连接](../operations/applications/deployment/docs/postgres.md) |
| 企业断网/内网离线两包交付、首次部署、源码定制与私有插件共存 | [企业断网/内网离线部署指南](../operations/applications/deployment/docs/offline-enterprise-deployment.md) |

### 测试门禁与工程看护

| 主题 | 文档入口 |
| --- | --- |
| 本地检查、测试范围、Trace 契约、容量门槛与验证记录 | [本地与 PR 门禁](../engineering/docs/testing-gates.md) |
| Fallback 默认禁止原则、静态看护与既有授权边界 | [Fallback 看护](../engineering/docs/fallback-policy.md) |

## 文档维护与自动检查

- **目录分类**：用户指南保持 `docs/zh/` 与 `docs/en/` 对称，分为教程、操作、参考和解释。跨模块正式文档放 `docs/architecture/`；模块文档放 [docs.py](../engineering/architecture/docs.py) 中 `MODULE_DOC_ROOTS` 已登记的目录；测试报告、测量与截图输出到仓库外或 CI artifact，不提交到 `docs/history/` 或 `docs/development/evidence/`。
- **自动门禁**：提交前在仓库根运行 `python3 engineering/architecture/docs.py`。检查器基于 git 文件清单验证 `README.md`、`AGENTS.md`、`docs/` 与已登记模块文档中的相对链接、锚点、本仓 npm 脚本名、精确源码路径及文档可达性（须同时从 `README.md` 与 `docs/README.md` 可达）。
- **检查器回归**：修改文档检查器规则时同步运行 `python3 engineering/tests/unit/architecture/test_docs.py`，详细门禁见[本地与 PR 门禁](../engineering/docs/testing-gates.md)。
