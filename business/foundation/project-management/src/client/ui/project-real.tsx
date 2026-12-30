// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CreateWorkspace } from './create-workspace.js';
import { creationTeams, loadTeamMembers } from './project-live-client.js';
import { FormSelect } from "@icode-teams/plugin-sdk/ui/workspace";
import { Typography } from "antd";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { uiMonogramFor, uiToneForKey, type UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { publishProjectCommandSearchItems } from "./selection-provider.js";
import { colors, Region, s, Section } from "@icode-teams/plugin-sdk/ui/workspace";
import { CommandForm, Field, PathInput, PendingWrites, textField } from "@icode-teams/plugin-sdk/ui/workspace";
import { contextIdentity, ProjectRequestError, ReadView, record, useRead } from "@icode-teams/plugin-sdk/ui/workspace";
import { projectPages, realWorkTarget, type ProjectPage, type RealProjectView, type RealWorkTarget, type ProjectLocation } from "@icode-teams/plugin-sdk/ui/workspace";
import type { ProjectDefinition, ProjectRead, ProjectResource } from "@icode-teams/plugin-sdk/foundation/workspace";
import { bindingInventory, callProject, invalidateProjectIndex, projectIndex, projectIndexRevision, projectRead, requireUiState, subscribeProjectIndex } from "./project-real-client.js";
import { projectRoute } from "./project-navigation.js";
import { accountIdentityState, classifyBusinessFailure } from "../../../../../foundation/account-access/src/contract.js";
import { teamSelectionState } from "../../../../../foundation/team-groups/src/contract.js";
import { ProjectToolbar } from "./project-toolbar.js";

function memberTeamId(context: UiMountContext, teamId?: string) {
  if (!teamId) return undefined;
  const team = requireUiState(context).read(teamSelectionState);
  return team.status === "ready" && team.value.teams.some(item => item.id === teamId) ? teamId : undefined;
}

function RealProjectNavigationList({ context, queryKey, memberTeamIds, teamNames }: { context: UiMountContext; queryKey: string; memberTeamIds: ReadonlySet<string>; teamNames: ReadonlyMap<string, string> }) {
  const revision = useSyncExternalStore(subscribeProjectIndex, projectIndexRevision);
  const query = useRead(context, `${queryKey}:${revision}`, async signal => (await projectIndex(context, signal)).projects);
  const inProjects = (context.route?.path ?? "projects") === "projects";
  useEffect(() => {
    if (query.state.status !== "ready") return;
    const items = query.state.value
      .filter(({ project }) => memberTeamIds.has(project.teamId))
      .map(({ project }) => ({
        id: `project:${project.projectId}`,
        group: "projects" as const,
        title: project.name,
        subtitle: [project.repositories[0]?.identity, teamNames.get(project.teamId)].filter(Boolean).join(" · "),
        hash: projectRoute(project.projectId, undefined, undefined, undefined, project.teamId),
        monogram: uiMonogramFor(project.name),
        tone: uiToneForKey(project.name),
        keywords: [project.projectId, project.description, ...project.repositories.map(r => r.identity)].filter(Boolean) as string[],
      }));
    publishProjectCommandSearchItems(items);
  }, [query.state, memberTeamIds, teamNames]);
  return <ReadView state={query.state} retry={query.reload} compact>{items => {
    const teamProjects = items.filter(({ project }) => memberTeamIds.has(project.teamId));
    return <div role="group" aria-label="项目列表">
      {!teamProjects.length && <small className="navigation-empty" style={s.note}>暂无项目</small>}
      {teamProjects.map(({ project }) => {
        const current = inProjects && context.projectId === project.projectId;
        return <a key={project.projectId} className={`child${current ? " active" : ""}`} href={projectRoute(project.projectId, undefined, undefined, undefined, project.teamId)} title={project.name} aria-current={current ? "page" : undefined}><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{project.name}</span></a>;
      })}
    </div>;
  }}</ReadView>;
}

function dependencyFailureState(id: string, snapshot: { status: string; error?: string; errorCode?: string; errorStatus?: number }) {
  const message = `${id}: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ""}`;
  const error = Object.assign(new Error(message), {
    ...(snapshot.errorCode ? { code: snapshot.errorCode } : {}),
    ...(snapshot.errorStatus !== undefined ? { status: snapshot.errorStatus } : {}),
  });
  const failure = classifyBusinessFailure({ message: snapshot.error ?? message, code: snapshot.errorCode, status: snapshot.errorStatus });
  const status = failure.kind === "offline" ? "offline" as const
    : failure.kind === "auth" ? "auth" as const
    : failure.kind === "forbidden" ? "forbidden" as const
    : failure.kind === "not-found" ? "missing" as const
    : "failed" as const;
  return { status, error };
}

export function RealProjectNavigation({ context }: { context: UiMountContext }) {
  const state = requireUiState(context);
  const account = useSyncExternalStore(listener => state.subscribe(accountIdentityState, listener), () => state.read(accountIdentityState));
  const team = useSyncExternalStore(listener => state.subscribe(teamSelectionState, listener), () => state.read(teamSelectionState));
  const memberTeamIds = useMemo(() => new Set(team.status === "ready" ? team.value.teams.map(item => item.id) : []), [team]);
  const teamNames = useMemo(() => new Map(team.status === "ready" ? team.value.teams.map(item => [item.id, item.name] as const) : []), [team]);
  if (account.status === "pending" || team.status === "pending"
    || account.status === "ready" && team.status === "ready" && account.value.identityRevision !== team.value.identityRevision) {
    return <p role="status" style={{ ...s.note, margin: "4px 10px" }}>正在读取…</p>;
  }
  if (account.status !== "ready" || team.status !== "ready") {
    const readState = account.status !== "ready"
      ? dependencyFailureState(accountIdentityState.id, account)
      : dependencyFailureState(teamSelectionState.id, team);
    return <ReadView state={readState} retry={() => {
      void state.request(teamSelectionState, { type: "refresh" }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError")) context.reportError(cause);
      });
    }} compact>{() => null}</ReadView>;
  }
  if (!memberTeamIds.size) {
    return <div role="group" aria-label="项目列表"><small className="navigation-empty" style={s.note}>暂无项目</small></div>;
  }
  return <RealProjectNavigationList context={context} queryKey={`projects:${account.value.identityRevision}:${team.value.selectionRevision}:${context.teamId ?? "all"}`} memberTeamIds={memberTeamIds} teamNames={teamNames} />;
}

function RealProjectsContent({ context, queryKey }: { context: UiMountContext; queryKey: string }) {
  const query = useRead(context, queryKey, signal => projectIndex(context, signal));
  return <div style={s.root}>
    <ReadView state={query.state} retry={query.reload}>{index => <RealProjectIndex key={JSON.stringify(index.requestIdentity)} context={context} index={index} reload={query.reload} />}</ReadView>
  </div>;
}

export function RealProjects({ context }: { context: UiMountContext }) {
  const state = requireUiState(context);
  const account = useSyncExternalStore(listener => state.subscribe(accountIdentityState, listener), () => state.read(accountIdentityState));
  const team = useSyncExternalStore(listener => state.subscribe(teamSelectionState, listener), () => state.read(teamSelectionState));
  if (account.status === "pending" || team.status === "pending"
    || account.status === "ready" && team.status === "ready" && account.value.identityRevision !== team.value.identityRevision) {
    return <div style={s.root}><p role="status" style={{ ...s.note, margin: 0 }}>正在读取…</p></div>;
  }
  if (account.status !== "ready" || team.status !== "ready") {
    const readState = account.status !== "ready"
      ? dependencyFailureState(accountIdentityState.id, account)
      : dependencyFailureState(teamSelectionState.id, team);
    return <div style={s.root}><ReadView state={readState} retry={() => {
      void state.request(teamSelectionState, { type: "refresh" }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError")) context.reportError(cause);
      });
    }}>{() => null}</ReadView></div>;
  }
  return <RealProjectsContent context={context} queryKey={`projects:${account.value.identityRevision}:${team.value.selectionRevision}:${context.teamId ?? "all"}`} />;
}
function RealProjectIndex({ context: host, index, reload }: { context: UiMountContext; index: Awaited<ReturnType<typeof projectIndex>>; reload():void }) {
  const context = useMemo(() => ({ ...host, regionInput: { requestIdentity: index.requestIdentity } }), [host, index.requestIdentity]);
  const [opened, setOpened] = useState(false);
  return context.projectId
      ? <RealProject key={context.projectId} context={context} choices={index.projects} />
      : <main style={{ ...s.pad, ...s.stack }}><h1 style={s.h1}>项目</h1>
        <PendingWrites context={context} principal={index.subject} />
        {!index.projects.length && <p style={s.note}>当前团队暂无可访问项目。</p>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,280px),1fr))", gap: "var(--ui-space-3)" }}>
          {index.projects.map(view => <RealProjectCard key={view.project.projectId} context={context} view={view} />)}
        </div>
        <details onToggle={e => { if (e.currentTarget.open) setOpened(true); }}><summary>新建项目</summary>
          {opened && <IndexWorkspace context={context} reload={reload} />}
        </details>
      </main>;
}
function IndexWorkspace({ context, reload }: { context: UiMountContext; reload():void }) {
  const teams = creationTeams(context), [teamId, onTeam] = useState(context.teamId ?? '');
  const team = teams.find(t => t.id === teamId);
  const members = useRead(context, `create-members:${teamId}`, signal => team ? loadTeamMembers(context, team, signal) : Promise.resolve([]));
  return <ReadView state={members.state} retry={members.reload}>{roster => <CreateWorkspace key={teamId} context={context} teamId={teamId} teams={teams} roster={roster} onTeam={onTeam} onSaved={() => { invalidateProjectIndex(); reload() }} />}</ReadView>;
}
function RealProjectCard({ context, view }: { context: UiMountContext; view: ProjectRead }) {
  const project = view.project;
  const regionContext = useMemo(() => ({ ...context, preview: false, projectId: project.projectId, teamId: project.teamId }), [context, project.projectId, project.teamId]);
  const input = useMemo<RealProjectView>(() => ({ schema: "project-workspace-real-v1", projectId: project.projectId, teamId: project.teamId, subject: view.subject, canWrite: view.permissions.write, requestIdentity: contextIdentity(context) }), [context, project.projectId, project.teamId, view.subject, view.permissions.write]);
  return <article style={{ ...s.panel, ...s.stack, ...s.longText }}>
    <a href={projectRoute(project.projectId, undefined, undefined, undefined, memberTeamId(context, project.teamId))} style={{ color: colors.ink, textDecoration: "none" }}><h2 style={s.h2}>{project.name}</h2><p style={s.note}>{project.description}</p></a>
    <small style={s.note}>{project.repositories.length} 个代码仓 · {project.resources.filter(item => item.kind === "repository-skill" || item.kind === "shared-skill").length} 项 Skill 资料</small>
    <small>{project.repositories.map(r => r.identity).join('、')}</small>
    <Region context={regionContext} target="project.summary" input={input} />
  </article>;
}
function RealProject({ context, choices }: { context: UiMountContext; choices: ProjectRead[] }) {
  const projectId = context.projectId!;
  const query = useRead(context, projectId, async signal => projectRead(await callProject(context, { action: "project.get", projectId }, signal), projectId));
  if (context.tab && !projectPages.some(([id]) => id === context.tab)) throw new Error("项目页签不存在");
  const initialPage = (context.tab as ProjectPage | undefined) ?? "content";
  const [page, setPage] = useState<ProjectPage>(initialPage);
  const [objectId, setObjectId] = useState<string | undefined>(() => new URLSearchParams(location.hash.split("?")[1]).get("selection") ?? undefined);
  const [selectedLocation, setSelectedLocation] = useState<ProjectLocation>(() => {
    const query = new URLSearchParams(location.hash.split("?")[1]);
    return { ...(query.get("node") ? { nodeId: query.get("node")! } : {}), ...(query.get("release") ? { releaseId: query.get("release")! } : {}), ...(query.get("feature") ? { featureId: query.get("feature")! } : {}) };
  });
  const [work, setWork] = useState<RealWorkTarget | null>(null);
  const regionContext = useMemo(() => ({ ...context, preview: false, tab: page, objectId }), [context, page, objectId]);
  const current = query.state.status === "ready" ? query.state.value : undefined;
  const input = useMemo<RealProjectView | undefined>(() => current ? { schema: "project-workspace-real-v1", projectId, teamId: current.project.teamId, subject: current.subject, canWrite: current.permissions.write, requestIdentity: contextIdentity(context), location: selectedLocation } : undefined, [context, current, projectId, selectedLocation]);
  const controls = useMemo(() => input ? { ...input, work: work ?? (!objectId || ["inputs","discussions","missions","versions"].includes(objectId) ? {kind:"project-stage" as const,projectId,title:page === "content" ? "项目内容" : page === "delivery" ? "任务交付概况" : page === "release" ? "发布跟踪概况" : objectId === "inputs" ? "信息收集" : objectId === "versions" ? "任务版本安排" : (!objectId || objectId === "missions") ? "任务列表" : "任务讨论",purpose:"梳理当前项目阶段并按需保存业务进展",selection:{stage:page === "content" ? "content" as const : page === "delivery" ? "delivery" as const : page === "release" ? "release" as const : objectId === "inputs" ? "inputs" as const : (!objectId || objectId === "versions" || objectId === "missions") ? "versions" as const : "discussions" as const,inputs:[],sourceIds:[]}} : null) } : undefined, [input, work, projectId, page, objectId]);
  const onIntent = useCallback((intent: unknown) => {
    const value = record(intent);
    if (value.type === "work-selection") {
      const target = value.target === null ? null : realWorkTarget(value.target, projectId);
      setWork(previous => JSON.stringify(previous) === JSON.stringify(target) ? previous : target); return;
    }
    if (value.type !== "navigate" || !projectPages.some(([id]) => id === value.tab)) throw new Error("未知项目导航意图");
    const nextObject = typeof value.objectId === "string" ? value.objectId : undefined;
    const nextLocation = Object.fromEntries(["nodeId", "releaseId", "featureId"].filter(key => typeof value[key] === "string" && value[key]).map(key => [key, value[key]])) as ProjectLocation;
    const routeTeamId = memberTeamId(context, current?.project.teamId);
    if (page !== value.tab) { location.hash = projectRoute(projectId, value.tab as ProjectPage, nextObject, nextLocation, routeTeamId); return; }
    if (objectId !== nextObject) setWork(null);
    setSelectedLocation(previous => JSON.stringify(previous) === JSON.stringify(nextLocation) ? previous : nextLocation);
    setPage(value.tab as ProjectPage); setObjectId(nextObject);
    history.replaceState(null, "", projectRoute(projectId, value.tab as ProjectPage, typeof value.objectId === "string" ? value.objectId : undefined, nextLocation, routeTeamId));
  }, [context, projectId, page, objectId, current?.project.teamId]);
  return <ReadView state={query.state} retry={query.reload}>{view => {
    const viewTeamId = memberTeamId(context, view.project.teamId);
    return <>
      <ProjectToolbar projectId={projectId} page={page} context={context} work={null} count={0}
        onBack={() => { location.hash = projectRoute(undefined, undefined, undefined, undefined, viewTeamId); }} onProject={() => {}} onPage={next => {
          if (next === page) return;
          location.hash = projectRoute(projectId, next, undefined, undefined, viewTeamId);
        }} onPrimary={() => {}} onAlternative={() => {}} onNew={() => {}} onList={() => {}}
        real={{ projectId, projects: choices.map(item => item.project), onProject: id => { location.hash = projectRoute(id, page, undefined, undefined, memberTeamId(context, choices.find(item => item.project.projectId === id)?.project.teamId)); }, actions: page === "settings" ? null : <Region context={regionContext} target="project.icode-controls" input={controls} onIntent={onIntent} /> }} />
      <PendingWrites context={context} principal={view.subject} projectId={projectId} />
      {page === "content" || page === "settings" ? <RealProjectContent settings={page === "settings"} key={`${projectId}:${view.project.revision}`} context={context} view={view} refresh={query.reload} />
        : <Region context={regionContext} target="project.workspace" input={input} onIntent={onIntent} />}
    </>;
  }}</ReadView>;
}
function RealProjectContent({ context, view, refresh, settings }: { settings: boolean; context: UiMountContext; view: ProjectRead; refresh(): void }) {
  const project = view.project;
  const definition: ProjectDefinition = { name: project.name, description: project.description, businessOwnerId: project.businessOwnerId, visibility: project.visibility, repositories: project.repositories, resources: project.resources, ...(project.overviewConfig ? { overviewConfig: project.overviewConfig } : {}) };
  const update = (next: ProjectDefinition, operationId: string, signal: AbortSignal) => callProject(context, { action: "project.update", projectId: project.projectId, expectedRevision: project.revision, operationId, definition: next }, signal);
  return <main style={{ ...s.pad, ...s.stack, ...s.longText, gap: "var(--ui-block-padding-y)" }}>
    <header style={{ ...s.row, margin: 0 }}><span style={s.avatar}>{project.name.slice(0, 1)}</span><div style={{ minWidth: 0, flex: "1 1 240px" }}><h1 style={{ ...s.h1, fontSize: 21 }}>{project.name}</h1><p style={s.note}>{project.description}</p></div></header>
    <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--ui-block-padding-x)" }}>
      <div style={{ ...s.stack, flex: "1 1 540px" }}>
        <section style={s.panel}><Section title="代码仓"><strong>{project.repositories.map(r => r.identity).join('、')}</strong><p style={s.note}>{project.repositories.map(r => r.remoteUrl).join('、')}</p></Section></section>
        <section style={s.panel}><Section title="项目文档与资源">
          {!project.resources.length && <p style={s.note}>尚未登记项目资料。</p>}
          {project.resources.map(resource => <div key={resource.resourceId} style={{ borderBottom: `1px solid ${colors.line}`, padding: "var(--ui-space-inner) 0" }}>
            <strong>{resource.title}</strong><small style={{ ...s.note, display: "block" }}>{resource.kind}</small>
            {"url" in resource ? <a href={resource.url} target="_blank" rel="noreferrer">打开资料 ↗</a> : "path" in resource ? <code style={s.path}>{resource.path}</code> : <span>{resource.resource.resourceId} · {resource.resource.version}</span>}
            <p style={s.note}>资料引用已登记；本地可发现、读取和采用状态未核验。</p>
          </div>)}
        </Section></section>
        {settings && view.permissions.write && <section style={s.panel}><details><summary>编辑项目信息</summary><CommandForm principal={view.subject} key={`definition:${project.revision}`} context={context} scope={`${view.subject}:${project.projectId}:definition:${project.revision}`} label="保存项目信息" onSaved={refresh} send={(data, operationId, signal) => update({ ...definition, name: textField(data, "name"), description: textField(data, "description") }, operationId, signal)}>
          <Field label="项目名" name="name" value={project.name} /><Field label="项目说明" name="description" value={project.description} multiline required={false} />
        </CommandForm></details>
          <details><summary>添加项目资料</summary><CommandForm principal={view.subject} context={context} scope={`${view.subject}:${project.projectId}:resource:${project.revision}`} label="登记资料" onSaved={refresh} send={(data, operationId, signal) => {
            const kind = textField(data, "kind");
            const common = { resourceId: crypto.randomUUID(), title: textField(data, "title") };
            if (!["document", "system", "agents", "repository-skill"].includes(kind)) throw new Error("资料类型无效");
            const resource: ProjectResource = kind === "document" || kind === "system" ? { ...common, kind, url: textField(data, "location") }
              : { ...common, kind: kind as "agents" | "repository-skill", repositoryId: textField(data, "repositoryId"), path: textField(data, "location") };
            return update({ ...definition, resources: [...definition.resources, resource] }, operationId, signal);
          }}><Field label="资料标题" name="title" /><label>资料类型 <FormSelect name="kind" style={s.select}><option value="document">文档</option><option value="system">外部系统</option><option value="agents">Agent 规范</option><option value="repository-skill">仓库 Skill</option></FormSelect></label><label>关联仓库<FormSelect name="repositoryId"><option value="">无</option>{project.repositories.map(r => <option key={r.repositoryId} value={r.repositoryId}>{r.identity}</option>)}</FormSelect></label><Field label="HTTPS 地址或仓库内相对路径" name="location" /></CommandForm></details>
        </section>}
      </div>
      {settings && <RealProjectBindings context={context} view={view} />}
    </div>
  </main>;
}

function RealProjectBindings({ context, view }: { context: UiMountContext; view: ProjectRead }) {
  const project = view.project;
  const [root, setRoot] = useState("");
  const bindings = useRead(context, `binding:${project.projectId}`, async signal => bindingInventory(await callProject(context, { action: "binding.list", projectId: project.projectId }, signal)));
  return <aside style={{ ...s.stack, flex: "1 1 300px" }}><section style={s.panel}><Section title="本机工作目录">
        <ReadView state={bindings.state} retry={bindings.reload}>{inventory => <>
          {!inventory.bindings.length && <p style={s.note}>尚未绑定本机目录。</p>}
          {inventory.bindings.map(binding => <div key={binding.bindingId} style={s.panel}><Typography.Paragraph style={{ ...s.path, margin: 0 }} copyable={{ text: binding.root, tooltips: ["复制完整目录", "已复制"] }}><code>{binding.root}</code></Typography.Paragraph><p style={s.note}>{binding.bindingId === inventory.selection.bindingId ? "当前选择" : "可选目录"} · 修订 {binding.revision}</p>
            {binding.bindingId !== inventory.selection.bindingId && <CommandForm principal={view.subject} context={context} scope={`${view.subject}:${project.projectId}:select:${binding.bindingId}:${inventory.selection.revision}`} label="选择此目录" onSaved={bindings.reload} send={(_data, operationId, signal) => callProject(context, { action: "binding.select", projectId: project.projectId, bindingId: binding.bindingId, expectedRevision: inventory.selection.revision, operationId }, signal)}>{null}</CommandForm>}
          </div>)}
          <CommandForm principal={view.subject} context={context} scope={`${view.subject}:${project.projectId}:binding`} label="绑定新目录" onSaved={() => { setRoot(""); bindings.reload(); }} send={async (data, operationId, signal) => {
            const value = record(await callProject(context, { action: "binding.set", projectId: project.projectId, bindingId: crypto.randomUUID(), expectedRevision: 0, operationId, root: textField(data, "root") }, signal));
            if (value.valid === false) throw new ProjectRequestError(typeof value.diagnostic === "string" ? value.diagnostic : "目录核验失败", 422);
            if (typeof value.bindingId !== "string" || typeof value.root !== "string") throw new Error("绑定结果格式无效");
            return value;
          }}><label style={{ ...s.stack, gap: 4 }}>本机项目根目录<PathInput name="root" pathPicker={context.pathPicker} mode="directory" pickerTitle="选择项目根目录" ariaLabel="本机项目根目录" required value={root} onChange={setRoot} suggestedPaths={inventory.bindings.map(b => ({ path: b.root }))} placeholder="本机已有目录的绝对路径" /></label></CommandForm>
        </>}</ReadView>
      </Section></section></aside>;
}
