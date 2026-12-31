// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { projectStateFixture } from './project-state.fixture.js';
import type { UiMountContext } from "../../../../framework/client/ui/src/contracts/ui.js";
import { uiCss } from "../../../../framework/client/ui/src/styles.js";
import { browserObservation } from "../../../../observability/telemetry/src/adapters/browser/telemetry.js";
import { mountReact } from "@icode-teams/plugin-sdk/ui/workspace";
import { PendingWrites } from "@icode-teams/plugin-sdk/ui/workspace";
import type { RealProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import { RealProjectNavigation, RealProjects } from "../../../foundation/project-management/src/client/ui/project-real.js";
import { RealRelease } from "../../../domain/team-collaboration/src/client/ui/project-real-release.js";
import { mountRealWorkControls } from "../../../domain/team-collaboration/src/client/ui/project-real-work.js";
import { RealDeliveryGraph } from "../../../domain/team-collaboration/src/client/ui/project-real-graph.js";
import type { DeliveryTask } from "../../../domain/team-collaboration/contracts/contract.js";

export const layoutIdentity = { contractVersion: 1 as const, subject: "layout-owner", serviceBindingId: `sha256:${"a".repeat(64)}` };
export const layoutPath = `/workspace/${"long-unbroken-directory-name".repeat(8)}/project files/代码仓`;
export const layoutLabel = `界面评审样例 · ${"LongReleaseName".repeat(7)} · 2026.11 计划草案`;
const project = {
  projectId: "layout-project", teamId: "layout-team", name: `多阶段协作平台 · ${"LongProjectName".repeat(5)}`,
  description: "界面回归的虚构项目，验证完整内容与操作入口，不启动业务执行。", revision: 1,
  repositories: [{ repositoryId: "primary", identity: `example.invalid/${"repository".repeat(10)}`, remoteUrl: "https://example.invalid/repository.git" }],
  resources: Array.from({ length: 18 }, (_, index) => ({ resourceId: `resource-${index}`, kind: "agents", title: `项目资料 ${index + 1}`, repositoryId: "primary", path: `docs/${"long-document-name".repeat(6)}/${index}.md` })),
};

export function projectLayoutReply(input: Record<string, unknown>, options: { readOnly: boolean; empty: boolean }) {
  const view = { contractVersion: 1, subject: layoutIdentity.subject, project, permissions: { read: true, write: !options.readOnly } };
  const version = (index: number) => ({ versionId: `version-${index}`, label: `${layoutLabel} ${index}`, goal: "只展示版本计划信息，不登记发布事实。", releaseCount: 0, revision: 1 });
  switch (input.action) {
    case "request-identity": return layoutIdentity;
    case "members": return [{id:layoutIdentity.subject,username:"项目 Owner"}];
    case "directory": return [{id:layoutIdentity.subject,username:"项目 Owner"}];
    case "project.authority": return { contractVersion: 1, subject: layoutIdentity.subject };
    case "project.list": return { contractVersion: 1, projects: options.empty ? [] : Array.from({ length: 6 }, (_, index) => ({ ...view, project: { ...project, projectId: index ? `project-${index}` : project.projectId } })) };
    case "project.get": return view;
    case "binding.list": return { contractVersion: 1, bindings: [{ projectId: project.projectId, repositoryId: "primary", bindingId: "binding-one", revision: 1, root: layoutPath }], selection: { revision: 1, bindingId: "binding-one" } };
    case "release.list": return { contractVersion: 1, total: 21, versions: input.offset === 20 ? [version(21)] : [version(1), version(2), version(3)] };
    case "release.get": {
      const selected = version(Number(String(input.versionId).split("-")[1]));
      return { contractVersion: 1, version: { contractVersion: 1, versionId: selected.versionId, projectId: project.projectId, revision: 1,
        plan: { label: selected.label, goal: selected.goal, targetAt: null, ownerId: "another-owner", readiness: "draft", preparation: "尚未发布；这是界面回归数据。", features: [] },
        releases: [], observations: [], evidence: [], confirmations: [], issues: [] }, staleTasks: [], featureTracking: [], taskSummaries: [] };
    }
    default: throw new Error(`Unexpected layout fixture action: ${String(input.action)}`);
  }
}

export function mountProjectLayoutFixture(graphTask?: DeliveryTask) {
  const style = document.createElement("style"); style.textContent = uiCss; document.head.append(style);
  document.body.innerHTML = '<div class="framework-root"><div class="application-bar">项目布局回归</div><div class="app-shell framework-shell"><aside class="sidebar framework-sidebar"><nav id="navigation"></nav></aside><main class="framework-main native-main"><div class="page-scroll" tabindex="0" aria-label="项目正文"><div><article class="native-workspace"><div id="project-layout" class="native-page-mount"></div></article></div></div></main></div></div>';
  const params = new URLSearchParams(location.search), view = params.get("view") ?? "content";
  if (view === "workspace") {
    document.getElementById("project-layout")!.innerHTML = '<div data-owned-workspace style="display:flex;flex-direction:column;height:100%;min-height:0;min-width:0"><header data-workspace-toolbar style="flex:none;margin:0;padding:var(--ui-space-2)"><h2 style="margin:0">自有滚动工作区</h2><button type="button">工作区工具操作</button></header><div data-workspace-scroll role="region" aria-label="内部画布" tabindex="0" style="flex:1;min-height:0;min-width:0;overflow:auto"><div style="position:relative;width:1800px;height:1800px;background:var(--ui-color-surface-sunken)"><span>画布起点</span><button type="button" data-canvas-end style="position:absolute;right:16px;bottom:16px">画布末端操作</button></div></div><footer data-workspace-footer style="flex:none;padding:var(--ui-space-2)"><button type="button">工作区底部操作</button></footer></div>';
    document.querySelectorAll<HTMLButtonElement>("[data-owned-workspace] button").forEach(button => { button.onclick = () => { document.body.dataset.workspaceAction = button.textContent ?? ""; }; });
    return;
  }
  const context: UiMountContext = {
    device: "local", preview: false, contributionId: "layout-fixture", teamId: project.teamId,
    ...(view === "list" ? {} : { projectId: project.projectId, tab: view === "release" ? "release" : view === "settings" ? "settings" : "content" }),
    state: projectStateFixture(layoutIdentity, project.teamId, view === "list" ? undefined : project.projectId),
    signal: new AbortController().signal, observation: browserObservation,
    appearance: { mode: () => document.documentElement.dataset.theme === "dark" ? "dark" : "light", subscribe(listener) {
      const observer = new MutationObserver(listener); observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      return () => observer.disconnect();
    } },
    setDirty: dirty => { document.body.dataset.dirty = String(dirty); },
    reportError: error => { throw error; },
    regions: { mount(container, request) {
      if (request.target !== "project.workspace") return () => {};
      const child = { ...context, ...request.context, regionInput: request.input, emitIntent: request.onIntent };
      return mountReact(container, child, <RealRelease context={child} project={request.input as RealProjectView} />);
    } },
  };
  if (view === "graph") {
    if (!graphTask) throw new Error("Graph fixture requires an adopted task");
    context.regionInput = { requestIdentity: layoutIdentity };
    mountReact(document.getElementById("project-layout")!, context, <RealDeliveryGraph context={context} task={graphTask} selected="clarify" collapsed onToggleContext={() => {}} onSelect={id => { document.body.dataset.selectedNode = id; }} />);
    return;
  }
  if (view === "work") {
    context.regionInput = { schema: "project-workspace-real-v1", projectId: project.projectId, teamId: project.teamId,
      subject: layoutIdentity.subject, requestIdentity: layoutIdentity, canWrite: true,
      work: { kind: "task-node", projectId: project.projectId, taskId: "11111111-1111-4111-8111-111111111111", nodeId: "clarify", title: "需求澄清" } };
    const pending = document.createElement("div"); document.getElementById("project-layout")!.before(pending);
    mountReact(pending, context, <PendingWrites context={context} principal={layoutIdentity.subject} projectId={project.projectId} />);
    mountRealWorkControls(document.getElementById("project-layout")!, context);
    return;
  }
  mountReact(document.getElementById("navigation")!, context, <RealProjectNavigation context={context} />, { surface: "inherit" });
  mountReact(document.getElementById("project-layout")!, context, <RealProjects context={context} />);
}
