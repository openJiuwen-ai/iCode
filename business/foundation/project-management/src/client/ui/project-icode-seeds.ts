// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  workKey,
  type DemoWorkContext,
  type DemoWorkTarget,
} from "@icode-teams/plugin-sdk/ui/workspace";

export function sessionSeeds(projectId: string): DemoWorkContext[] {
  const teams = projectId === "teams";
  const make = (
    target: DemoWorkTarget,
    title: string,
    short: string,
    location: string,
    action: string,
    resultTitle: string,
    resultText: string,
    owner: string,
  ): DemoWorkContext => ({
    projectId,
    target,
    key: workKey(target),
    title,
    short,
    location,
    action,
    resultTitle,
    resultText,
    owner,
    status: "待核对",
    alternatives: [],
    inputs: [title, location, resultText],
    criteria: [
      "对照关联事项的目标、范围与可验证标准。",
      "保留来源和证据，待负责人核对后采用。",
    ],
  });
  return [
    make(
      { page: "management", item: teams ? "R20" : "R42" },
      teams ? "Windows 重启后的连接恢复" : "Agent 配置变更记录",
      teams ? "R20" : "R42",
      `任务讨论 / ${teams ? "R20" : "R42"}`,
      "讨论需求",
      "需求与交付标准草稿",
      teams
        ? "补充正常重启和异常退出后的复现条件及回归记录。"
        : "展示配置变更字段与来源，敏感值不进入记录。",
      "C",
    ),
    make(
      {
        page: "delivery",
        task: teams ? "T104" : "T201",
        node: teams ? "review" : "build",
      },
      teams ? "加入团队后获取项目配置" : "跨平台导入前校验与预览",
      teams ? "T104 · 设计评审" : "T201 · 开发实现",
      teams ? "T104 / 设计评审" : "T201 / 开发实现",
      teams ? "辅助评审" : "开发实现",
      "节点成果草稿",
      teams
        ? "检查取消操作、重复加入和目录配置覆盖边界。"
        : "先校验字段和路径，明确展示差异与不兼容项。",
      teams ? "C" : "B",
    ),
    make(
      { page: "release", version: "10.17", phase: "post" },
      teams ? "10.17 · 客户端升级体验" : "10.17 · Agent 列表与诊断",
      "10.17 · 版本整体",
      "10.17 / 发布后跟踪 / 版本整体",
      "分析使用情况",
      "使用情况分析",
      "结合历史观察窗口的升级覆盖、使用样本与 Owner 结论，保留仍需核对的事项。",
      "B",
    ),
  ];
}
