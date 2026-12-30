# 本地与 PR 门禁

以 PR 的目标提交与候选提交为基准，检查完整差异及受影响的调用方。工作区自检还要覆盖暂存、未暂存和相关新增文件。按变更选择下列检查，在 PR 中说明选择依据和未覆盖的平台。

## 运行检查

在仓库根目录按[安装说明](../../README.md#installation)准备依赖。建议使用 Node.js 24.14.1 和 Python 3.14。涉及浏览器时运行 `npx playwright install chromium`。

| 变更 | 本地检查 |
| --- | --- |
| 文档、命令、链接或目录调整 | `python3 engineering/architecture/docs.py` |
| 源码、脚本或测试 | `npm run typecheck`、`npm run lint:ui`、`python3 engineering/architecture/source_comments.py`，并运行相关用例 |
| 用例分类、业务流程或观测 | `npm run check:test-contracts`，核对实际断言与 Trace |
| 错误处理、重试或兼容行为 | `npm run test:fallback`，核对[例外范围](fallback-policy.md) |
| 依赖、身份、权限或安全边界 | 按[安全检查指南](../../docs/zh/reference/security-tools.md)核查相关风险 |

按[独立测试实例指引](../../docs/zh/how-to/run-tests.md)准备数据库，运行其中的预检。单文件回归示例为 `npm run test:focus -- engineering/tests/unit/security/security-dfx.test.ts`。跨模块、共享契约或影响范围不明确时，依次运行 `npm test` 和 `npm run test:system`。前者覆盖默认单元与集成套件，后者覆盖平台系统测试。安装、升级和真实部署需单列验证范围与环境。

使用[项目运行器](../testing/run-tests.mjs)，核对[套件清单](../testing/test-suites.json)及[平台约束](../testing/test-targets.json)。新增测试按职责归入对应套件。平台不匹配、环境不可用和跳过的用例都应记录为未覆盖。

## 框架 Trace 看护合同

新增入口时核对[公共边界登记](../architecture/public-boundaries.json)。使用[测试注册接口](../testing/flow-test.ts)显式分类，不直接从 `node:test` 注册用例。业务流程使用 `flowTest`，业务断言放在 `operation.checkpoint(...)` 回调内。其他用例使用 `caseTest` 并写明类别和原因。Trace 由生产实现生成，通过[断言工具](../testing/trace.ts)核对成功、拒绝、取消和失败清理。

## 容量与性能验收标准

Control 单实例混合负载基准为 1000 台模拟设备在 30 秒内发送心跳，在途上限 64，并发发布 10 路，历史记录 10 万条。发布前 5 秒窗口要求 P95 ≤ 75 ms、P99 ≤ 150 ms，混合全窗口要求 P95 ≤ 500 ms、P99 ≤ 1000 ms。心跳零失败，相对关闭观测时吞吐下降不超过 10%，恢复时间不超过 10 秒，观测故障不得改变业务结果。报告环境、样本和对照组，区分基准结果与生产容量。

## 验收结果的存放与引用

在 [PR 模板](../../.github/PULL_REQUEST_TEMPLATE.md)中记录基准、候选、平台、实际命令、结果与缺口。复用结果前核对提交、输入和环境。检查器、共享用例或例外变动须说明保护范围如何改变。原始日志、报告和截图保存在仓库外或被忽略的输出目录，公开说明只保留脱敏摘要。安全问题按[报告流程](../../SECURITY.md)处理。
