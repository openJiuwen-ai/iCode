// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import {
  workKey,
  type DemoWorkspaceInput,
  type DemoWorkContext,
} from "@icode-teams/plugin-sdk/ui/workspace";
import {
  releaseFeatures,
  selectReleaseTarget,
  getReleaseVersions,
} from "./project-release-model.js";
import { ReleaseVersionNav } from "./project-release-nav.js";
import { ReleaseFeatureDetails } from "./project-release-detail.js";
import { ReleaseFeatureTable } from "./project-release-table.js";
import { useState, useEffect, useRef } from "react";
import {
  Action,
  colors,
  Detail,
  s,
  Tag,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoState, UpdateDemo } from "./project-demo-state.js";

export function ReleaseDemo({
  state,
  projectId,
  onChange,
  onTask,
  workspace,
  context,
}: {
  workspace: DemoWorkspaceInput;
  context: UiMountContext;
  state: DemoState;
  projectId: string;
  onChange: UpdateDemo;
  onTask(id: string): void;
}) {
  const versions = getReleaseVersions(projectId);
  const appliedSelection = useRef<number | undefined>(undefined);
  const phase = state.releasePhase;
  const setPhase = (releasePhase: "prep" | "post") =>
    onChange({ releasePhase });
  const noteKey = `release:${state.selectedVersion}:${state.featureId ?? "version"}`;
  const note = state.notes[noteKey] ?? "";
  const setNote = (value: string) =>
    onChange((previous) => ({
      ...previous,
      notes: { ...previous.notes, [noteKey]: value },
    }));
  const [auxiliary, setAuxiliary] = useState<"checks" | "records" | null>(null);
  const [message, setMessage] = useState("");
  const current = state.selectedVersion,
    history = !["10.23", "10.30"].includes(current);
  const template = versions.find((version) => version.name === current)!;
  const published = state.published[current];
  const rows = releaseFeatures(state, current, versions);
  const feature = rows.find((feature) => feature.id === state.featureId);
  useEffect(() => {
    const selection = workspace.selection;
    if (
      selection?.target.page !== "release" ||
      appliedSelection.current === selection.id
    )
      return;
    appliedSelection.current = selection.id;
    const target = selection.target;
    onChange((previous) => selectReleaseTarget(previous, target, versions));
    context.emitIntent?.({ type: "demo.navigation-applied", id: selection.id });
  }, [
    workspace.selection,
    context,
    onChange,
    versions,
    state.tasks,
    state.published,
  ]);
  const work: DemoWorkContext = {
    projectId,
    target: {
      page: "release",
      version: current,
      phase: history ? "post" : phase,
      ...(feature ? { feature: feature.id } : {}),
    },
    key: "",
    title: feature?.name ?? `${current} · ${template.title}`,
    short: `${current} · ${feature ? feature.task : "版本整体"}`,
    location: `${current} / ${history || phase === "post" ? "发布后跟踪" : "发布准备"} / ${feature?.name ?? "版本整体"}`,
    status: history ? "观察结束" : published ? "已发布（模拟）" : "准备中",
    action: history || phase === "post" ? "分析使用情况" : feature ? "分析变更影响" : "整理发布说明",
    alternatives: [history || phase === "post" ? "整理发布跟踪结论" : feature ? "整理发布说明" : "分析变更影响"],
    inputs: feature
      ? [feature.change, feature.impact, feature.criterion]
      : [
          template.summary,
          ...rows.map((item) => `${item.task} · ${item.name}`),
        ],
    criteria: feature
      ? [feature.criterion]
      : [
          "逐项核对交付约定与验收结论。",
          "结合升级覆盖、使用样本及 Owner 结论分析效果。",
        ],
    resultTitle:
      history || phase === "post" ? "使用情况分析草稿" : "发布说明草稿",
    resultText: feature
      ? `核对${feature.name}的影响范围、使用样本与 Owner 确认依据。`
      : `整理${current}版本的变更范围、影响和待核对事项。`,
    owner: state.role,
  };
  work.key = workKey(work.target);
  const workJson = JSON.stringify(work);
  useEffect(
    () =>
      context.emitIntent?.({
        type: "demo.work-context",
        context: JSON.parse(workJson),
      }),
    [context, workJson],
  );
  const canPublish =
    state.role === "A" &&
    rows.length > 0 &&
    rows.every((feature) => feature.ready);
  const selectVersion = (version: string) => {
    onChange({ selectedVersion: version, featureId: null, featureOpen: false });
    setPhase(
      !["10.23", "10.30"].includes(version) || state.published[version]
        ? "post"
        : "prep",
    );
    setNote("");
    setMessage("");
  };
  const confirm = () => {
    if (!feature || !note.trim() || state.role !== feature.owner) return;
    onChange((previous) => ({
      ...previous,
      confirmations: {
        ...previous.confirmations,
        [`${current}:${feature.id}`]: note.trim(),
      },
    }));
    setMessage("确认结论已保存在本次本地演示，未写入共享服务。");
    setNote("");
  };
  const followup = () => {
    if (!feature || !note.trim()) return;
    const id = `F${feature.task}`,
      draft = {
        id,
        title: `跟进：${feature.name}`,
        type: "问题",
        owner: feature.owner,
        version: "10.30",
        due: "2026-10-28",
        status: "待开始",
        goal: note.trim(),
        scope: feature.scope,
        criteria: [
          "复现发布后问题，保留来源与样本。",
          "提交修复与回归证据，由 Owner 确认效果。",
        ],
        sourceIds: [],
        origin: `${current} · ${feature.name} · 发布观察`,
      };
    onChange((previous) => ({
      ...previous,
      tasks: previous.tasks.some((task) => task.id === id)
        ? previous.tasks
        : [...previous.tasks, draft],
    }));
    setMessage(`演示跟进任务 ${id} 已进入 10.30 版本安排。`);
  };
  return (
    <div style={{ display: "flex", minHeight: 750 }}>
      <ReleaseVersionNav
        versions={versions}
        state={state}
        current={current}
        selectVersion={selectVersion}
      />
      <main
        style={{
          ...s.pad,
          ...s.stack,
          flex: 1,
          minWidth: 0,
          gap: "var(--ui-block-padding-y)",
        }}
      >
        <section style={s.stack}>
          <header style={s.between}>
            <div style={s.row}>
              <h1 style={{ ...s.h1, fontSize: 20 }}>
                {current} {template.title}
              </h1>
              <Tag tone={history || published ? "已发布" : "待发布"}>
                {history ? "观察结束" : published ? "已发布（模拟）" : "准备中"}
              </Tag>
            </div>
            <Action onClick={() => setAuxiliary("records")}>发布记录</Action>
          </header>
          <p style={s.note}>
            计划发布 {template.date} · 负责人 A · {rows.length} 项变更
          </p>
          <div style={s.row}>
            <span>{rows.length} 项特性</span>
            <span>
              {rows.filter((feature) => feature.ready).length} / {rows.length}{" "}
              项已就绪
            </span>
            <Action onClick={() => setAuxiliary("checks")}>查看发布检查</Action>
            <span>
              {
                rows.filter(
                  (feature) =>
                    state.confirmations[`${current}:${feature.id}`] ||
                    feature.status === "confirmed",
                ).length
              }{" "}
              项效果已确认
            </span>
          </div>
          {!history && (
            <div
              style={{
                ...s.row,
                borderBottom: `1px solid ${colors.line}`,
                paddingBottom: "var(--ui-space-inner)",
              }}
            >
              <Action
                primary={phase === "prep"}
                onClick={() => setPhase("prep")}
              >
                发布准备
              </Action>
              <Action
                primary={phase === "post"}
                disabled={!published}
                onClick={() => setPhase("post")}
              >
                发布后跟踪
              </Action>
              {!published && <small style={s.note}>尚未发布</small>}
            </div>
          )}
          {(phase === "post" || history) && (
            <div
              style={{
                ...s.row,
                padding: "var(--ui-space-3)",
                background: colors.soft,
              }}
            >
              <span>
                版本发布：
                {history
                  ? "已发布 · 历史示例"
                  : published
                    ? "已发布（模拟）"
                    : "尚未发布"}
              </span>
              <span>
                用户升级：
                {history
                  ? `${template.upgraded}/${template.target}`
                  : published
                    ? "32/40 · 模拟"
                    : "0/40"}
              </span>
              <span>
                特性使用：{history || published ? "逐项查看样本" : "尚无数据"}
              </span>
              <span>效果确认：由特性 Owner 判断</span>
            </div>
          )}
          <div style={{ overflowX: "auto" }}>
            <ReleaseFeatureTable
              rows={rows}
              state={state}
              current={current}
              phase={phase}
              history={history}
              onChange={onChange}
              setNote={setNote}
              setMessage={setMessage}
            />
          </div>
          {!published && !history && (
            <div style={s.row}>
              <Action
                primary
                disabled={!canPublish}
                onClick={() => {
                  onChange((previous) => ({
                    ...previous,
                    published: {
                      ...previous.published,
                      [current]: rows.map((feature) => feature.task),
                    },
                  }));
                  setPhase("post");
                  setMessage(
                    "已切换到模拟发布后状态，未触发真实发布或客户端升级。",
                  );
                }}
              >
                模拟发布此版本
              </Action>
              <span style={s.note}>
                {state.role !== "A"
                  ? "发布范围由项目 Owner 确认。"
                  : canPublish
                    ? "演示版本范围已齐备。"
                    : "范围内任务完成验收后可模拟发布。"}
              </span>
            </div>
          )}
        </section>
        {message && <p role="status">{message}</p>}
        <div style={s.between}>
          <small style={s.note}>
            每项变更都有明确的影响范围和发布后的确认人。
          </small>
        </div>
        {feature && state.featureOpen && (
          <ReleaseFeatureDetails
            draft={workspace.draft}
            feature={feature}
            current={current}
            state={state}
            onChange={onChange}
            onTask={onTask}
            note={note}
            setNote={setNote}
            confirm={confirm}
            followup={followup}
            message={message}
            published={published}
            history={history}
          />
        )}
        {auxiliary && (
          <Detail
            modal={false}
            title={auxiliary === "checks" ? "发布检查" : "发布记录"}
            onClose={() => setAuxiliary(null)}
          >
            <p>
              {current} · {template.title}
            </p>
            <p>{template.summary}</p>
            <p>
              {history
                ? "历史版本示例发布记录与观察窗口。"
                : published
                  ? "本地演示已切换到发布后状态；没有触发真实发布或升级。"
                  : "尚未发布。范围内任务与验收结论仍待确认。"}
            </p>
            <ul>
              {rows.map((feature) => (
                <li key={feature.id}>
                  {feature.name} · {feature.ready ? "已验收" : "待验收"} · Owner{" "}
                  {feature.owner}
                </li>
              ))}
            </ul>
          </Detail>
        )}
      </main>
    </div>
  );
}
