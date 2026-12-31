// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { assertCurrentProjectInput } from '@icode-teams/plugin-sdk/foundation/workspace';
import { Descriptions, Modal, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { RealProjectView, RealWorkTarget } from "@icode-teams/plugin-sdk/ui/workspace";
import { realProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import { Action, colors, Detail, mountReact, s, Section, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import { ReadView, useRead, ownerCall, record } from "@icode-teams/plugin-sdk/ui/workspace";
import { boundWorkSettings, startBoundWork, startExistingWork, workWaitingMessage, workAvailability, continueWorkCommand, invokeWork, projectJobs, targetJobs, workReadCommand, reviewProjectWorkCommand, type BoundWorkSettings, type OwnedWorkCommand, type RealWorkJob, type RealWorkReply } from "./project-real-work-api.js";

function WorkControls({ context }: { context: UiMountContext }) {
  const project = realProjectView(context.regionInput);
  assertCurrentProjectInput(context, project);
  const target = project.work ?? null;
  const [panel, setPanel] = useState<"all" | "selected" | "new" | null>(null);
  const jobs = useRead(context, `work:${project.projectId}:${JSON.stringify(target)}`, signal => target ? targetJobs(context, target, project.subject, signal) : Promise.resolve([]));
  const [newTarget, setNewTarget] = useState<RealWorkTarget | null>(null);
  const [savedContext,setSavedContext]=useState<RealWorkReply|undefined>();
  const [opened, setOpened] = useState<RealWorkJob | null>(null);
  const [launchJob, setLaunchJob] = useState<RealWorkJob | null>(null);
  const [notice, setNotice] = useState("");
  const currentJobs = jobs.state.status === "ready" ? (jobs.state.value.some(job => job.reported) ? jobs.state.value.filter(job => job.reported) : jobs.state.value) : undefined;
  const primary = () => {
    if (!target || !currentJobs) return;
    setNotice("");
    if (currentJobs.length === 1) setLaunchJob(currentJobs[0]);
    else { if(!currentJobs.length)setNewTarget(target);setPanel(currentJobs.length ? "selected" : "new"); }
  };
  const launched = (job: RealWorkJob, launchMessage?: string) => {
    setPanel(null); setNewTarget(null); setSavedContext(undefined); setLaunchJob(null);
    setNotice(launchMessage || (job.needsCheck ? "启动状态待核对，可在作业列表查看。" : "已请求打开 iCode；通过 CLI 上报进展或结论后会关联会话。"));
    jobs.reload();
  };
  return <div style={{ ...s.row, margin: 0 }}>
    <Action primary disabled={!target || !currentJobs || jobs.state.status === "ready" && jobs.state.refreshing} onClick={primary}>用 Agent 处理</Action>
    <Action disabled={!target} onClick={() => {setNotice("");setSavedContext(undefined);setNewTarget(target);setPanel("new");}}>新建</Action>
    <Action onClick={() => setPanel("all")}>作业列表</Action>
    {notice && <span role="status" style={s.note}>{notice}</span>}
    {jobs.state.status === "failed" || jobs.state.status === "forbidden" || jobs.state.status === "missing" ? <span role="alert" style={{ color: colors.amber }}>{jobs.state.error.message}<Action onClick={jobs.reload}>重新读取</Action></span> : null}
    {panel === "new" && (newTarget ?? target) && <Modal open centered zIndex={1100} title="开始 iCode 工作" footer={null} mask={{ closable: false }} onCancel={() => { setPanel(null); setNewTarget(null); setSavedContext(undefined); }}><NewWork key={JSON.stringify(newTarget ?? target)} context={context} project={project} target={(newTarget ?? target)!} savedContext={savedContext} saved={launched} /></Modal>}
    {panel === "selected" && target && <Modal open centered zIndex={1100} title={`继续处理 · ${target.title}`} footer={null} onCancel={() => setPanel(null)}><ReadView state={jobs.state} retry={jobs.reload}>{items => <JobRows jobs={items} actionLabel="继续此作业" open={job => { setPanel(null); setLaunchJob(job); }} />}</ReadView></Modal>}
    {launchJob && <Modal open centered zIndex={1100} title="开始 iCode 工作" footer={null} mask={{ closable: false }} onCancel={() => setLaunchJob(null)}>{launchJob.reported ? <ReportedSession context={context} job={launchJob} done={message => { setLaunchJob(null); setNotice(message); jobs.reload(); }} /> : <ExistingWork key={`${launchJob.associationId}:${launchJob.requestId}`} context={context} project={project} job={launchJob} saved={launched} newSession={value => { setSavedContext(value); setNewTarget(launchJob.target); setLaunchJob(null); setPanel("new"); }} />}</Modal>}
    {panel === "all" && <Detail viewport modal={false} zIndex={1100} portal title="项目 iCode 作业" onClose={() => setPanel(null)}><ProjectJobs context={context} project={project} open={job => { setPanel(null); setOpened(job); }} /></Detail>}
    {opened && <Detail viewport modal={false} zIndex={1100} portal title={`iCode 作业 · ${opened.target.title}`} onClose={() => { setOpened(null); jobs.reload(); }}>{opened.reported ? <ReportedSession context={context} job={opened} done={message => { setOpened(null); setNotice(message); jobs.reload(); }} /> : <WorkDetail key={`${opened.associationId}:${opened.requestId}`} context={context} project={project} job={opened} changed={jobs.reload} newSession={value => { setSavedContext(value); setNewTarget(opened.target); setOpened(null); setPanel("new"); }} />}</Detail>}
  </div>;
}
function JobRows({ jobs, open, actionLabel = "查看作业" }: { jobs: RealWorkJob[]; open(job: RealWorkJob): void; actionLabel?: string }) {
  return <div style={s.stack}><p style={s.note}>{jobs.length} 项作业 · {jobs.filter(item => item.needsCheck).length} 项待核对。原生会话完成状态未核验。</p>{!jobs.length && <p style={s.note}>暂无已关联作业。</p>}{jobs.map(job => <article key={job.associationId} style={s.panel}><strong>{job.target.title}</strong><p style={s.note}>{job.target.kind === "project-stage" ? "项目阶段作业" : job.target.kind === "mission" ? "任务" : job.target.kind === "discussion" ? "任务讨论" : job.target.kind === "task-node" ? "任务节点" : "发布跟踪"} · {job.needsCheck ? "待核对" : job.reported ? "已通过进展关联" : "启动记录，等待进展上报"}</p><code>{job.requestId}</code><p><Action onClick={() => open(job)}>{actionLabel}</Action></p></article>)}</div>;
}
function ProjectJobs({ context, project, open }: { context: UiMountContext; project: RealProjectView; open(job: RealWorkJob): void }) {
  const query = useRead(context, `project-jobs:${project.projectId}:${project.subject}`, signal => projectJobs(context, project.projectId, project.subject, signal));
  return <ReadView state={query.state} retry={query.reload}>{jobs => <JobRows jobs={jobs} open={open} />}</ReadView>;
}
export function NewWork({ context, project, target, saved, savedContext, onBusyChange }: { context: UiMountContext; project: RealProjectView; target: RealWorkTarget; savedContext?:RealWorkReply; saved(job: RealWorkJob): void; onBusyChange?(busy: boolean): void }) {
  return <BoundNewWork context={context} project={project} target={target} savedContext={savedContext} saved={saved} onBusyChange={onBusyChange} />;
}
function BoundNewWork({context,project,target,saved,original,savedContext,onBusyChange}:{context:UiMountContext;project:RealProjectView;target:RealWorkTarget;original?:RealWorkJob;savedContext?:RealWorkReply;saved(job:RealWorkJob):void;onBusyChange?(busy:boolean):void}){
  const query=useRead(context,`bound-work:${project.subject}:${JSON.stringify(target)}`,signal=>boundWorkSettings(context,target,project.subject,signal));
  return <ReadView state={query.state} retry={query.reload}>{settings=><ConfirmWork key={JSON.stringify(settings)} context={context} project={project} target={target} settings={settings} original={original} savedContext={savedContext} saved={saved} onBusyChange={onBusyChange} />}</ReadView>;
}
function ManualHandoffBlock({ handoff }: { handoff: { message: string; instructions?: string } }) {
  return (
    <div
      role="status"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--ui-space-1)',
        padding: '10px 12px',
        borderRadius: 'var(--ui-radius)',
        background: 'var(--ui-color-surface-sunken)',
        border: '1px solid var(--ui-color-border)',
      }}
    >
      <Typography.Text strong style={{ fontSize: 'var(--ui-font-size-note)' }}>{handoff.message}</Typography.Text>
      {handoff.instructions && (
        <div style={{ padding: '6px 8px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-divider)', overflowX: 'auto' }}>
          <Typography.Text code copyable={{ text: handoff.instructions }} style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {handoff.instructions}
          </Typography.Text>
        </div>
      )}
    </div>
  );
}
function ConfirmWork({context,project,target,settings,saved,original,savedContext,onBusyChange}:{context:UiMountContext;project:RealProjectView;target:RealWorkTarget;settings:BoundWorkSettings;original?:RealWorkJob;savedContext?:RealWorkReply;saved(job:RealWorkJob):void;onBusyChange?(busy:boolean):void}){
  const [request]=useState(()=>({requestId:original?.requestId??crypto.randomUUID(),associationId:original?.associationId??savedContext?.projectWork?.workId??crypto.randomUUID()}));
  const [busy,setBusy]=useState(false),[attempted,setAttempted]=useState(false),[message,setMessage]=useState(""),[manualHandoff,setManualHandoff]=useState<{message:string;instructions?:string}|undefined>();
  const pending=useRef(false),active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const start=async()=>{
    if(pending.current)return;
    pending.current=true;setBusy(true);onBusyChange?.(true);setAttempted(true);setMessage("");setManualHandoff(undefined);
    const controller=new AbortController();active.current=controller;const signal=AbortSignal.any([context.signal,controller.signal]);
    try{
      const reply=await startBoundWork(context,target,project.subject,settings,request.requestId,request.associationId,signal,savedContext);
      if(!signal.aborted){
        if(reply.receipt.handoff?.kind==="manual-required"){
          setManualHandoff(reply.receipt.handoff);
        }
        else if(reply.associationId)saved({target,requestId:request.requestId,associationId:reply.associationId,revision:reply.associationRevision,needsCheck:reply.partial||!reply.receipt.handoff&&reply.receipt.launch!=="confirmed"});
        else setMessage(`启动尚未完成：${reply.receipt.diagnostics.map(item=>item.message).join("；")}。请核对原请求。`);
      }
    }catch(cause){if(!signal.aborted)setMessage(`启动结果待核对：${failureMessage(cause)}。重试会保留同一启动请求。`);}
    finally{pending.current=false;onBusyChange?.(false);if(!signal.aborted)setBusy(false);}
  };
  return <div style={s.stack}>
    <Descriptions size="small" column={1} items={[
      { key: 'directory', label: '工作目录', children: <span style={{ overflowWrap: 'anywhere' }}>{settings.directory.root}</span> },
      { key: 'instance', label: 'iCode', children: settings.instance.name },
      { key: 'role', label: '角色', children: settings.roleLabel },
      { key: 'model', label: '模型', children: settings.modelLabel },
    ]} />
    {manualHandoff && <ManualHandoffBlock handoff={manualHandoff} />}
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Action primary disabled={busy} onClick={()=>void start()}>{busy?"正在启动…":attempted?"重试原启动请求":"开始工作"}</Action></div>
    {message&&<p role="alert">{message}</p>}
  </div>;
}
export function ExistingWork({ context, project, job, saved, newSession, onBusyChange }: { context: UiMountContext; project: RealProjectView; job: RealWorkJob; saved(job: RealWorkJob, message?: string): void; newSession(value: RealWorkReply): void; onBusyChange?(busy: boolean): void }) {
  const query = useRead(context, `launch-existing:${job.associationId}:${job.requestId}`, async signal => {
    const value = await invokeWork(context, workReadCommand(job.target, "get", job), job.target, project.subject, signal);
    return value.receipt.recovery?.status === "missing" && value.associationId ? invokeWork(context, workReadCommand(job.target, "reconcile", job), job.target, project.subject, signal) : value;
  });
  return <ReadView state={query.state} retry={query.reload}>{initial => <ConfirmExistingWork context={context} project={project} job={job} initial={initial} saved={saved} newSession={newSession} onBusyChange={onBusyChange} />}</ReadView>;
}
function ConfirmExistingWork({ context, project, job, initial, saved, newSession, onBusyChange }: { context: UiMountContext; project: RealProjectView; job: RealWorkJob; initial: RealWorkReply; saved(job: RealWorkJob, message?: string): void; newSession(value: RealWorkReply): void; onBusyChange?(busy: boolean): void }) {
  const [value, setValue] = useState(initial), [continuationRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null), pending = useRef(false);
  useEffect(() => () => active.current?.abort(), []);
  const availability = workAvailability(value);
  const start = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); onBusyChange?.(true); setMessage("");
    const controller = new AbortController(); active.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    try {
      const currentJob = { ...job, requestId: value.receipt.requestId, associationId: value.associationId ?? job.associationId, revision: value.associationRevision ?? job.revision };
      const reply = await startExistingWork(context, currentJob, project.subject, value, continuationRequestId, signal);
      if (signal.aborted) return;
      setValue(reply);
      if (!reply.partial && reply.receipt.handoff?.kind !== "manual-required" && (reply.receipt.launch === "confirmed" || reply.receipt.handoff) && reply.associationId) saved({ ...job, requestId: reply.receipt.requestId, associationId: reply.associationId, revision: reply.associationRevision, needsCheck: false }, reply.receipt.handoff?.message);
      else if (reply.receipt.handoff?.kind === "manual-required") setMessage("");
      else setMessage(reply.receipt.recovery?.status === "missing" ? workWaitingMessage(reply) : `启动尚未完成：${reply.diagnostic || reply.receipt.diagnostics.map(item => item.message).join("；") || "请在作业列表查看原因"}`);
    } catch (cause) { if (!signal.aborted) setMessage(`启动结果待核对：${failureMessage(cause)}。重试会保留同一启动请求。`); }
    finally { pending.current = false; onBusyChange?.(false); if (!signal.aborted) setBusy(false); }
  };
  const review = async () => {
    if (pending.current || job.target.kind !== 'project-stage') return;
    pending.current = true; setBusy(true); onBusyChange?.(true); setMessage('');
    const controller = new AbortController(); active.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    try {
      const reply = await invokeWork(context, reviewProjectWorkCommand(job.target, job), job.target, project.subject, signal);
      if (!signal.aborted) { setValue(reply); setMessage(reply.receipt.nativeReview?.status === 'opened' ? '已打开原有未完成会话；准备仍未完成。' : reply.receipt.handoff?.kind === 'manual-required' ? '' : reply.receipt.diagnostics.at(-1)?.message ?? '原会话尚未打开，请核对原请求。'); }
    } catch (cause) { if (!signal.aborted) setMessage(failureMessage(cause)); }
    finally { pending.current = false; onBusyChange?.(false); if (!signal.aborted) setBusy(false); }
  };
  const manualHandoff = value.receipt.handoff?.kind === 'manual-required' ? value.receipt.handoff : undefined;
  return <div style={s.stack}>
    <p>将继续处理「{job.target.title}」，并带入该环节的业务上下文和操作指引。</p>
    <p style={s.note}>沿用已关联的 iCode 会话、工作目录和配置。</p>
    {manualHandoff && <ManualHandoffBlock handoff={manualHandoff} />}
    {!manualHandoff && (availability.canReconcile || value.receipt.recovery?.status === "missing") && !message && <p role="status">{workWaitingMessage(value)}</p>}
    {!manualHandoff && !availability.canStart && !availability.canContinue && !availability.canReconcile && <p role="alert">{value.receipt.diagnostics.map(item => item.message).join("；") || workWaitingMessage(value)}</p>}
    <Action primary disabled={busy || !availability.canStart && !availability.canContinue && !availability.canReconcile} onClick={() => void start()}>{busy ? "正在启动…" : availability.canReconcile ? "重新核对" : availability.canContinue ? "继续工作" : "开始工作"}</Action>
    {job.target.kind === 'project-stage' && value.receipt.native && ['send-unknown', 'attention', 'prepared'].includes(value.receipt.nativePreparation?.stage ?? '') && <Action disabled={busy} onClick={() => void review()}>查看未完成会话</Action>}
    {value.receipt.recovery?.status === "missing" && <Action primary disabled={busy} onClick={() => newSession(value)}>新开 iCode 会话</Action>}
    {message && <p role="alert">{message}</p>}
  </div>;
}
function WorkDetail({ context, project, job, changed, newSession }: { context: UiMountContext; project: RealProjectView; job: RealWorkJob; changed(): void; newSession(value:RealWorkReply): void }) {
  const query = useRead(context, `receipt:${job.associationId}:${job.requestId}`, signal => invokeWork(context, workReadCommand(job.target, "get", job), job.target, project.subject, signal));
  if(job.preparationPending && job.target.kind === "project-stage" && query.state.status !== "ready")return <><p role="status">原作业身份已保存，准备尚待核对。此操作保留原作业和请求；请选择原实例与配置补齐准备。</p><BoundNewWork context={context} project={project} target={job.target} original={job} saved={()=>{query.reload();changed();}} /></>;
  return <ReadView state={query.state} retry={query.reload}>{initial => <WorkReceipt key={`${initial.receipt.requestId}:${initial.work?.revision ?? job.revision ?? ""}`} context={context} project={project} job={job} initial={initial} changed={changed} newSession={newSession} />}</ReadView>;
}
function WorkReceipt({ context, project, job, initial, changed, newSession }: { context: UiMountContext; project: RealProjectView; job: RealWorkJob; initial: RealWorkReply; changed(): void; newSession(value:RealWorkReply): void }) {
  const [value, setValue] = useState(initial), [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [uncertain, setUncertain] = useState(false);
  const active = useRef<AbortController | null>(null), running = useRef(false);
  useEffect(() => () => active.current?.abort(), []);
  const receipt = value.receipt, availability = workAvailability(value);
  const currentJob = { ...job, requestId: receipt.requestId, associationId: value.associationId ?? job.associationId, revision: value.associationRevision ?? job.revision };
  const execute = async (request: OwnedWorkCommand, continuation = false) => {
    if (running.current) return;
    const controller = new AbortController(); active.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    running.current = true; setBusy(true); setMessage("");
    try {
      const result = await invokeWork(context, request, job.target, project.subject, signal);
      if (signal.aborted) return;
      setValue(result); setUncertain(false);
      if (!signal.aborted) { setValue(result); setMessage(result.receipt.recovery?.status === "missing" || workAvailability(result).canReconcile ? workWaitingMessage(result) : continuation ? `继续请求已准备：${result.receipt.requestId}；请核对准备状态，再明确启动。` : "已核对原请求；会话完成、资料读取及采用均未核验。"); changed(); }
    } catch (cause) { if (!signal.aborted) { setUncertain(true); setMessage(`结果待核对：${failureMessage(cause)}。已保留原请求，不会另开会话。`); } }
    finally { running.current = false; if (!signal.aborted) setBusy(false); }
  };
  const blocked = busy || uncertain;
  return <div style={s.stack}><div style={s.between}><h2 style={s.h2}>{job.target.title}</h2><Tag>{receipt.launch === "confirmed" ? "已观察到原生身份" : receipt.launch === "unknown" ? "启动待核对" : receipt.launch === "failed" ? "启动失败" : "尚未启动"}</Tag></div><code style={{ overflowWrap: "anywhere" }}>请求 {receipt.requestId}</code><small style={s.note}>工作 {currentJob.associationId}</small>
    <Section title="准备与启动回执"><p>准备：{receipt.preparation === "ready" ? "就绪" : receipt.preparation === "verification-required" ? "需核验（尚未报告实际 Skill 来源）" : "受阻"}</p><p>终端：{receipt.handoff?.kind === "manual-required" ? "需手动在终端启动" : receipt.handoff?.kind === "terminal-requested" ? "已请求打开；不代表会话启动成功" : "未确认终端请求"}</p><p>会话观察：{receipt.launch === "confirmed" ? "匹配原生身份" : receipt.launch === "unknown" ? "结果未知，请核对原请求" : receipt.launch === "failed" ? "失败" : "尚未观察"}</p><p>业务关联：{receipt.association.status === "saved" ? "已保存" : receipt.association.status === "failed" ? "保存失败" : "等待首次进展上报"}</p><p>恢复检查：{receipt.recovery?.status === "available" ? "原生会话已保存" : receipt.recovery?.status === "missing" ? "原生会话未保存或已删除" : "尚未检查"}</p><p style={s.note}>空会话需发送首条消息后才会保存；会话完成状态未核验。恢复身份不匹配时，不会改绑到其他会话。</p></Section>
    <Section title="工作目录与实例"><p>{receipt.directory?.root ?? "目录尚未核验"}</p><small style={s.note}>{receipt.intent.owner.instanceId} · {receipt.intent.owner.adapterId}</small>{receipt.native && <p style={s.note}>原生会话 {receipt.native.sessionId}</p>}</Section>
    <Section title="业务资料"><p style={{ whiteSpace: "pre-wrap" }}>{receipt.context.summary}</p><p style={s.note}>通过 Skill + CLI 读取当前业务上下文，主动上报进展或结论时关联会话。启动记录不代表已读取或采用资料。</p></Section>
    <Section title="原始配置"><p>角色：{receipt.intent.configuration.role ?? "未选择"} · 模型：{receipt.intent.configuration.model ?? "未选择"}</p><p style={s.note}>继续会话沿用此回执的实例、目录和配置。</p></Section>
    {receipt.skills.length > 0 && <Section title="历史请求的 Skill 准备">{receipt.skills.map((item, index) => <p key={index}>{item.requested.name ?? ("resourceId" in item.requested ? item.requested.resourceId : item.requested.relativePath)} · 获取 {item.acquisition} · 来源发现 {item.discovery} · 实际读取及采用未核验{item.diagnostic ? ` · ${item.diagnostic.message}` : ""}</p>)}</Section>}
    {receipt.handoff && (receipt.handoff.kind === "manual-required" || receipt.handoff.instructions ? <ManualHandoffBlock handoff={receipt.handoff} /> : <p>{receipt.handoff.message}</p>)}{receipt.diagnostics.map((item, index) => <p role="status" key={index} style={{ color: colors.amber }}>{item.code === "session-mismatch" ? "恢复身份不匹配，未关联。" : ""}{item.message}</p>)}{value.diagnostic && <p role="alert">{value.diagnostic}</p>}
    <div style={{ ...s.row, flexWrap: "wrap" }}><Action onClick={() => {
      const target = job.target;
      context.emitIntent?.(target.kind === "project-stage" ? {type:"navigate",tab:target.selection.stage === "content" ? "content" : target.selection.stage === "release" ? "release" : target.selection.stage === "delivery" ? "delivery" : "management",objectId:target.selection.stage === "inputs" ? "inputs" : target.selection.stage === "versions" ? "missions" : "discussions"} : target.kind === "mission" ? { type: "navigate", tab: "management", objectId: `mission:${target.missionId}` } : target.kind === "discussion" ? { type: "navigate", tab: "management", objectId: `discussion:${target.discussionId}` } : target.kind === "task-node" ? { type: "navigate", tab: "delivery", objectId: target.taskId, nodeId: target.nodeId } : { type: "navigate", tab: "release", objectId: target.versionId, releaseId: target.releaseId, featureId: target.featureId });
    }}>回到业务对象</Action><Action disabled={busy} onClick={() => void execute(workReadCommand(job.target, "get", currentJob))}>重新读取原回执</Action>
      <Action disabled={busy} onClick={() => void execute(workReadCommand(job.target, "reconcile", currentJob))}>核对原请求与会话</Action>
      {availability.canStart && <Action primary disabled={blocked} onClick={() => void execute(workReadCommand(job.target, "start", currentJob))}>{availability.requiresVerification ? "带需核验状态启动" : "启动此作业"}</Action>}
      {availability.canContinue && <Action primary disabled={blocked} onClick={() => { try { void execute(continueWorkCommand(job.target, crypto.randomUUID(), currentJob, value), true); } catch (cause) { setMessage(failureMessage(cause)); } }}>继续原会话</Action>}
      <Action disabled={busy} onClick={()=>newSession(value)}>根据已保存业务上下文新开会话继续</Action>
    </div>{(availability.canReconcile || value.receipt.recovery?.status === "missing") && !message && <p style={s.note}>{workWaitingMessage(value)}</p>}{message && <p role="status">{message}</p>}
  </div>;
}
export function mountRealWorkControls(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <WorkControls key={JSON.stringify(context.regionInput)} context={context} />, { surface: "inherit" }); }


export function ReportedSession({ context, job, done, onBusyChange }: { context: UiMountContext; job: RealWorkJob; done(message: string): void; onBusyChange?(busy: boolean): void }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const resume = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); onBusyChange?.(true); setMessage(""); setFailed(false);
    try {
      const reply = record(await ownerCall(context, "agent-management", { action: "work.session.resume", projectId: job.target.projectId, associationId: job.associationId, requestId }, context.signal, { timeoutMs: 300_000 }));
      if (reply.status === "resumed") done("原会话已加载。");
      else if (reply.status === "already-open") {
        if (typeof reply.message !== "string" || !reply.message) throw new Error("缺少原终端切换回执");
        done(reply.message);
      }
      else if (reply.status === "manual-required") {
        const msg = typeof reply.message === "string" && reply.message ? reply.message : "当前环境无法自动打开终端，请手动执行以下命令恢复会话。";
        setMessage(typeof reply.instructions === "string" && reply.instructions ? `${msg}\n${reply.instructions}` : msg);
      }
      else if (reply.status === "failed") {
        setFailed(true); setMessage(`无法继续工作：${typeof reply.message === "string" ? reply.message : "启动失败，未返回原因"}`);
        setRequestId(crypto.randomUUID());
      } else setMessage("尚未确认原会话加载。请查看原窗口；不会重复启动。");
    } catch (error) { setMessage(`无法继续 iCode 工作：${failureMessage(error)}`); }
    finally { pending.current = false; onBusyChange?.(false); setBusy(false); }
  };
  return <div style={s.stack}><p>将继续处理「{job.target.title}」，使用上次上报进展的 iCode 会话。</p><p style={s.note}>最近上报：{job.reported?.reportedAt}</p><Action primary disabled={busy} onClick={() => void resume()}>{busy ? "正在检查原会话…" : failed ? "重试" : "继续工作"}</Action>{message && <p role="alert">{message}</p>}</div>;
}
