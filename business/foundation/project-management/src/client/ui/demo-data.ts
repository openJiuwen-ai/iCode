// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const projects = {
  teams: {
    name: "iCode Teams",
    initial: "T",
    owner: "A",
    phase: "内部试用",
    description: "面向企业内部 Agent 应用的客户端与发布平台。",
    repos: [
      {
        name: "openJiuwen/iCode",
        branch: "teams",
        path: "iCode/",
        note: "Client、Service、Control 在同一个代码仓中。",
      },
    ],
    repoNote: "Client · Service · Control",
    agents: true,
    agentsNote:
      "包含目录与依赖边界、测试约定、公共样式、Fallback 约束和交付要求。",
    skills: [
      {
        name: "architecture-self-check",
        description: "检查架构边界、通用门禁和必要验证。",
      },
      {
        name: "example-control-check",
        description: "通过 Control 查询、部署和验证 Teams 组件。",
      },
      {
        name: "example-delivery-check",
        description: "衔接本地验证、测试部署、PR 检查与发布。",
      },
    ],
    docs: [
      {
        name: "开发指导",
        path: "README.md",
        description: "本地环境、源码调试、出包与升级。",
      },
      {
        name: "架构与业务文档",
        path: "docs/README.md",
        description: "跨域架构、业务规范和开发文档索引。",
      },
      {
        name: "测试指南",
        path: "docs/zh/how-to/run-tests.md",
        description: "测试环境、执行入口与验证要求。",
      },
    ],
    sources: [
      {
        name: "需求与问题",
        description: "独立需求系统与 GitHub 问题记录，保留来源和原始讨论。",
        status: "关联示意 · 由任务管理归并处理",
      },
      {
        name: "团队讨论",
        description: "从本地 iCode 会话回传结论，或随手记录待讨论事项。",
        status: "Skill + CLI 回传示意",
      },
      {
        name: "版本反馈",
        description: "版本观察中的问题、异常样本及特性 Owner 的结论。",
        status: "可从发布跟踪生成跟进任务",
      },
    ],
    runtime:
      "门禁、构建与制品关联 GitHub 工程记录；发布回执、客户端升级和使用数据来自 Control。按任务和版本分别呈现。",
  },
  chrys: {
    name: "Example Manager",
    initial: "E",
    owner: "A",
    phase: "维护与体验改进",
    description: "示例管理端：TUI / CLI、Hub 与企业 Agent Market。",
    repos: [
      {
        name: "Example-Org/example-manager",
        branch: "main",
        path: "example-manager/",
        note: "Manager、Hub 与 Agent Market 在同一个代码仓中。",
      },
    ],
    repoNote: "TUI / CLI · Hub · Agent Market",
    agents: false,
    agentsNote: "",
    skills: [
      {
        name: "example-data-reporting-scenario-testing",
        description: "验证数据上报、归因与使用分析。",
      },
      {
        name: "example-docs-inspection",
        description: "巡检项目文档与设计规范。",
      },
      {
        name: "example-manager-integration-testing",
        description: "运行和诊断 Manager 集成测试。",
      },
      {
        name: "deploy-example-data-server",
        description: "部署与检查 示例数据服务。",
      },
      {
        name: "deploy-example-manager-stack",
        description: "部署 Manager Hub 与 Data Server 服务栈。",
      },
      {
        name: "prepare-example-release",
        description: "准备版本、候选制品和组件发布。",
      },
      {
        name: "review-example-client-architecture",
        description: "评审客户端依赖边界与状态职责。",
      },
      {
        name: "use-example-manager-cli",
        description: "使用 Example Manager CLI 执行管理操作。",
      },
    ],
    docs: [
      {
        name: "开发指导",
        path: "README.md",
        description: "uv 工作区、TUI / CLI 与 Hub 入口。",
      },
      {
        name: "系统架构",
        path: "docs/knowledge/architecture.md",
        description: "Manager、Hub、市场与存储边界。",
      },
      {
        name: "开发与测试",
        path: "docs/knowledge/development-and-testing.md",
        description: "测试 profile、集成 runner 与验证要求。",
      },
    ],
    sources: [
      {
        name: "用户问题",
        description: "汇集跨平台使用、Agent 导入导出和客户端配置问题。",
        status: "GitHub / 用户反馈关联示意",
      },
      {
        name: "配置讨论",
        description: "在 iCode 中澄清配置语义、兼容范围与验收标准。",
        status: "Skill + CLI 回传示意",
      },
      {
        name: "使用反馈",
        description: "结合导入结果、市场访问与诊断数据确认发布效果。",
        status: "可关联到特性跟进任务",
      },
    ],
    runtime:
      "版本制品与验证记录关联发布流程；升级与特性使用数据通过 Data Server 汇集。当前展示均为 demo 数据。",
  },
} as const;
