---
name: architecture-self-check
description: 用于 iCode Teams 社区分支的通用检查、提交前自检和 PR 审阅。只检查和报告，不修改候选或授权合入。
---

# 架构自检

先读 [AGENTS.md](../../../AGENTS.md) 和[审查范围](../../../docs/zh/reference/review.md)。本 Skill 不授予修改代码、批准例外、提交、推送、发布评论或部署的权限。

## 确定范围

记录目标提交和候选提交，用 `git merge-base` 确认共同基准，查看整个 PR 的差异。工作区自检还要检查 `git status --short`、`git diff`、`git diff --cached` 及相关未跟踪文件。缺少基准或无法读取文件时，明确说明影响范围。

## 核对实现与证据

1. 从真实入口追踪正常、拒绝、取消和失败路径。按[架构](../../../docs/architecture/overview.md)核对依赖方向、公开契约、身份、权限、持久化、并发与资源释放。
2. 核对异常是否显式失败，检查新增或扩大的[降级路径](../../../engineering/docs/fallback-policy.md)。确认观测数据来自实际业务操作，检查敏感字段脱敏及观测失败的影响。
3. 按[测试门禁](../../../engineering/docs/testing-gates.md)检查受影响的用例和断言，核对证据对应的候选、环境及执行结果。在获准的本地环境补齐适用验证。只读审阅仅复核现有材料，不安装或执行候选代码。
4. 对照[贡献指南](../../../CONTRIBUTING.md)和[PR 模板](../../../.github/PULL_REQUEST_TEMPLATE.md)检查说明、Issue 关联、依赖许可及验证缺口。核对测试、规则和例外变化是否削弱原有保护。

## 报告

按影响排序列出已确认问题，注明文件位置、触发条件、后果和证据。分开报告实际运行、复用、跳过、失败和未验证的范围。说明需要维护者审视的保护变化。候选变化后重新判断结论是否仍适用。
