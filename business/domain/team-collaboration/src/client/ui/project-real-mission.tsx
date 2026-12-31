// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { FormSelect } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ReleaseVersion } from '../../../contracts/releases.js';
import { deliveryCall, releaseCall, taskRecord } from './project-real-client.js';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { RealProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import type { Mission, MissionResource } from "../../../contracts/mission.js";
import type { ResourceVersion } from "../../../contracts/contract.js";
import { Action, colors, Detail, Link, PublishWorkSelection, Region, s, Section, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import { CommandForm, Field, linesField, localDateTime, textField } from "@icode-teams/plugin-sdk/ui/workspace";
import { committed, ownerCall, ReadView, record, useRead, versioned } from "@icode-teams/plugin-sdk/ui/workspace";
import { PeopleField, PeopleNames } from "./project-real-people.js";
import { TaskForm } from "./project-real-task-form.js";
import { missionCall, missionList, missionOverview, missionPage, missionRecord, missionResource, missionResourceBody } from "./project-real-mission-api.js";

function PageControls({ cursors, setCursors, next }: { cursors: Array<string | undefined>; setCursors(value: Array<string | undefined>): void; next: string | null }) {
  return <div style={s.row}><Action disabled={cursors.length === 1} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</Action><span style={s.note}>第 {cursors.length} 页</span><Action disabled={!next} onClick={() => { if (next) { if (cursors.includes(next)) throw new Error("任务目录游标未推进"); setCursors([...cursors, next]); } }}>下一页</Action></div>;
}
export function MissionIndex({ context, project }: { context: UiMountContext; project: RealProjectView }) {
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const [planning,setPlanning]=useState("");
  const query = useRead(context, `missions:${project.projectId}:${planning}:${cursors.at(-1) ?? ""}`, signal => missionList(context, project.projectId, signal, cursors.at(-1),planning === "without-version"?{withoutVersion:true}:planning?{versionId:planning}:{}));
  const [selected, setSelected] = useState(context.objectId?.startsWith("mission:") ? context.objectId.slice(8) : "");
  return <div style={s.pad}><ReadView state={query.state} retry={query.reload}>{page => <div style={s.stack}>
    <div style={{ ...s.between, flexWrap: "wrap" }}>
      <MissionPlanningFilter context={context} project={project} value={planning} select={value=>{setPlanning(value);setCursors([undefined]);}} />
      <Action onClick={query.reload}>刷新任务</Action>
    </div>
    <div style={{ overflowX: "auto" }}>
      <table aria-label="任务列表" style={{ ...s.table, tableLayout: "fixed", overflowWrap: "anywhere", minWidth: 960, border: `1px solid ${colors.line}`, borderRadius: 6 }}>
        <colgroup>{[40, 12, 14, 14, 20].map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}</colgroup>
        <thead><tr>{["任务", "负责人", "版本", "排期", "交付进度"].map(title => <th key={title} scope="col" style={{ ...s.cell, padding: "10px var(--ui-space-inner)", background: colors.soft, color: colors.muted, fontWeight: 500, whiteSpace: "nowrap" }}>{title}</th>)}</tr></thead>
        <tbody>{page.items.map(mission => <tr key={mission.missionId}>
          <td style={s.cell}>
            <Link onClick={() => { setSelected(mission.missionId); context.emitIntent?.({ type: "navigate", tab: "management", objectId: `mission:${mission.missionId}` }); }}><MissionExcerpt text={mission.title} /></Link>
            <MissionExcerpt text={mission.goal} muted />
            {mission.lifecycle === "closed" && <Tag>已结束</Tag>}
          </td>
          <td style={s.cell}><PeopleNames context={context} ids={[mission.ownerId]} /></td>
          <td style={s.cell}><MissionRowVersions context={context} projectId={project.projectId} missionId={mission.missionId} /></td>
          <td style={s.cell}>{mission.dueAt ? <time dateTime={mission.dueAt} title={new Date(mission.dueAt).toLocaleString()}>{new Date(mission.dueAt).toLocaleDateString()}</time> : <span style={s.note}>未排期</span>}</td>
          <td style={s.cell}>
            <MissionRowExecution context={context} project={project} missionId={mission.missionId} />
            {mission.progress?.at(-1) && <>
              <MissionExcerpt text={mission.progress.at(-1)!.summary} muted lines={1} />
              {!!mission.progress.at(-1)!.questions.length && <MissionExcerpt text={`问题：${mission.progress.at(-1)!.questions.join("；")}`} muted lines={1} />}
            </>}
          </td>
        </tr>)}{!page.items.length && <tr><td colSpan={5} style={{ ...s.cell, color: colors.muted }}>暂无符合筛选条件的任务。讨论形成结论后，可采纳为任务并安排人员与排期。</td></tr>}</tbody>
      </table>
    </div>
    {(cursors.length > 1 || page.nextCursor) && <PageControls cursors={cursors} setCursors={setCursors} next={page.nextCursor} />}
  </div>}</ReadView>{selected && <Detail viewport modal={false} title="任务上下文" onClose={() => { setSelected(""); context.emitIntent?.({ type: "work-selection", target: null }); context.emitIntent?.({ type: "navigate", tab: "management", objectId: "missions" }); }}><MissionPanel key={selected} context={context} project={project} missionId={selected} selectWork /></Detail>}</div>;
}
function MissionExcerpt({ text, muted = false, lines = 2 }: { text: string; muted?: boolean; lines?: number }) {
  return <span title={text} style={{ ...(muted ? s.note : {}), display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: lines, overflow: "hidden", overflowWrap: "anywhere", whiteSpace: "normal" }}>{text}</span>;
}
const noopSubscribe = () => () => {};
function useRegionPresent(context: UiMountContext, target: string, fallback = true): boolean {
  const regions = context.regions;
  const store = useMemo(() => {
    if (!regions?.has) return { subscribe: noopSubscribe, read: () => fallback };
    if (regions.observe) return regions.observe(target);
    const subscribe = regions.subscribe ? (listener: () => void) => regions.subscribe!(listener) : noopSubscribe;
    return { subscribe, read: () => Boolean(regions.has!(target)) };
  }, [regions, target, fallback]);
  return useSyncExternalStore(store.subscribe, store.read);
}

export function DiscussionMission({ context, project, discussionId, revision, onOpen }: { context: UiMountContext; project: RealProjectView; discussionId: string; revision: number; onOpen?(mission: Mission): void }) {
  const hasIntakeRegion = useRegionPresent(context, "task.intake", true);
  const [mission,setMission]=useState<Mission|null>(null),[missionId]=useState(()=>crypto.randomUUID()),[adoptionId]=useState(()=>crypto.randomUUID());
  const source=useRead(context,`adopt-discussion:${discussionId}:${revision}:${hasIntakeRegion ? "enabled" : "disabled"}`,async signal=>{
    if (!hasIntakeRegion) return null;
    const material=record(await ownerCall(context,"requirement-intake",{action:"collaboration.discussion.get",contractVersion:1,projectId:project.projectId,discussionId},signal));
    const discussion=record(material.discussion);
    if(discussion.revision!==revision||!discussion.conclusion)throw new Error("讨论已变化或尚无结论，请刷新讨论后再决定推进");
    const conclusion=record(await ownerCall(context,"requirement-intake",{action:"collaboration.conclusion.get",contractVersion:1,projectId:project.projectId,conclusion:discussion.conclusion},signal));
    return {discussion,conclusion,body:record(conclusion.body)};
  });
  if (!hasIntakeRegion) return <p style={s.note}>需求采集插件未启用，无法读取讨论与结论。</p>;
  const accept=(raw:unknown)=>{committed(raw);const result=record(record(raw).result),selected=missionRecord(result.mission,project.projectId,String(result.missionId));if(result.approval!=="mission-adopted"||record(result.discussion).id!==discussionId)throw new Error("任务采纳来源不匹配");setMission(selected);return raw;};
  return mission?<><p role="status">已明确采纳为任务 {mission.missionId}，原讨论继续保留；交付约定尚未确认。</p><Action primary onClick={()=>onOpen?onOpen(mission):context.emitIntent?.({type:"navigate",tab:"management",objectId:`mission:${mission.missionId}`})}>进入任务列表安排人员与排期</Action></>:<ReadView state={source.state} retry={source.reload}>{data=>data&&<CommandForm context={context} principal={project.subject} scope={`${project.projectId}:discussion-adopt:${discussionId}:${revision}:${adoptionId}`} label="确定推进 · 采纳为任务"
    send={async(form,operationId,signal)=>{
      const existingId=textField(form,"existing");let existing:Mission|undefined;
      if(existingId)existing=(await missionOverview(context,project.projectId,existingId,project.subject,signal)).mission;
      return accept(await missionCall(context,{action:"mission.discussion.adopt",projectId:project.projectId,discussionId,expectedRevision:revision,missionId:existing?.missionId??missionId,expectedMissionRevision:existing?.revision??0,adoptionId,conclusion:record(data.discussion.conclusion) as unknown as {candidateId:string;version:number},title:textField(form,"title"),adoptedScope:textField(form,"scope"),decision:textField(form,"decision"),ownerId:existing?.ownerId??textField(form,"owner"),participantIds:existing?.participantIds??linesField(form,"participants"),operationId},signal));
    }} verify={async(operationId,signal)=>accept(await missionCall(context,{action:"mission.operation.get",projectId:project.projectId,operationId},signal))}>
      <p>仅采纳本次明确推进的部分。可从同一讨论分别形成多个任务；也可关联已有任务。无需先选择版本。</p>
      <Field label="任务标题" name="title" value={String(data.body.title)} /><Field label="本次采纳范围" name="scope" value={String(data.body.scope)} multiline /><Field label="推进决定" name="decision" multiline />
      <PeopleField context={context} label="新任务负责人" name="owner" value={project.subject} /><PeopleField context={context} label="新任务参与人" name="participants" value={project.subject} multiple />
      <Field label="关联已有任务 ID（留空创建新任务）" name="existing" required={false} />
      <p style={s.note}>关联已有任务时保留其人员安排；采纳结论 v{String(record(data.discussion.conclusion).version)}，原过程和输入版本保持不变。</p>
    </CommandForm>}</ReadView>;
}
export function MissionLink({ context, project, missionId, children }: { context: UiMountContext; project: RealProjectView; missionId: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <><Link onClick={() => setOpen(true)}>{children ?? "查看统一任务上下文与资料 →"}</Link>{open && <Detail viewport modal={false} title="任务上下文" onClose={() => setOpen(false)}><MissionPanel context={context} project={project} missionId={missionId} /></Detail>}</>;
}
export function MissionPanel({ context, project, missionId, selectWork = false }: { context: UiMountContext; project: RealProjectView; missionId: string; selectWork?: boolean }) {
  const overview = useRead(context, `mission:${project.projectId}:${missionId}`, signal => missionOverview(context, project.projectId, missionId, project.subject, signal));
  const [tab, setTab] = useState<"resources" | "changes" | "origins" | "relations" | "works" | "releases">("resources"), [form, setForm] = useState(false);
  return <ReadView state={overview.state} retry={overview.reload}>{value => <div style={s.stack}>
    {selectWork && <MissionWorkEntry context={context} project={project} mission={value.mission} />}
    {selectWork && <PublishWorkSelection context={context} target={{kind:"project-stage",projectId:project.projectId,title:value.mission.title,purpose:`处理任务 ${missionId}：${value.mission.goal}`.slice(0,1000),selection:{stage:"versions",inputs:missionInputRefs(value.mission),sourceIds:[],objects:[{kind:"mission",id:missionId,revision:value.mission.revision}]}}} />}
    <div style={s.between}><h2 style={s.h2}>{value.mission.title}</h2><Tag>{value.formalAgreement === "confirmed" ? "已有交付约定" : "待确认交付约定"}</Tag></div><p style={{ whiteSpace: "pre-wrap" }}>{value.mission.goal}</p><small style={s.note}>任务 {missionId} · 修订 {value.mission.revision} · {value.mission.lifecycle === "open" ? "开放" : "已结束"}</small>
    <p>负责人 <PeopleNames context={context} ids={[value.mission.ownerId]} /> · 参与人 <PeopleNames context={context} ids={value.mission.participantIds} /> · 排期 {value.mission.dueAt ? new Date(value.mission.dueAt).toLocaleString() : "未安排"}</p>
    {!value.delivery && (project.canWrite || project.subject===value.mission.ownerId) && <details><summary>安排人员与排期</summary><CommandForm context={context} principal={project.subject} scope={`${missionId}:plan:${value.mission.revision}`} label="保存任务安排" onSaved={overview.reload} verify={(operationId,signal)=>missionCall(context,{action:"mission.operation.get",projectId:project.projectId,operationId},signal)} send={(form,operationId,signal)=>missionCall(context,{action:"mission.plan.set",projectId:project.projectId,missionId,expectedRevision:value.mission.revision,operationId,ownerId:textField(form,"owner"),participantIds:linesField(form,"participants"),dueAt:textField(form,"due")?new Date(textField(form,"due")).toISOString():null,reason:textField(form,"reason")},signal)}><PeopleField context={context} label="负责人" name="owner" value={value.mission.ownerId} /><PeopleField context={context} label="参与人" name="participants" value={value.mission.participantIds.join("\n")} multiple /><Field label="排期" name="due" type="datetime-local" required={false} value={value.mission.dueAt?localDateTime(value.mission.dueAt):""} /><Field label="安排原因" name="reason" /></CommandForm></details>}
    <MissionVersionArrangement context={context} project={project} mission={value.mission} taskRevision={value.delivery?.summary.revision??value.mission.revision} />
    {value.delivery ? <><details><summary>安排人员与排期</summary><ArrangementDetail context={context} project={project} taskId={missionId} changed={overview.reload} /></details><p style={s.note}>已确认 {value.delivery.summary.nodeCounts.confirmed}/{value.delivery.summary.nodeCounts.total} 个节点。交付与任务使用同一 ID。</p><Link onClick={() => context.emitIntent?.({ type: "navigate", tab: "delivery", objectId: missionId })}>进入正式交付 →</Link></> : <><p style={s.note}>尚无正式交付流程；资料、来源与作业可持续积累。</p>{project.canWrite && <Action onClick={() => setForm(!form)}>确认此任务的交付约定</Action>}{form && <TaskForm context={context} project={project} mission={value.mission} saved={() => { setForm(false); overview.reload(); }} />}</>}
    {!selectWork && <Link onClick={() => context.emitIntent?.({ type: "navigate", tab: "management", objectId: `mission:${missionId}` })}>管理此任务及整体 iCode 作业 →</Link>}
    {(value.mission.progress??[]).map((item,index)=><article key={index} style={s.panel}><p>{item.summary}</p><small style={s.note}>问题：{item.questions.join("；")||"无"} · 下一步：{item.nextSteps.join("；")||"待安排"} · {item.recordedAt}</small></article>)}
    <details><summary>记录任务进展与问题</summary><CommandForm context={context} principal={project.subject} scope={`${missionId}:progress:${value.mission.revision}`} label="保存任务进展" onSaved={overview.reload} send={(form,operationId,signal)=>missionCall(context,{action:"mission.progress.add",projectId:project.projectId,missionId,operationId,expectedRevision:value.mission.revision,summary:textField(form,"summary"),questions:linesField(form,"questions"),nextSteps:linesField(form,"next")},signal)}><Field label="任务进展" name="summary" multiline /><Field label="问题（每行一条）" name="questions" multiline required={false} /><Field label="下一步（每行一条）" name="next" multiline required={false} /><p style={s.note}>节点采用、贡献和成果继续使用交付节点合同；此记录保存任务整体进展。</p></CommandForm></details>
    <nav aria-label="任务上下文目录" style={{ ...s.row, flexWrap: "wrap" }}>{([["resources", "资料目录"], ["changes", "变化"], ["origins", "来源"], ["relations", "关联记录"], ["works", "作业"], ["releases", "发布引用"]] as const).map(([id, title]) => <Action key={id} primary={tab === id} onClick={() => setTab(id)}>{title}</Action>)}</nav>
    {tab === "resources" ? <ResourceDirectory key={missionId} context={context} project={project} missionId={missionId} /> : <MissionRecords key={`${missionId}:${tab}`} context={context} project={project} missionId={missionId} kind={tab} changeCursor={value.changeCursor} />}
  </div>}</ReadView>;
}
function ResourceDirectory({ context, project, missionId }: { context: UiMountContext; project: RealProjectView; missionId: string }) {
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]), [selected, setSelected] = useState<MissionResource | null>(null);
  const query = useRead(context, `resources:${missionId}:${cursors.at(-1) ?? ""}`, async signal => missionPage(await missionCall(context, { action: "mission.resources", projectId: project.projectId, missionId, limit: 20, ...(cursors.at(-1) ? { cursor: cursors.at(-1) } : {}) }, signal), raw => missionResource(raw, missionId)));
  return <ReadView state={query.state} retry={query.reload}>{page => <div style={s.stack}>
    <p style={s.note}>目录显示当前草稿。已提交或采用的固定版本独立保留；刷新目录不会替换采用依据。</p><Action onClick={query.reload}>刷新资料目录</Action>
    {!page.items.length && <p style={s.note}>尚无任务资料。</p>}{page.items.map(item => <article key={item.resourceId} style={s.panel}><strong>{item.title}</strong><p>{item.summary}</p><p style={s.note}>草稿 v{item.draft.version} · {item.type.id}@{item.type.version}{item.nodeId ? ` · 节点 ${item.nodeId}` : ""}</p><p style={s.note}>{item.sections.map(section => `${section.title} (${section.bytes} 字节)`).join(" · ")}</p><Link onClick={() => setSelected(item)}>读取此固定草稿版本 →</Link></article>)}<PageControls cursors={cursors} setCursors={setCursors} next={page.nextCursor} />
    {selected && <Section title={`${selected.title} · 固定草稿 v${selected.draft.version}`}><FixedResource key={JSON.stringify(selected.draft)} context={context} projectId={project.projectId} missionId={missionId} resource={selected.draft} /><details><summary>编辑为新草稿版本</summary><ResourceEditor context={context} project={project} missionId={missionId} item={selected} saved={() => { setSelected(null); query.reload(); }} /></details></Section>}
  </div>}</ReadView>;
}
export function FixedResource({ context, projectId, missionId, resource }: { context: UiMountContext; projectId: string; missionId: string; resource: ResourceVersion }) {
  const query = useRead(context, `resource-body:${missionId}:${JSON.stringify(resource)}`, signal => missionResourceBody(context, projectId, missionId, resource, signal));
  return <ReadView state={query.state} retry={query.reload}>{body => <div style={s.stack}><code style={{ overflowWrap: "anywhere" }}>{resource.resourceId} · v{resource.version} · {resource.digest}</code><p>{body.summary}</p>{body.sections.map(section => <Section key={section.id} title={section.title}><p style={{ whiteSpace: "pre-wrap" }}>{section.content}</p></Section>)}<p style={s.note}>正文已返回；未记录采用或批准。{!body.complete ? `未返回章节：${body.notReturned.join("、")}` : "已返回全部章节。"}</p></div>}</ReadView>;
}
function ResourceEditor({ context, project, missionId, item, saved }: { context: UiMountContext; project: RealProjectView; missionId: string; item: MissionResource; saved(): void }) {
  const body = useRead(context, `edit-resource:${missionId}:${JSON.stringify(item.draft)}`, signal => missionResourceBody(context, project.projectId, missionId, item.draft, signal));
  return <ReadView state={body.state} retry={body.reload}>{value => <CommandForm context={context} principal={project.subject} scope={`${missionId}:${item.resourceId}:${item.revision}:save`} label="保存新草稿版本" onSaved={saved} verify={(operationId, signal) => missionCall(context, { action: "mission.operation.get", projectId: project.projectId, operationId }, signal)} send={(data, operationId, signal) => missionCall(context, { action: "mission.resource.save", projectId: project.projectId, missionId, resourceId: item.resourceId, expectedRevision: item.revision, title: textField(data, "title"), type: item.type, ...(item.nodeId ? { nodeId: item.nodeId } : {}), summary: textField(data, "summary"), sections: value.sections.map(section => ({ id: section.id, title: section.title, content: textField(data, `section:${section.id}`) })), basedOn: [value.resource], operationId }, signal)}><p style={s.note}>保留资料类型和章节结构；保存不等于提交、确认或更新下游采用。</p><Field label="资料标题" name="title" value={item.title} /><Field label="摘要" name="summary" value={value.summary} multiline />{value.sections.map(section => <Field key={section.id} label={section.title} name={`section:${section.id}`} value={section.content} multiline />)}</CommandForm>}</ReadView>;
}
const changeTitles: Record<string, string> = { "discussion-linked": "讨论已关联", "agreement-confirmed": "交付约定已确认", "inputs.adopt": "输入依据已采用", "resource-saved": "资料草稿已保存", "result.submit": "成果已提交", "result.confirm": "成果已确认", "result.request-changes": "成果要求补充", "progress.add": "工作进展", "question.add": "协作问题", "created": "任务已创建", "type-selected": "任务类型已更新", "lifecycle": "任务开放状态已更新" };
type RecordKind = "changes" | "origins" | "relations" | "works" | "releases";
function MissionRecords({ context, project, missionId, kind, changeCursor }: { context: UiMountContext; project: RealProjectView; missionId: string; kind: RecordKind; changeCursor: string }) {
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]), [incremental, setIncremental] = useState(false), [origin, setOrigin] = useState<Record<string, unknown> | null>(null);
  const cursor = cursors.at(-1) ?? (incremental ? changeCursor : undefined);
  const query = useRead(context, `mission-records:${missionId}:${kind}:${cursor ?? ""}`, async signal => missionPage(await missionCall(context, { action: `mission.${kind}`, projectId: project.projectId, missionId, limit: 20, ...(cursor ? { cursor } : {}) }, signal), record));
  return <ReadView state={query.state} retry={query.reload}>{page => <div style={s.stack}><div style={s.row}><Action onClick={query.reload}>刷新记录</Action>{kind === "changes" && <Action onClick={() => { setIncremental(!incremental); setCursors([undefined]); }}>{incremental ? "查看全部变化" : "从本次概要后查询变化"}</Action>}</div>
    {kind === "works" && <p style={s.note}>工作身份跨页面保持。原生会话与终端完成状态未核验；本人的请求在顶部「作业列表」核对，其他人的本地句柄保持私有。</p>}
    {!page.items.length && <p style={s.note}>此范围暂无记录。</p>}{page.items.map((item, index) => <article key={index} style={s.panel}>{kind === "origins" ? <><p>{String(item.kind)} · {String(item.id)} · 修订 {String(item.revision)}</p><Link onClick={() => setOrigin(item)}>读取此固定来源 →</Link></> : kind === "works" ? <><strong>{String(item.intent)}</strong><p style={s.note}>工作 {String(item.workId)} · {String(item.attemptCount)} 次尝试 · {item.localHandleVisibility === "self" ? "本人工作" : "其他成员工作"}</p></> : kind === "releases" ? <><Link onClick={() => context.emitIntent?.({ type: "navigate", tab: "release", objectId: String(item.versionId) })}>{String(item.label)} →</Link><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(item.releases, null, 2)}</pre></> : <><strong>{changeTitles[String(item.kind)] ?? String(item.kind)}</strong><p style={s.note}>{new Date(String(item.created_at)).toLocaleString()} · <PeopleNames context={context} ids={[String(item.actor_id)]} /></p><details><summary>查看此记录的固定引用</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(item.reference, null, 2)}</pre></details></>}</article>)}
    <PageControls cursors={cursors} setCursors={setCursors} next={page.nextCursor} />{origin && <OriginBody context={context} projectId={project.projectId} missionId={missionId} origin={origin} />}
  </div>}</ReadView>;
}
function OriginBody({ context, projectId, missionId, origin }: { context: UiMountContext; projectId: string; missionId: string; origin: Record<string, unknown> }) {
  const query = useRead(context, `origin:${missionId}:${JSON.stringify(origin)}`, signal => missionCall(context, { action: "mission.origin.get", projectId, missionId, origin: { provider: String(origin.provider), kind: String(origin.kind), id: String(origin.id), revision: Number(origin.revision), digest: String(origin.digest) } }, signal));
  return <ReadView state={query.state} retry={query.reload}>{value => <Section title="固定来源快照"><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(record(value).snapshot, null, 2)}</pre><p style={s.note}>已返回固定来源和采纳决定；任务采纳与交付确认分别记录。</p></Section>}</ReadView>;
}

function MissionWorkEntry({ context, project, mission }: { context: UiMountContext; project: RealProjectView; mission: Mission }) {
  const input = useMemo(() => ({ ...project, work: {kind:"project-stage" as const,projectId:project.projectId,title:mission.title,purpose:`处理任务 ${mission.missionId}：${mission.goal}`.slice(0,1000),selection:{stage:"versions" as const,inputs:missionInputRefs(mission),sourceIds:[],objects:[{kind:"mission" as const,id:mission.missionId,revision:mission.revision}]}} }), [project, mission]);
  return <Region context={context} target="project.icode-controls" input={input} />;
}

function MissionVersionArrangement({context,project,mission,taskRevision}:{context:UiMountContext;project:RealProjectView;mission:Mission;taskRevision:number}){
  const [offset,setOffset]=useState(0),[selected,setSelected]=useState("");
  const versions=useRead(context,`mission-version-options:${mission.missionId}:${offset}`,async signal=>{const value=record(await releaseCall(context,{action:"release.list",projectId:project.projectId,offset,limit:20},signal));if(!Array.isArray(value.versions)||!Number.isSafeInteger(value.total))throw new Error("版本目录无效");return {items:value.versions.map(record),total:Number(value.total)};});
  const current=useRead(context,`mission-current-versions:${mission.missionId}:${mission.revision}`,async signal=>{const value=record(await releaseCall(context,{action:"release.task-versions",projectId:project.projectId,taskId:mission.missionId,offset:0,limit:20},signal));if(!Array.isArray(value.versions))throw new Error("任务版本引用无效");return value.versions.map(record);});
  return <Section title="任务版本安排"><ReadView state={current.state} retry={current.reload}>{items=><><Action onClick={current.reload}>刷新版本安排</Action>{!items.length&&<p style={s.note}>未纳入版本；任务可独立推进。</p>}{items.map(item=><p key={String(item.versionId)}><Link onClick={()=>context.emitIntent?.({type:"navigate",tab:"release",objectId:String(item.versionId)})}>{String(item.label)} →</Link></p>)}</>}</ReadView>
    {project.canWrite&&<details><summary>将此任务纳入版本</summary><ReadView state={versions.state} retry={versions.reload}>{page=><><FormSelect aria-label="选择任务版本" value={selected} onChange={setSelected}><option value="">选择版本</option>{page.items.map(item=><option key={String(item.versionId)} value={String(item.versionId)}>{String(item.label)}</option>)}</FormSelect><Action disabled={!offset} onClick={()=>{setOffset(Math.max(0,offset-20));setSelected("");}}>上一页版本</Action><Action disabled={offset+20>=page.total} onClick={()=>{setOffset(offset+20);setSelected("");}}>下一页版本</Action></>}</ReadView>
    {selected&&<MissionVersionForm key={`${selected}:${mission.revision}:${taskRevision}`} context={context} project={project} mission={mission} taskRevision={taskRevision} versionId={selected} saved={()=>{setSelected("");current.reload();versions.reload();}} />}</details>}
  </Section>;
}
function MissionVersionForm({context,project,mission,taskRevision,versionId,saved}:{context:UiMountContext;project:RealProjectView;mission:Mission;taskRevision:number;versionId:string;saved():void}){
  const version=useRead(context,`mission-version-plan:${versionId}`,async signal=>{const raw=record(await releaseCall(context,{action:"release.get",projectId:project.projectId,versionId},signal)),value=record(raw.version);if(value.projectId!==project.projectId||value.versionId!==versionId||!Number.isSafeInteger(value.revision)||!Array.isArray(record(value.plan).features))throw new Error("版本计划身份无效");return value as unknown as ReleaseVersion;});
  const [featureId]=useState(()=>crypto.randomUUID());
  return <ReadView state={version.state} retry={version.reload}>{value=>value.plan.features.some(feature=>feature.tasks.some(task=>task.taskId===mission.missionId))?<p>此任务已在该版本中；到发布跟踪查看或调整其范围。</p>:<CommandForm context={context} principal={project.subject} scope={`${mission.missionId}:include:${versionId}:${value.revision}`} label="确认纳入此版本" onSaved={saved} send={(_form,operationId,signal)=>releaseCall(context,{action:"release.plan",projectId:project.projectId,versionId,operationId,expectedRevision:value.revision,plan:{...value.plan,features:[...value.plan.features,{featureId,title:mission.title,impact:mission.goal,ownerId:mission.ownerId,participantIds:mission.participantIds,tasks:[{taskId:mission.missionId,revision:taskRevision}]}]}},signal)}><p>将任务 {mission.title} 的当前固定修订纳入 {value.plan.label}，保留已有版本范围。</p></CommandForm>}</ReadView>;
}

function MissionPlanningFilter({context,project,value,select}:{context:UiMountContext;project:RealProjectView;value:string;select(value:string):void}){
  const [offset,setOffset]=useState(0);
  const query=useRead(context,`mission-planning-filter:${project.projectId}:${offset}`,async signal=>{const page=record(await releaseCall(context,{action:"release.list",projectId:project.projectId,offset,limit:20},signal));if(!Array.isArray(page.versions)||!Number.isSafeInteger(page.total))throw new Error("版本筛选目录无效");return {items:page.versions.map(record),total:Number(page.total)};});
  return <ReadView state={query.state} retry={query.reload}>{page=><div style={s.row}><label style={s.row}>版本 <FormSelect aria-label="任务列表版本筛选" style={{ width: 220 }} value={value} onChange={select}><option value="">全部任务</option><option value="without-version">未安排版本的任务</option>{page.items.map(item=><option key={String(item.versionId)} value={String(item.versionId)}>{String(item.label)}</option>)}</FormSelect></label>{(offset > 0 || page.total > 20) && <><Action disabled={!offset} onClick={()=>{setOffset(Math.max(0,offset-20));select("");}}>上一页版本</Action><Action disabled={offset+20>=page.total} onClick={()=>{setOffset(offset+20);select("");}}>下一页版本</Action></>}</div>}</ReadView>;
}

function ArrangementDetail({ context, project, taskId, changed }: { context: UiMountContext; project: RealProjectView; taskId: string; changed(): void }) {
  const query = useRead(context, `arrangement-task:${project.projectId}:${taskId}`, async signal => taskRecord(await deliveryCall(context, { action: "delivery.task.get", projectId: project.projectId, taskId }, signal), project.projectId, taskId));
  const versions = useRead(context, `task-versions:${project.projectId}:${taskId}`, async signal => {
    const value = versioned(await releaseCall(context, { action: "release.task-versions", projectId: project.projectId, taskId, offset: 0, limit: 20 }, signal));
    if (!Array.isArray(value.versions) || !Number.isSafeInteger(value.total)) throw new Error("任务版本安排响应无效");
    return { versions: value.versions.map(item => { const v = record(item); if (typeof v.versionId !== "string" || typeof v.label !== "string") throw new Error("任务版本引用无效"); return { versionId: v.versionId, label: v.label }; }), total: value.total as number };
  });
  return <><ReadView state={query.state} retry={query.reload}>{task => <><h2 style={s.h2}>{task.agreement.title}</h2><p>{task.agreement.goal}</p><p>{task.agreement.scope}</p><ol>{task.agreement.acceptanceCriteria.map(item => <li key={item}>{item}</li>)}</ol>
    {(project.canWrite || task.agreement.ownerId === project.subject) && <CommandForm principal={project.subject} context={context} scope={`${project.subject}:${project.projectId}:${taskId}:agreement:${task.agreement.revision}`} label="保存交付安排" onSaved={() => { query.reload(); changed(); }} verify={(operationId, signal) => deliveryCall(context, { action: "operation.get", projectId: project.projectId, operationId }, signal)} send={(data, operationId, signal) => deliveryCall(context, { action: "delivery.agreement.update", projectId: project.projectId, taskId, operationId, expectedRevision: task.agreement.revision, agreement: { title: textField(data, "title"), taskType: task.agreement.taskType, goal: textField(data, "goal"), scope: textField(data, "scope"), acceptanceCriteria: linesField(data, "acceptance"), ownerId: textField(data, "owner"), participantIds: linesField(data, "participants"), confirmerIds: linesField(data, "confirmers"), ...(textField(data, "due") ? { dueAt: new Date(textField(data, "due")).toISOString() } : {}) }, reason: textField(data, "reason") }, signal)}>
      <Field label="任务标题" name="title" value={task.agreement.title} /><Field label="目标" name="goal" value={task.agreement.goal} multiline /><Field label="范围" name="scope" value={task.agreement.scope} multiline /><Field label="交付标准（每行一条）" name="acceptance" value={task.agreement.acceptanceCriteria.join("\n")} multiline /><PeopleField context={context} label="负责人" name="owner" value={task.agreement.ownerId} /><PeopleField context={context} label="参与者" name="participants" value={task.agreement.participantIds.join("\n")} multiple /><PeopleField context={context} label="确认人" name="confirmers" value={task.agreement.confirmerIds.join("\n")} multiple /><Field label="交付时间" name="due" type="datetime-local" required={false} value={task.agreement.dueAt ? localDateTime(task.agreement.dueAt) : ""} /><Field label="调整原因" name="reason" multiline />
    </CommandForm>}</>}</ReadView><ReadView state={versions.state} retry={versions.reload}>{value => <><h3 style={s.h2}>版本安排</h3>{!value.total && <p style={s.note}>尚未安排到版本。</p>}{value.versions.map(version => <p key={version.versionId}><Link onClick={() => context.emitIntent?.({ type: "navigate", tab: "release", objectId: version.versionId })}>{version.label} →</Link></p>)}{value.total > value.versions.length && <p style={s.note}>另有 {value.total - value.versions.length} 项，请在发布跟踪中查看。</p>}<p style={s.note}>在版本计划中调整任务范围；任务与版本各自保留修订。</p></>}</ReadView></>;
}

function MissionRowVersions({context,projectId,missionId}:{context:UiMountContext;projectId:string;missionId:string}){
  const query=useRead(context,`mission-row-versions:${missionId}`,async signal=>{const value=record(await releaseCall(context,{action:"release.task-versions",projectId,taskId:missionId,offset:0,limit:20},signal));if(!Array.isArray(value.versions)||!Number.isSafeInteger(value.total))throw new Error("任务版本投影无效");return {items:value.versions.map(record),total:Number(value.total)};});
  return <ReadView state={query.state} retry={query.reload}>{page=><>{!page.items.length?<span style={s.note}>未安排</span>:page.items.map(item=><div key={String(item.versionId)}><Link onClick={()=>context.emitIntent?.({type:"navigate",tab:"release",objectId:String(item.versionId)})}><MissionExcerpt text={String(item.label)} lines={1} /></Link></div>)}{page.total>page.items.length&&<small>另有 {page.total-page.items.length} 个版本</small>}</>}</ReadView>;
}

export function CreateMission({context,project,saved}:{context:UiMountContext;project:RealProjectView;saved(mission:Mission):void}){
  const [missionId]=useState(()=>crypto.randomUUID());
  return <CommandForm context={context} principal={project.subject} scope={`${project.projectId}:mission-create:${missionId}`} label="确定推进 · 创建任务" send={async(form,operationId,signal)=>{
    const result=await missionCall(context,{action:"mission.create",projectId:project.projectId,missionId,operationId,title:textField(form,"title"),goal:textField(form,"goal"),ownerId:textField(form,"owner"),participantIds:linesField(form,"participants"),sources:[]},signal);committed(result);saved(missionRecord(record(result).result,project.projectId,missionId));return result;
  }}><Field label="任务标题" name="title" /><Field label="任务目标与范围" name="goal" multiline /><PeopleField context={context} label="负责人" name="owner" value={project.subject} /><PeopleField context={context} label="参与者" name="participants" value={project.subject} multiple /><p style={s.note}>有前期讨论时，请从讨论详情采纳固定结论。创建任务不确认交付约定，也无需预选版本。</p></CommandForm>;
}

function MissionRowExecution({context,project,missionId}:{context:UiMountContext;project:RealProjectView;missionId:string}){
  const query=useRead(context,`mission-row-execution:${missionId}`,signal=>missionOverview(context,project.projectId,missionId,project.subject,signal));
  return <ReadView state={query.state} retry={query.reload}>{value=>value.delivery?<>
    <Tag tone={value.delivery.summary.status}>{({"not-started":"尚未开始交付","in-progress":"交付进行中","awaiting-confirmation":"待确认成果","confirmed":"交付已确认"})[value.delivery.summary.status]}</Tag>
    <p style={s.note}>{value.delivery.summary.nodeCounts.confirmed}/{value.delivery.summary.nodeCounts.total} 个节点已确认{value.delivery.nodes?.some(node=>node.status==="waiting"||node.status==="rework") && " · 有待补充节点"}</p>
    {value.delivery.latestProgress && <MissionExcerpt text={value.delivery.latestProgress} muted lines={1} />}
    {!!value.delivery.questions?.length && <MissionExcerpt text={`近期问题：${value.delivery.questions.join("；")}`} muted lines={1} />}
    <Link onClick={()=>context.emitIntent?.({type:"navigate",tab:"delivery",objectId:missionId})}>查看交付 →</Link>
  </>:<span style={s.note}>交付约定待确认</span>}</ReadView>;
}

function missionInputRefs(mission:Mission){
  return mission.sources.filter(ref=>ref.provider==='requirement-intake'&&ref.kind==='input').map(ref=>{if(!ref.scope?.sourceId)throw new Error('任务固定输入缺少来源');return {sourceId:ref.scope.sourceId,inputId:ref.id,digest:ref.digest};});
}
