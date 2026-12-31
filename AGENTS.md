# iCode Teams 社区开发指引

本指引适用于 GitCode 的 `teams` 分支。请先读[贡献指南](CONTRIBUTING.md)，按[文档索引](docs/README.md)定位相关模块。安全问题按[安全报告流程](SECURITY.md)私下报告。

## 修改代码

- 对照[当前架构](docs/architecture/overview.md)和[插件契约](framework/docs/business-plugin.md)确定责任边界。平台与宿主在 `framework/`，业务插件在 `business/`，管理面在 `console/`，插件 SDK 与工具在 `packages/`。发布工具、部署与观测分别在 `engineering/`、`operations/`、`observability/`。
- 插件只使用公开契约，通过宿主访问存储。按声明的能力选择实现，不按适配器 ID 分流。使用共享 UI 组件和样式变量，请求经过观测接口。变更公开接口时检查已有调用方和数据兼容性。
- 失败须显式报告。未经确认不得扩大降级、备用数据源或旧协议兼容范围。按[例外规则](engineering/docs/fallback-policy.md)处理已有例外。涉及持久化写入时，检查原子提交、并发和中断恢复。
- 保留第三方许可和原作者声明。华为技术有限公司持有版权且 2026 年首次对外发布的源码沿用单行版权头 `Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.`。其他权利人按实际权属署名。自研源码、测试和脚本只保留必要的版权、许可及生效的工具指令。通过生成器更新生成文件。

## 验证与提交

按 [README](README.md#installation) 安装依赖，优先使用 Node.js 24.14.1。在仓库根目录按[测试门禁](engineering/docs/testing-gates.md)执行相关检查。数据库测试只使用[独立实例](docs/zh/how-to/run-tests.md)。新增测试与所属模块共置，使用项目测试入口。

提交前自检和 PR 审阅使用[架构自检 Skill](.agents/skills/architecture-self-check/SKILL.md)。对照[审查范围](docs/zh/reference/review.md)核对完整变更、验证结果和缺口。提交或向外部平台发送内容需有明确授权。PR 按[模板](.github/PULL_REQUEST_TEMPLATE.md)关联公开 Issue，目标分支为 `teams`。

## 文档与过程输出

行为或契约变更时同步更新相关说明，新增文档按[文档维护规则](docs/README.md#文档维护与自动检查)编入索引。日志、截图、测量结果和检查报告放在仓库外或被忽略的输出目录。不要提交凭据、个人数据或本地环境配置。
