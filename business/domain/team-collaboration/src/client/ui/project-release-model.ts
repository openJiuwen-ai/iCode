// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DemoWorkTarget } from "@icode-teams/plugin-sdk/ui/workspace";
import { releaseVersions } from "./project-release-data.js";
import { chrysReleaseVersions } from "./project-chrys-release-data.js";
import type { DemoState } from "./project-demo-state.js";
export interface DemoReleaseFeature {
  id: string;
  name: string;
  owner: string;
  kind: string;
  ready: boolean;
  observed: number;
  completed: number;
  failed: number;
  pending: number;
  devices: number;
  status: string;
  conclusion: string;
  task: string;
  scope: string;
  component: string;
  change: string;
  impact: string;
  criterion: string;
  signal?: string;
}
export interface DemoReleaseVersion {
  id: string;
  name: string;
  title: string;
  status: string;
  date: string;
  summary: string;
  target: number;
  upgraded: number;
  features: DemoReleaseFeature[];
}
export const getReleaseVersions = (projectId: string): DemoReleaseVersion[] =>
  projectId === "chrys" ? chrysReleaseVersions : releaseVersions;
export function releaseFeatures(
  state: DemoState,
  current: string,
  versions: DemoReleaseVersion[] = releaseVersions,
) {
  const template = versions.find((version) => version.name === current)!;
  const history = !["10.23", "10.30"].includes(current),
    published = state.published[current];
  const rows = history
    ? template.features
    : state.tasks
        .filter((task) =>
          published ? published.includes(task.id) : task.version === current,
        )
        .map((task) => {
          const original = versions
            .flatMap((version) => version.features)
            .find((feature) => feature.task === task.id);
          const result = {
            id: task.id,
            name: task.title,
            owner: task.owner,
            kind:
              task.type === "问题"
                ? "修复"
                : task.type === "调研"
                  ? "调研"
                  : "改进",
            scope: "项目成员",
            component: "iCode Teams",
            change: task.goal,
            impact: "影响关联任务约定的目标场景。",
            criterion: task.criteria.join("；"),
            ...original,
            task: task.id,
            ready: task.status === "已验收",
            observed: 0,
            completed: 0,
            failed: 0,
            pending: 0,
            devices: 0,
            status: "observe",
            conclusion: "",
            signal: "尚未发布，暂无使用数据。",
          };
          Object.assign(result, {
            id: task.id,
            name: task.title,
            owner: task.owner,
          });
          if (task.id === "T105")
            Object.assign(result, {
              scope: "团队成员",
              impact: "项目入口与项目切换路径发生变化。",
              change: "统一展示团队内项目，成员可切换项目继续工作。",
            });
          if (task.id === "T107")
            Object.assign(result, {
              scope: "关联本地目录的成员",
              impact: "影响项目与本地目录的关联确认及错误提示。",
              change: "关联代码仓与工作目录，显示所属项目与目录路径。",
            });
          if (published) {
            result.signal = "模拟发布后的示例观测，尚未接入 Control。";
            if (task.id === "T104")
              Object.assign(result, {
                observed: 42,
                completed: 39,
                failed: 2,
                pending: 1,
                devices: 18,
                status: "issue",
                signal: "2 次失败来自已有同名配置的工作目录。",
              });
            if (task.id === "T106")
              Object.assign(result, {
                observed: 58,
                completed: 58,
                devices: 21,
                status: "review",
                signal: "58 次资料查看完成，待 Owner 核对展示内容与来源。",
              });
            if (task.id === "T107")
              Object.assign(result, {
                observed: 26,
                completed: 26,
                devices: 15,
                status: "confirmed",
                conclusion: "已抽查 3 条业务样本，路径与项目对应正确。",
              });
          }
          return result;
        });
  return rows;
}
export type ReleaseFeature = ReturnType<typeof releaseFeatures>[number];

export function selectReleaseTarget(
  state: DemoState,
  target: DemoWorkTarget,
  versions: DemoReleaseVersion[],
): DemoState {
  if (
    target.page !== "release" ||
    !versions.some((version) => version.name === target.version)
  )
    throw new Error("会话关联版本不存在");
  if (
    target.feature &&
    !releaseFeatures(state, target.version!, versions).some(
      (feature) => feature.id === target.feature,
    )
  )
    throw new Error("会话关联特性不存在");
  const featureId = target.feature ?? null,
    featureOpen = !!target.feature;
  if (
    state.selectedVersion === target.version &&
    state.releasePhase === target.phase &&
    state.featureId === featureId &&
    state.featureOpen === featureOpen
  )
    return state;
  return {
    ...state,
    selectedVersion: target.version!,
    releasePhase: target.phase!,
    featureId,
    featureOpen,
  };
}
