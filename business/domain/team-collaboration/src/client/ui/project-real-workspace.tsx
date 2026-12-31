// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertCurrentProjectInput } from '@icode-teams/plugin-sdk/foundation/workspace';
import { useCallback, useMemo, useState } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { realProjectView, type RealProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import { Action, Detail, mountReact, Region, s } from "@icode-teams/plugin-sdk/ui/workspace";
import { ReadView, record, useRead, versioned } from "@icode-teams/plugin-sdk/ui/workspace";
import { RealRelease } from "./project-real-release.js";
import { releaseCall } from "./project-real-client.js";

function RealWorkspace({ context }: { context: UiMountContext }) {
  const project = realProjectView(context.regionInput);
  assertCurrentProjectInput(context, project);
  if (context.tab === "management") return <RealManagement context={context} project={project} />;
  if (context.tab === "delivery") return <p role="status" style={s.note}>任务页面正在更新。</p>;
  if (context.tab === "release") return <RealRelease context={context} project={project} />;
  throw new Error("真实项目页签不存在");
}
function RealManagement({ context, project }: { context: UiMountContext; project: RealProjectView }) {
  const [view, setView] = useState<"inputs" | "discussions" | "missions">(context.objectId?.startsWith("mission:") || context.objectId === "missions" ? "missions" : context.objectId === "versions" ? "missions" : context.objectId === "inputs" ? "inputs" : "discussions");
  const [discussionMission, setDiscussionMission] = useState(false);
  const input = useMemo(() => ({ ...project, managementView: view }), [project, view]);
  const onIntent = useCallback((intent: unknown) => {
    const value = record(intent);
    if (value.type === "mission-discussion") {
      if (typeof value.discussionId !== "string" || !Number.isSafeInteger(value.revision)) throw new Error("持续讨论引用无效");
      setDiscussionMission(true); return;
    }
    if (value.type === "navigate" || value.type === "work-selection") { context.emitIntent?.(intent); return; }
    throw new Error("未知来源区域意图");
  }, [context]);
  return <div style={s.stack}>
    <nav aria-label="任务管理视图" style={{ ...s.row, padding: "var(--ui-space-3) var(--ui-block-padding-x) 0" }}>{([["inputs", "信息收集"], ["discussions", "任务讨论"], ["missions", "任务列表"]] as const).map(([id, title]) => <Action key={id} primary={view === id} onClick={() => { setView(id); context.emitIntent?.({ type: "navigate", tab: "management", objectId: id }); }}>{title}</Action>)}</nav>
    {view === "missions" ? <p role="status" style={s.note}>任务页面正在更新。</p> : <Region context={context} target="task.intake" input={input} onIntent={onIntent} optional />}
    {discussionMission && <Detail viewport modal={false} title="确定推进" onClose={() => setDiscussionMission(false)}><p role="status">从讨论创建任务暂不可用。</p></Detail>}

  </div>;
}
export function mountRealWorkspace(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <RealWorkspace context={context} />); }
function RealSummary({ context }: { context: UiMountContext }) {
  const project = realProjectView(context.regionInput);
  const versions = useRead(context, `summary-versions:${project.projectId}`, async signal => {
    const value = versioned(await releaseCall(context, { action: "release.list", projectId: project.projectId, offset: 0, limit: 3 }, signal));
    if (!Array.isArray(value.versions) || !Number.isSafeInteger(value.total)) throw new Error("项目版本进展响应无效");
    return value.versions.map(item => { const version = record(item); if (typeof version.versionId !== "string" || typeof version.label !== "string" || typeof version.readiness !== "string" || !Number.isSafeInteger(version.releaseCount)) throw new Error("版本进展字段无效"); return version; });
  });
  return <div style={s.stack}><ReadView state={versions.state} retry={versions.reload}>{items => <><h3 style={s.h2}>版本进展</h3>{!items.length && <small style={s.note}>暂无版本计划。</small>}{items.map(version => <a key={String(version.versionId)} href={`#projects?project=${encodeURIComponent(project.projectId)}&tab=release&selection=${encodeURIComponent(String(version.versionId))}`} style={{ color: "var(--ui-color-workspace-accent)" }}>{String(version.label)} · {version.readiness === "ready" ? "准备就绪" : "准备中"} · {String(version.releaseCount)} 次发布记录</a>)}</>}</ReadView></div>;
}
export function mountRealSummary(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <RealSummary context={context} />); }
