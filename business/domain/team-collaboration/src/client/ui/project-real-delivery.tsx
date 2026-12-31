// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Checkbox, Collapse, Typography } from "antd";
import { FormSelect } from "@icode-teams/plugin-sdk/ui/workspace";
import { PeopleField, PeopleNames } from "./project-real-people.js";
import { useState } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { DeliveryTask, TaskContext, DeliveryJson, ResultDraft } from "../../../contracts/contract.js";
import type { RealProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import { colors, PublishWorkSelection, s, Section, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import { choiceField, CommandForm, Field, linesField, textField } from "@icode-teams/plugin-sdk/ui/workspace";
import { ProjectRequestError, ReadView, record, useRead } from "@icode-teams/plugin-sdk/ui/workspace";
import { deliveryCall, deliveryNodeOverview, taskContext, taskList, taskRecord, taskStatus } from "./project-real-client.js";
import { RealDeliveryGraph } from "./project-real-graph.js";
import { MissionLink } from "./project-real-mission.js";
import { ResourceOutputs, RequiredMaterials, NamedResources } from "./project-real-materials.js";
import { resourceOutputs } from "./project-real-mission-api.js";
import { ArtifactAccess, InputMaterial } from "./project-real-materials.js";

export function RealDelivery({ context, project }: { context: UiMountContext; project: RealProjectView }) {
  const tasks = useRead(context, `tasks:${project.subject}:${project.projectId}`, signal => taskList(context, project.projectId, signal));
  const [selectedTaskId, setTaskId] = useState(context.objectId ?? "");
  return <ReadView state={tasks.state} retry={tasks.reload}>{items => {
    const taskId = selectedTaskId || items[0]?.taskId;
    return <div style={{ display: "flex", minHeight: 750, minWidth: 0 }}>
    <aside style={{ width: 190, flexShrink: 0, background: colors.soft, borderRight: `1px solid ${colors.line}`, padding: "var(--ui-space-3)" }}><h2 style={s.h2}>任务列表</h2>
      {!items.length && <p style={s.note}>暂无交付任务。</p>}
      {items.map(item => <Button htmlType="button" key={item.taskId} title={item.title} aria-pressed={taskId === item.taskId} onClick={() => { setTaskId(item.taskId); context.emitIntent?.({ type: "navigate", tab: "delivery", objectId: item.taskId }); }} style={{ ...s.panel, width: "100%", height: "auto", display: "block", marginTop: 8, textAlign: "left", whiteSpace: "normal", overflowWrap: "anywhere", lineHeight: 1.55, cursor: "pointer", color: colors.ink, background: taskId === item.taskId ? colors.tint : "transparent" }}><strong style={{ display: "block" }}>{item.title}</strong><p style={s.note}>{taskStatus[item.status]}</p><small>{item.nodeCounts.confirmed}/{item.nodeCounts.total} 个节点已确认</small></Button>)}
    </aside>
    {taskId ? <TaskDetail key={taskId} context={context} project={project} taskId={taskId} status={items.find(item=>item.taskId===taskId)?.status} changed={tasks.reload} /> : <main style={{...s.pad,flex:1}}><h2 style={s.h2}>暂无交付任务</h2><p style={s.note}>在任务管理中采纳任务并确认交付约定后，即可在这里推进交付。</p></main>}
  </div>}}</ReadView>;
}
function TaskDetail({ context, project, taskId, status, changed }: { context: UiMountContext; project: RealProjectView; taskId: string; status?: string; changed(): void }) {
  const task = useRead(context, `task:${project.projectId}:${taskId}`, async signal => taskRecord(await deliveryCall(context, { action: "delivery.task.get", projectId: project.projectId, taskId }, signal), project.projectId, taskId));
  const [nodeId, setNodeId] = useState(project.location?.nodeId ?? "");
  const [collapsed, setCollapsed] = useState(false);
  return <ReadView state={task.state} retry={task.reload}>{value => {
    if (nodeId && !value.workflow.nodes.some(node => node.nodeId === nodeId)) throw new Error("所选任务节点不存在");
    const selected = nodeId;
    const refresh = () => { task.reload(); changed(); };
    return <>{!selected && <PublishWorkSelection context={context} clearOnUnmount target={{kind:"mission",projectId:project.projectId,missionId:taskId,title:value.agreement.title,intent:value.agreement.goal}} />}<main style={{ ...s.stack, flex: 1, minWidth: 0, margin: 0, padding: "var(--ui-block-padding-y) 20px" }}>
      <RealDeliveryGraph context={context} task={value} selected={selected} onSelect={id => { setNodeId(id); context.emitIntent?.({ type: "navigate", tab: "delivery", objectId: taskId, nodeId: id }); }} status={status} collapsed={collapsed} onToggleContext={() => setCollapsed(!collapsed)} />
      {selected ? <NodeDetail key={`${taskId}:${selected}`} context={context} project={project} task={value} nodeId={selected} changed={refresh} /> : <p style={s.note}>请选择具体节点；也可在 iCode 中处理任务整体。</p>}
    </main>{!collapsed && <aside style={{ ...s.stack, width: 340, flexShrink: 0, padding: "var(--ui-space-3)", borderLeft: `1px solid ${colors.line}` }}>
      <h2 style={s.h2}>任务详情</h2><MissionLink context={context} project={project} missionId={taskId} /><p style={s.note}>负责人 <PeopleNames context={context} ids={[value.agreement.ownerId]} /></p><Section title="任务目标"><p>{value.agreement.goal}</p></Section><Section title="范围"><p>{value.agreement.scope}</p></Section><Section title="来源与背景">{!value.inputs.length && <p style={s.note}>未关联原始来源。</p>}{value.inputs.map(input => <InputMaterial key={`${input.provider}:${input.id}:${input.revision}`} context={context} scope={{ projectId: project.projectId, taskId }} input={input} />)}</Section><Section title="交付标准"><ol>{value.agreement.acceptanceCriteria.map(item => <li key={item}>{item}</li>)}</ol></Section>
      {(project.canWrite || value.agreement.ownerId === project.subject) && <details><summary>协作流编排</summary>{value.workflow.source && <CommandForm principal={project.subject} context={context} scope={`${project.subject}:${taskId}:workflow:${value.workflow.revision}`} label="保存流程修订" onSaved={refresh} verify={(operationId, signal) => deliveryCall(context, { action: "operation.get", projectId: project.projectId, operationId }, signal)} send={(data, operationId, signal) => deliveryCall(context, { action: "delivery.workflow.edit", projectId: project.projectId, taskId, operationId, expectedRevision: value.workflow.revision, source: textField(data, "source"), reason: textField(data, "reason") }, signal)}><Field label="流程定义" name="source" value={value.workflow.source.text} multiline /><Field label="修订原因" name="reason" multiline /></CommandForm>}</details>}
    </aside>}</>;
  }}</ReadView>;
}
function outputFields(form: FormData, definition: TaskContext["definition"]): ResultDraft["fields"] {
  const result: ResultDraft["fields"] = {};
  for (const [name, kind] of Object.entries(definition.outputFields ?? {})) {
    const value = textField(form, `output:${name}`);
    if (!value && !definition.requiredOutputFields.includes(name)) continue;
    try {
      const parsed: DeliveryJson = kind === "string" ? value : kind === "boolean" ? form.get(`output:${name}`) === "on" : kind === "number" ? Number(value) : JSON.parse(value) as DeliveryJson;
      if (kind === "number" && !Number.isFinite(parsed) || kind === "array" && !Array.isArray(parsed) || kind === "object" && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) throw new Error();
      result[name] = parsed;
    } catch { throw new ProjectRequestError(`产出字段「${name}」不符合 ${kind} 类型`, 400); }
  }
  return result;
}
function NodeDetail({ context, project, task, nodeId, changed }: { context: UiMountContext; project: RealProjectView; task: DeliveryTask; nodeId: string; changed(): void }) {
  const [panels, setPanels] = useState<string[]>([]);
  const [assigning, setAssigning] = useState(false);
  const scope = { projectId: project.projectId, taskId: task.taskId, nodeId };
  const query = useRead(context, `node:${project.subject}:${task.taskId}:${nodeId}:${task.revision}`, async signal => {
    const initial = taskContext(await deliveryCall(context, { action: "context.get", ...scope }, signal), project.projectId, task.taskId, nodeId);
    const adopted = initial.adoptions.filter(item => item.actorId === project.subject).at(-1);
    if (!adopted) return { context: initial, comparedAdoptionId: undefined };
    const compared = taskContext(await deliveryCall(context, { action: "context.get", ...scope, priorBasis: adopted.basis }, signal), project.projectId, task.taskId, nodeId);
    return { context: compared, comparedAdoptionId: adopted.adoptionId };
  });
  return <ReadView state={query.state} retry={query.reload}>{data => {
    const value = data.context;
    const refresh = () => { query.reload(); changed(); };
    const allowed = (action: string) => value.allowedActions.includes(action);
    const verify = (operationId: string, signal: AbortSignal) => deliveryCall(context, { action: "operation.get", projectId: project.projectId, operationId }, signal);
    const ownAdoptions = value.adoptions.filter(item => item.actorId === project.subject);
    const adoptionRevision = ownAdoptions.at(-1)?.revision ?? 0;
    const adoptionScope = `${project.subject}:${task.taskId}:${nodeId}:adopt:${adoptionRevision}:${JSON.stringify(value.currentBasis)}`;
    const openPanel = (key: string) => setPanels(previous => [...new Set([...previous, key])]);
    return <section aria-label="节点工作概览" style={{ ...s.stack, gap: 16, borderTop: `1px solid ${colors.line}`, paddingTop: "var(--ui-space-3)" }}>
      <PublishWorkSelection context={context} clearOnUnmount target={{ kind: "task-node", projectId: project.projectId, taskId: task.taskId, nodeId, title: `${task.agreement.title} · ${value.definition.title}` }} />
      <div style={{ ...s.between, flexWrap: "wrap" }}><div style={s.row}><h2 style={s.h2}>{value.definition.title}</h2><Tag tone={taskStatus[value.node.status]}>{taskStatus[value.node.status]}</Tag></div><Button size="small" onClick={refresh}>刷新进展</Button></div>
      <div><p style={{ ...s.note, marginTop: 0 }}>{value.definition.purpose}</p><p style={{ ...s.note, marginBottom: 0 }}>负责人 <PeopleNames context={context} ids={value.node.participantIds} /> · 确认人 <PeopleNames context={context} ids={value.node.confirmerIds} /></p></div>
      {(project.canWrite || task.agreement.ownerId === project.subject) && <section style={{ ...s.panel, padding: 12 }}>
        <div style={s.between}><strong style={s.h2}>任务分配</strong><Button size="small" title="只调整本节点的任务负责人与确认人，其他节点保持原安排" onClick={() => setAssigning(!assigning)}>{assigning ? "收起" : "分配任务"}</Button></div>
        {assigning && <CommandForm key={`${value.node.revision}:${value.node.participantIds.join(",")}:${value.node.confirmerIds.join(",")}`} principal={project.subject} context={context} scope={`${project.subject}:${task.taskId}:${nodeId}:assign:${value.node.revision}`} label="保存任务分配" onSaved={refresh} verify={verify} send={(data, operationId, signal) => deliveryCall(context, { action: "delivery.node.assign", ...scope, operationId, expectedRevision: value.node.revision, participantIds: linesField(data, "participants"), confirmerIds: linesField(data, "confirmers") }, signal)}>
          <PeopleField context={context} label="任务负责人" name="participants" value={value.node.participantIds.join("\n")} multiple />
          <PeopleField context={context} label="任务确认人" name="confirmers" value={value.node.confirmerIds.join("\n")} multiple />
        </CommandForm>}
      </section>}
      <NodeOverview context={context} value={value} openPanel={openPanel} />
      {value.allowedActions.includes("result.confirm") && value.node.status === "awaiting-confirmation" && <div style={{ ...s.between, flexWrap: "wrap", color: colors.amber }}><span>本环节成果等待你确认。</span><Button size="small" onClick={() => openPanel("results")}>查看并确认</Button></div>}
      {value.missingInputs.length > 0 && <p style={{ ...s.note, color: colors.amber }}>尚缺输入：{value.missingInputs.map(id => { const upstream = task.workflow.nodes.find(node => `upstream:${node.nodeId}` === id); return upstream ? `${upstream.title}的已确认成果` : id; }).join("、")}</p>}
      {value.basisChanges.length > 0 && <p style={{ ...s.note, color: colors.amber }}>输入或约定有变化，请展开「节点要求与输入」核对。</p>}
      <Collapse activeKey={panels} onChange={keys => setPanels(typeof keys === "string" ? [keys] : keys)} style={{ background: colors.bg, borderColor: colors.line }} items={[
        { key: "materials", label: "节点要求与输入", extra: <span style={s.note}>{value.inputs.length} 项输入</span>, children: <div style={{ ...s.stack, gap: 16 }}>
      <Section title="本环节要求"><ul style={{ margin: 0, paddingLeft: 20 }}>{value.definition.instructions.map((instruction, index) => <li key={index}>{instruction}</li>)}</ul></Section>
      <Section title="输入资料与参考"><p style={s.note}>约定修订 {value.currentBasis.agreementRevision} · 流程修订 {value.currentBasis.workflowRevision}</p>
        {data.comparedAdoptionId && <p style={s.note}>与本人采用记录 {data.comparedAdoptionId} 比较：{value.basisChanges.length ? value.basisChanges.join("、") : "当前依据一致"}</p>}
        <RequiredMaterials key={`${task.taskId}:${nodeId}:${adoptionRevision}`} context={context} scope={scope} adoptions={ownAdoptions} />
        {allowed("inputs.adopt") && <CommandForm principal={project.subject} key={adoptionScope} context={context} scope={adoptionScope} label="采用当前输入与约定" onSaved={refresh} verify={verify} send={(_data, operationId, signal) => deliveryCall(context, { action: "inputs.adopt", ...scope, operationId, expectedRevision: adoptionRevision, basis: value.currentBasis }, signal)}><p style={s.note}>只记录本人的本次采用，保留既有采用历史。</p></CommandForm>}
      </Section>
      <Section title="输出要求"><p style={s.note}>提交本环节结论及以下内容，由确认人核对。</p><ul style={{ margin: 0, paddingLeft: 20 }}>{value.definition.requiredOutputFields.map(name => <li key={name}>{outputLabel(name)}</li>)}{Object.entries(value.definition.outputResources ?? {}).map(([name, output]) => <li key={`resource:${name}`}>{name}{output.required ? "（必需资料）" : "（选填资料）"}</li>)}</ul></Section>
      {task.workflow.edges.filter(edge => edge.from === nodeId || edge.to === nodeId).length > 0 && <Section title="流转条件"><ul style={{ margin: 0, paddingLeft: 20 }}>{task.workflow.edges.filter(edge => edge.from === nodeId || edge.to === nodeId).map(edge => <li key={edge.id}>{task.workflow.nodes.find(node => node.nodeId === edge.from)?.title} → {task.workflow.nodes.find(node => node.nodeId === edge.to)?.title}：{edge.label}</li>)}</ul></Section>}
      </div> },
        { key: "history", label: "协作记录", extra: <span style={s.note}>{value.contributions.length} 条</span>, children: <div style={{ ...s.stack, gap: 16 }}>
      {!value.contributions.length && <p style={s.note}>尚无协作记录。</p>}{value.contributions.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(item => <article key={item.contributionId} style={{ borderBottom: `1px solid ${colors.line}`, paddingBottom: 12 }}><div style={s.between}><strong>{item.kind === "question" ? "提出问题" : "工作进展"}</strong><small style={s.note}><PeopleNames context={context} ids={[item.actorId]} /> · {new Date(item.createdAt).toLocaleString()}</small></div><p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.text}</p></article>)}
      {(allowed("progress.add") || allowed("question.add")) && !!ownAdoptions.length && <details><summary>记录进展或问题</summary><CommandForm principal={project.subject} context={context} scope={`${project.subject}:${task.taskId}:${nodeId}:progress`} label="保存协作记录" onSaved={refresh} verify={verify} send={(data, operationId, signal) => deliveryCall(context, { action: choiceField(data, "kind", ["question", "progress"]) === "question" ? "question.add" : "progress.add", ...scope, operationId, adoptionId: textField(data, "adoption"), text: textField(data, "text"), resultIds: [] }, signal)}>
        <AdoptionPicker value={value} subject={project.subject} /><label>记录类型 <FormSelect name="kind" style={s.select}><option value="progress">进展</option><option value="question">问题</option></FormSelect></label><Field label="内容" name="text" multiline />
      </CommandForm></details>}
      </div> },
        { key: "results", label: "成果与确认", extra: <span style={s.note}>{value.results.length} 次提交 · {value.artifacts.length} 个附件</span>, children: <div style={{ ...s.stack, gap: 16 }}>
      <Section title="成果附件">{!value.artifacts.length && <p style={s.note}>尚无成果附件。</p>}{value.artifacts.map(artifact => <ArtifactAccess key={artifact.artifactId} context={context} scope={scope} artifact={artifact} />)}</Section>
      {allowed("artifact.reference") && <details><summary>关联代码成果</summary><CommandForm principal={project.subject} context={context} scope={`${project.subject}:${task.taskId}:${nodeId}:reference`} label="关联固定代码成果" onSaved={refresh} verify={verify} send={async (data, operationId, signal) => {
        const resolved = record(await deliveryCall(context, { action: "artifact.reference.resolve", projectId: project.projectId, kind: choiceField(data, "kind", ["pull-request", "commit"]), id: textField(data, "reference") }, signal));
        const reference = record(resolved.reference);
        if (typeof reference.digest !== "string" || typeof reference.id !== "string" || typeof reference.version !== "string" || typeof reference.provider !== "string" || typeof reference.kind !== "string") throw new Error("代码成果引用响应无效");
        return deliveryCall(context, { action: "artifact.reference", ...scope, operationId, reference: { provider: reference.provider, kind: reference.kind, id: reference.id, version: reference.version, digest: reference.digest } }, signal);
      }}><label>成果类型 <FormSelect name="kind" style={s.select}><option value="commit">Commit</option><option value="pull-request">Pull Request</option></FormSelect></label><Field label="Commit 完整标识或 PR 编号" name="reference" /></CommandForm></details>}
      <Section title="提交与确认">{!value.results.length && <p style={s.note}>尚未提交成果。</p>}{value.results.toSorted((a, b) => b.version - a.version).map(result => <article key={result.resultId} style={s.panel}>
        <div style={s.between}><h3 style={s.h2}>成果 v{result.version}{result.resultId !== value.node.currentResultId ? " · 历史版本" : !["confirmed", "awaiting-confirmation"].includes(value.node.status) ? " · 上次提交" : ""}</h3><Tag tone={taskStatus[result.status]}>{taskStatus[result.status]}</Tag></div><p>{result.draft.summary}</p><NamedResources context={context} projectId={project.projectId} missionId={task.taskId} resources={result.draft.resources ?? {}} />
        {Object.entries(result.draft.fields).map(([field, content]) => <p key={field}><strong>{outputLabel(field)}：</strong>{typeof content === "string" ? content : JSON.stringify(content)}</p>)}
        {result.draft.remainingIssues.length > 0 && <p style={{ color: colors.amber }}>遗留问题：{result.draft.remainingIssues.join("；")}</p>}
        {result.confirmations.map(confirmation => <p key={confirmation.confirmationId} style={s.note}><PeopleNames context={context} ids={[confirmation.actorId]} /> · {confirmation.outcome === "confirmed" ? "已确认" : "要求补充"}：{confirmation.comment}</p>)}
        {result.resultId === value.node.currentResultId && value.node.status === "awaiting-confirmation" && result.status === "submitted" && (allowed("result.confirm") || allowed("result.request-changes")) && <CommandForm principal={project.subject} context={context} scope={`${project.subject}:${task.taskId}:${nodeId}:${result.resultId}:${result.revision}:confirm`} label="保存确认结论" onSaved={refresh} verify={verify} send={(data, operationId, signal) => deliveryCall(context, { action: choiceField(data, "decision", ["changes", "confirmed"]) === "changes" ? "result.request-changes" : "result.confirm", ...scope, operationId, expectedRevision: value.node.revision, resultId: result.resultId, resultVersion: result.version, expectedResultRevision: result.revision, comment: textField(data, "comment") }, signal)}><label>确认结论 <FormSelect name="decision" style={s.select}><option value="confirmed">确认通过</option><option value="changes">要求补充</option></FormSelect></label><Field label="确认依据或补充要求" name="comment" multiline /></CommandForm>}
      </article>)}</Section>
      {allowed("result.submit") && ownAdoptions.length > 0 && <details><summary>提交新的成果版本</summary><CommandForm principal={project.subject} key={`submit:${value.node.revision}`} context={context} scope={`${project.subject}:${task.taskId}:${nodeId}:submit:${value.node.revision}`} label="校验并提交成果" onSaved={refresh} verify={verify} send={async (data, operationId, signal) => {
        const draft: ResultDraft = { summary: textField(data, "summary"), fields: outputFields(data, value.definition), artifactIds: data.getAll("artifact").map(String), remainingIssues: linesField(data, "issues"), resources: resourceOutputs(data, value.definition) };
        const adoptionId = textField(data, "adoption"), validation = record(await deliveryCall(context, { action: "result.validate", ...scope, adoptionId, draft }, signal));
        if (validation.submittable !== true) throw new ProjectRequestError(`成果暂不能提交：${JSON.stringify(validation.diagnostics)}`, 422);
        return deliveryCall(context, { action: "result.submit", ...scope, operationId, expectedRevision: value.node.revision, adoptionId, draft }, signal);
      }}><AdoptionPicker value={value} subject={project.subject} /><Field label="成果摘要" name="summary" multiline />
        {Object.entries(value.definition.outputFields ?? {}).map(([name, kind]) => kind === "boolean" ? <Checkbox key={name} name={`output:${name}`}  > {outputLabel(name)}</Checkbox> : <Field key={name} label={`${outputLabel(name)}${kind === "object" || kind === "array" ? "（结构化内容）" : ""}`} name={`output:${name}`} multiline={kind !== "number"} type={kind === "number" ? "number" : "text"} required={value.definition.requiredOutputFields.includes(name)} />)}
        <ResourceOutputs context={context} scope={scope} definition={value.definition} />
        {value.artifacts.filter(item => item.kind === "reference" || item.state === "uploaded").map(item => <Checkbox key={item.artifactId} name="artifact" value={item.artifactId}  > {item.name}</Checkbox>)}
        <Field label="遗留问题（每行一条）" name="issues" multiline required={false} />
      </CommandForm></details>}
      </div> },
      ]} />
    </section>;
  }}</ReadView>;
}
function outputLabel(name: string) { return ({ summary: "结论摘要", evidence: "验证依据" } as Record<string, string>)[name] ?? name; }
function NodeOverview({ context, value, openPanel }: { context: UiMountContext; value: TaskContext; openPanel(key: string): void }) {
  const { result, progress, question, conclusionStatus } = deliveryNodeOverview(value);
  const summaryStyle = { margin: "8px 0", color: colors.ink, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: "inherit", lineHeight: 1.6 } as const;
  const feedback = result?.confirmations.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  return <>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 12 }}>
      <section aria-label="最新进展" style={{ ...s.panel, padding: 14 }}><div style={s.between}><h3 style={s.h2}>最新进展</h3><Button type="link" size="small" onClick={() => openPanel("history")}>全部记录</Button></div>
        {progress ? <><Typography.Paragraph ellipsis={{ rows: 3, expandable: true, symbol: "展开" }} style={summaryStyle}>{progress.text}</Typography.Paragraph><small style={s.note}><PeopleNames context={context} ids={[progress.actorId]} /> · {new Date(progress.createdAt).toLocaleString()}</small></> : <p style={s.note}>尚未记录进展。</p>}
      </section>
      <section aria-label="当前结论" style={{ ...s.panel, padding: 14, background: colors.soft }}><div style={s.between}><h3 style={s.h2}>当前结论</h3><Tag tone={conclusionStatus}>{conclusionStatus}</Tag></div>
        {result ? <>{conclusionStatus === "待更新" && <p style={{ ...s.note, color: colors.amber }}>以下为上次成果，本环节仍需更新。</p>}<Typography.Paragraph ellipsis={{ rows: 3, expandable: true, symbol: "展开" }} style={summaryStyle}>{result.draft.summary}</Typography.Paragraph><Button type="link" size="small" style={{ padding: 0 }} onClick={() => openPanel("results")}>查看成果与确认</Button></> : <p style={s.note}>尚未提交本环节结论。</p>}
      </section>
    </div>
    {(question || result?.draft.remainingIssues.length || feedback?.outcome === "changes-requested") && <div style={{ borderLeft: `3px solid ${colors.amber}`, paddingLeft: 12 }}>
      {feedback?.outcome === "changes-requested" && <><strong style={s.h2}>需补充</strong><Typography.Paragraph ellipsis={{ rows: 2, expandable: true, symbol: "展开" }} style={summaryStyle}>{feedback.comment}</Typography.Paragraph></>}
      {!!result?.draft.remainingIssues.length && <><strong style={s.h2}>成果中的遗留问题</strong><Typography.Paragraph ellipsis={{ rows: 2, expandable: true, symbol: "展开" }} style={summaryStyle}>{result.draft.remainingIssues.join("；")}</Typography.Paragraph></>}
      {question && <><div style={s.between}><strong style={s.h2}>最近提出的问题</strong><small style={s.note}>{new Date(question.createdAt).toLocaleString()}</small></div><Typography.Paragraph ellipsis={{ rows: 2, expandable: true, symbol: "展开" }} style={summaryStyle}>{question.text}</Typography.Paragraph></>}
    </div>}
  </>;
}
function AdoptionPicker({ value, subject }: { value: TaskContext; subject: string }) {
  return <label style={s.stack}>采用记录<FormSelect name="adoption" required style={s.select} defaultValue=""><option value="" disabled>选择本人采用的依据</option>{value.adoptions.filter(item => item.actorId === subject).map(item => <option key={item.adoptionId} value={item.adoptionId}>{item.createdAt} · 约定{item.basis.agreementRevision}/流程{item.basis.workflowRevision}</option>)}</FormSelect></label>;
}
