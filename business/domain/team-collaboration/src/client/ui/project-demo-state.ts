// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { releaseVersions } from "./project-release-data.js";
import { chrysReleaseVersions } from "./project-chrys-release-data.js";
import { isTaskDraftIntent } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  isRecord,
  isStringArray,
} from "@icode-teams/plugin-sdk/ui/workspace";
import { createDemoSessions } from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoTaskDraft } from "@icode-teams/plugin-sdk/ui/workspace";
import { initialTasks, chrysTasks } from "./project-demo-data.js";
export interface DemoState {
  lastCloseDetails?: number;
  schema: "collaboration-demo-v2";
  releasePhase: "prep" | "post";
  featureOpen: boolean;
  notes: Record<string, string>;
  managementWork: string | null;
  role: string;
  tasks: DemoTaskDraft[];
  taskId: string;
  nodeId: string;
  collapsed: boolean;
  selectedVersion: string;
  featureId: string | null;
  published: Record<string, string[]>;
  confirmations: Record<string, string>;
  nodeChanges: Record<string, string>;
  feedback: Record<string, string>;
  history: string[];
  taskDrawer: string | null;
}
export const initialDemoState = (id: string): DemoState => ({
  schema: "collaboration-demo-v2",
  releasePhase: "prep",
  featureOpen: false,
  notes: {},
  managementWork: null,
  role: "C",
  tasks: structuredClone(id === "chrys" ? chrysTasks : initialTasks).map(
    (task) =>
      task.id === "T104"
        ? { ...task, status: "进行中" }
        : task.id === "T105"
          ? { ...task, status: "已验收" }
          : task.id === "T108"
            ? {
                ...task,
                title: "调研外部需求系统接入范围",
                owner: "C",
                version: "10.30",
                due: "2026-10-28",
                status: "待开始",
              }
            : task,
  ),
  taskId: id === "chrys" ? "T201" : "T104",
  nodeId: id === "chrys" ? "build" : "review",
  collapsed: false,
  selectedVersion: "10.23",
  featureId: null,
  published: {},
  confirmations: {},
  nodeChanges: {},
  feedback: {},
  history: [],
  taskDrawer: null,
});
export const demoSessions = createDemoSessions(initialDemoState, {
  namespace: "icode.ui-demo.collaboration.v2",
  decode(value, projectId) {
    if (
      !isRecord(value) ||
      value.schema !== "collaboration-demo-v2" ||
      !["A", "B", "C"].includes(String(value.role)) ||
      !["prep", "post"].includes(String(value.releasePhase)) ||
      typeof value.featureOpen !== "boolean" ||
      typeof value.collapsed !== "boolean" ||
      !Array.isArray(value.tasks) ||
      !value.tasks.every((draft) =>
        isTaskDraftIntent({ type: "demo.task-draft", draft }),
      ) ||
      !isStringArray(value.history)
    )
      throw new Error("本地协作演示数据无效");
    for (const key of ["taskId", "nodeId", "selectedVersion"])
      if (typeof value[key] !== "string") throw new Error("本地协作选择无效");
    for (const key of ["taskDrawer", "featureId", "managementWork"])
      if (value[key] !== null && typeof value[key] !== "string")
        throw new Error("本地协作事项无效");
    for (const key of ["confirmations", "nodeChanges", "feedback", "notes"])
      if (
        !isRecord(value[key]) ||
        !Object.values(value[key]).every((item) => typeof item === "string")
      )
        throw new Error("本地协作记录无效");
    if (
      !isRecord(value.published) ||
      !Object.values(value.published).every(isStringArray)
    )
      throw new Error("本地演示发布范围无效");
    const state = value as unknown as DemoState;
    if (
      !state.tasks.some((task) => task.id === state.taskId) ||
      !(projectId === "chrys" ? chrysReleaseVersions : releaseVersions).some(
        (version) => version.name === state.selectedVersion,
      )
    )
      throw new Error("本地演示事项不存在");
    return state;
  },
});
export type UpdateDemo = (
  value: Partial<DemoState> | ((previous: DemoState) => DemoState),
) => void;
export const nodeNames: Record<string, string> = {
  clarify: "需求澄清",
  design: "方案设计",
  review: "设计评审",
  build: "开发实现",
  prep: "测试准备",
  test: "测试验证",
  accept: "交付验收",
  research: "来源调研",
  proposal: "接入建议",
};
export function taskNodes(task: DemoTaskDraft): string[] {
  return task.id === "T104" || task.id === "T201"
    ? ["clarify", "design", "review", "build", "test", "accept", "prep"]
    : task.type === "调研"
      ? ["clarify", "research", "proposal", "accept"]
      : ["clarify", "build", "test", "accept"];
}
export function nodeStage(task: DemoTaskDraft, id: string, state: DemoState) {
  const done =
    task.status === "已验收" || (task.status === "待验收" && id !== "accept");
  const base: Record<string, [string, string, string, string]> = {
    clarify: ["已确认", "A、B", "目标、范围与验收标准已确认", "澄清结论 v1"],
    design: [
      "已提交",
      "B",
      "配置应用方案 v1 · 目录选择、预览与应用",
      "设计方案 v1",
    ],
    review: [
      "待 C 评审",
      "A、C",
      "A 已确认产品范围，等待 C 检查技术方案",
      "评审意见",
    ],
    build: ["未开始", task.owner, "尚未回传实现结果", "—"],
    prep: [
      "已形成场景",
      "C",
      "已有验证场景，可与设计、实现并行完善",
      "验证场景清单",
    ],
    test: ["未执行", "B、C", "等待可验证的实现结果和验证场景", "—"],
    accept: [
      task.status === "待验收" ? "待 A 确认" : "未提交",
      "A",
      "对照交付标准确认成果与验证记录",
      task.status === "待验收" ? "交付说明与验证记录" : "—",
    ],
    research: ["未开始", task.owner, "按确认的范围收集来源样本", "—"],
    proposal: ["未开始", task.owner, "形成首期接入范围与取舍依据", "—"],
  };
  const data = base[id];
  const changed = state.nodeChanges[`${task.id}:${id}`];
  return {
    status: changed ?? (done ? "已完成" : data[0]),
    owner: data[1],
    brief: data[2],
    output:
      done || changed === "已完成" || changed === "已通过"
        ? data[3] === "—"
          ? `${nodeNames[id]}记录`
          : data[3]
        : data[3],
  };
}
