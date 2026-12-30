// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { DeliveryArtifact, InputReference, TaskNodeRef, ResourceVersion, AdoptionRecord, TaskNodeDefinition } from "../../../contracts/contract.js";
import type { CollaborationIntakeCommand } from "@icode-teams/plugin-sdk/foundation/intake-collaboration";
import { Action, Link, s, Section } from "@icode-teams/plugin-sdk/ui/workspace";
import { contextIdentity, ownerCall, ReadView, record, useRead } from "@icode-teams/plugin-sdk/ui/workspace";
import { FormSelect } from "@icode-teams/plugin-sdk/ui/workspace";
import { checkedDeliveryArtifactReference, checkedResourceVersion } from "../../../contracts/commands.js";
import { missionCall, missionPage, missionResource, missionResourceBody } from "./project-real-mission-api.js";
import { deliveryCall } from "./project-real-client.js";

export async function fetchDeliveryArtifactContent(
  context: UiMountContext,
  scope: TaskNodeRef,
  artifact: DeliveryArtifact,
  signal: AbortSignal,
): Promise<{ kind: "reference"; location: string } | { kind: "upload"; bytes: Uint8Array; contentType: string }> {
  const value = record(await deliveryCall(context, { action: "artifact.get", ...scope, artifactId: artifact.artifactId }, signal));
  if (record(value.artifact).artifactId !== artifact.artifactId) throw new Error("成果附件身份不匹配");
  if (artifact.kind === "reference") {
    const resolved = record(value.resolved);
    if (typeof resolved.location !== "string" || new URL(resolved.location).protocol !== "https:") throw new Error("固定代码成果位置无效");
    return { kind: "reference", location: resolved.location };
  }
  const reference = checkedDeliveryArtifactReference(value.contentReference);
  if (reference.projectId !== scope.projectId || reference.taskId !== scope.taskId || reference.nodeId !== scope.nodeId || reference.artifactId !== artifact.artifactId) throw new Error("成果附件内容引用不匹配");
  if (!context.observation) throw new Error("客户端观测能力不可用");
  const response = await context.observation.tracedFetch("project.artifact.download", "/api/business/team-collaboration-server/content", {
    method: "POST",
    headers: { "content-type": "application/json", "x-icode-expected-identity": JSON.stringify(contextIdentity(context)) },
    body: JSON.stringify({ reference }),
    signal,
  });
  if (!response.ok) { await response.body?.cancel(); throw withDiagnosticId(new Error(`附件下载失败（${response.status}）`), response); }
  const length = Number(response.headers.get("content-length")), expected = response.headers.get("x-icode-content-sha256");
  if (length !== artifact.sizeBytes || expected !== artifact.digest || !response.body) { await response.body?.cancel(); throw new Error("附件下载回执与固定上传记录不匹配"); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > length) throw new Error("附件字节数超出固定上传记录"); chunks.push(part.value); } } finally { await reader.cancel(); reader.releaseLock(); }
  signal.throwIfAborted();
  if (size !== artifact.sizeBytes) throw new Error("附件大小与固定上传记录不匹配");
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== artifact.digest) throw new Error("附件内容与固定上传摘要不匹配");
  signal.throwIfAborted();
  return { kind: "upload", bytes, contentType: artifact.contentType };
}

export function ArtifactAccess({ context, scope, artifact }: { context: UiMountContext; scope: TaskNodeRef; artifact: DeliveryArtifact }) {
  const [state, setState] = useState<{ busy: boolean; error?: string; download?: string; location?: string }>({ busy: false });
  const [controller] = useState(() => new AbortController());
  useEffect(() => () => controller.abort(), [controller]);
  useEffect(() => () => { if (state.download) URL.revokeObjectURL(state.download); }, [state.download]);
  const open = async () => {
    if (state.busy) return;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    setState({ busy: true });
    try {
      const fetched = await fetchDeliveryArtifactContent(context, scope, artifact, signal);
      if (signal.aborted) return;
      if (fetched.kind === "reference") {
        setState({ busy: false, location: fetched.location });
        return;
      }
      setState({ busy: false, download: URL.createObjectURL(new Blob([fetched.bytes as Uint8Array<ArrayBuffer>], { type: fetched.contentType })) });
    } catch (cause) { if (!signal.aborted) setState({ busy: false, error: failureMessage(cause) }); }
  };
  const incomplete = artifact.kind === "upload" && artifact.state !== "uploaded";
  return <article style={s.stack}><strong>{artifact.name}</strong>
    {incomplete ? <p style={s.note}>上传未完成，暂不可下载。</p> : <>
      <Action disabled={state.busy} onClick={() => void open()}>{state.busy ? "正在取得成果…" : artifact.kind === "reference" ? "读取固定成果入口" : "准备下载"}</Action>
      {state.download && <a href={state.download} download={artifact.name}>下载 {artifact.name}</a>}
      {state.location && <a href={state.location} target="_blank" rel="noreferrer">打开固定代码成果 ↗</a>}
    </>}{state.error && <p role="alert">{state.error}</p>}
  </article>;
}
export function InputMaterial({ context, scope, input }: { context: UiMountContext; scope: { projectId: string; taskId: string }; input: InputReference }) {
  const [open, setOpen] = useState(false);
  return <div style={s.stack}><Link onClick={() => setOpen(!open)}>{input.provider === "requirement-intake" ? "查看原始输入与背景" : input.provider === "team-collaboration" && input.kind === "resource-version" ? `读取固定资料 v${input.revision}` : input.provider === "team-collaboration" && input.kind === "result" ? "查看上游成果与结论" : `来源 ${input.kind}`} {open ? "⌃" : "→"}</Link>
    {open && (input.provider === "requirement-intake" && input.kind === "input" && input.scope?.sourceId
      ? <SourceMaterial context={context} projectId={scope.projectId} input={input} />
      : input.provider === "team-collaboration" && input.kind === "result"
        ? <ResultMaterial context={context} scope={scope} input={input} />
        : input.provider === "team-collaboration" && input.kind === "resource-version" ? <ResourceMaterial context={context} projectId={scope.projectId} missionId={scope.taskId} resource={checkedResourceVersion({ resourceId: input.id, version: Number(input.revision), digest: input.digest })} />
        : <p style={s.note}>此来源类型尚不支持内容预览。{input.kind} · {input.id} · {input.revision}</p>)}
  </div>;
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

function SourceMaterial({ context, projectId, input }: { context: UiMountContext; projectId: string; input: InputReference }) {
  const hasIntakeRegion = useRegionPresent(context, "task.intake", true);
  const query = useRead(context, `source:${projectId}:${input.id}:${input.digest}:${hasIntakeRegion ? "enabled" : "disabled"}`, async signal => {
    if (!hasIntakeRegion) return null;
    const command: CollaborationIntakeCommand = { contractVersion: 1, projectId, action: "collaboration.input.get", input: { sourceId: input.scope!.sourceId, inputId: input.id, digest: input.digest } };
    const value = record(await ownerCall(context, "requirement-intake", command, signal));
    if (value.projectId !== projectId || value.externalVersion !== input.revision || typeof value.title !== "string" || typeof value.text !== "string" || record(value.ref).digest !== input.digest) throw new Error("原始输入版本或内容身份不匹配");
    return { title: value.title, text: value.text };
  });
  if (!hasIntakeRegion) return <p style={s.note}>来源插件未启用，无法查看原始输入详情。</p>;
  return <ReadView state={query.state} retry={query.reload}>{value => value && <Section title={value.title}><p style={{ whiteSpace: "pre-wrap" }}>{value.text}</p></Section>}</ReadView>;
}
function ResultMaterial({ context, scope, input }: { context: UiMountContext; scope: { projectId: string; taskId: string }; input: InputReference }) {
  const query = useRead(context, `upstream:${scope.taskId}:${input.id}:${input.revision}`, async signal => {
    const value = record(record(await deliveryCall(context, { action: "result.get", ...scope, resultId: input.id }, signal)).result);
    if (value.resultId !== input.id || String(value.version) !== input.revision) throw new Error("上游成果版本不匹配");
    const draft = record(value.draft);
    if (typeof draft.summary !== "string" || !Array.isArray(value.confirmations)) throw new Error("上游成果内容无效");
    return { resources: draft.resources === undefined ? {} : record(draft.resources), summary: draft.summary, confirmations: value.confirmations.map(item => { const confirmation = record(item); if (typeof confirmation.comment !== "string") throw new Error("上游确认结论无效"); return confirmation.comment; }) };
  });
  return <ReadView state={query.state} retry={query.reload}>{value => <Section title={`上游成果 v${input.revision}`}><p>{value.summary}</p><NamedResources context={context} projectId={scope.projectId} missionId={scope.taskId} resources={Object.fromEntries(Object.entries(value.resources).map(([name, ref]) => [name, checkedResourceVersion(ref)]))} />{value.confirmations.map((comment, index) => <p key={index} style={s.note}>{comment}</p>)}</Section>}</ReadView>;
}

function ResourceMaterial({ context, projectId, missionId, resource }: { context: UiMountContext; projectId: string; missionId: string; resource: ResourceVersion }) {
  const query = useRead(context, `fixed-material:${missionId}:${JSON.stringify(resource)}`, signal => missionResourceBody(context, projectId, missionId, resource, signal));
  return <ReadView state={query.state} retry={query.reload}>{body => <Section title={`固定资料 v${resource.version}`}><code style={{ overflowWrap: "anywhere" }}>{resource.digest}</code><p>{body.summary}</p>{body.sections.map(section => <Section key={section.id} title={section.title}><p style={{ whiteSpace: "pre-wrap" }}>{section.content}</p></Section>)}<p style={s.note}>正文已返回；采用及批准以对应记录为准。{body.complete ? "全部章节已返回。" : `未返回：${body.notReturned.join("、")}`}</p></Section>}</ReadView>;
}
export function NamedResources({ context, projectId, missionId, resources }: { context: UiMountContext; projectId: string; missionId: string; resources: Record<string, ResourceVersion> }) {
  const [opened, setOpened] = useState<string | null>(null);
  return <div style={s.stack}>{Object.entries(resources).map(([name, resource]) => <div key={name}><Link onClick={() => setOpened(opened === name ? null : name)}>{name} · 固定 v{resource.version} →</Link>{opened === name && <ResourceMaterial context={context} projectId={projectId} missionId={missionId} resource={resource} />}</div>)}</div>;
}
export function RequiredMaterials({ context, scope, adoptions }: { context: UiMountContext; scope: TaskNodeRef; adoptions: AdoptionRecord[] }) {
  const [adoptionId, setAdoption] = useState(adoptions.at(-1)?.adoptionId ?? ""), [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const query = useRead(context, `required:${scope.taskId}:${scope.nodeId}:${adoptionId}:${cursors.at(-1) ?? ""}`, async signal => {
    const raw = record(await missionCall(context, { action: "mission.required", projectId: scope.projectId, missionId: scope.taskId, nodeId: scope.nodeId, ...(adoptionId ? { adoptionId } : {}), limit: 20, ...(cursors.at(-1) ? { cursor: cursors.at(-1) } : {}) }, signal));
    if (raw.adoption !== "not-changed" || (adoptionId && raw.adoptionId !== adoptionId) || typeof raw.basisDigest !== "string") throw new Error("必读资料依据不匹配");
    return { ...missionPage(raw, item => { const entry = record(item); const input = record(entry.input); if (typeof input.provider !== "string" || typeof input.kind !== "string" || typeof input.id !== "string" || typeof input.revision !== "string" || typeof input.digest !== "string") throw new Error("必读资料引用无效"); return { input: input as unknown as InputReference, resources: Object.fromEntries(Object.entries(entry.resources === undefined ? {} : record(entry.resources)).map(([name, ref]) => [name, checkedResourceVersion(ref)])) }; }), basisDigest: raw.basisDigest };
  });
  return <div style={s.stack}><label>必读依据<FormSelect value={adoptionId} onChange={value => { setAdoption(value); setCursors([undefined]); }}><option value="">当前提议（未采用）</option>{adoptions.map(item => <option key={item.adoptionId} value={item.adoptionId}>本人已采用 · {item.createdAt}</option>)}</FormSelect></label><ReadView state={query.state} retry={query.reload}>{page => <><p style={s.note}>读取不会改变采用记录；目录更新不会替换这里的固定依据。</p>{page.items.map((item, index) => <div key={index}><InputMaterial context={context} scope={scope} input={item.input} /><NamedResources context={context} projectId={scope.projectId} missionId={scope.taskId} resources={item.resources} /></div>)}{!page.items.length && <p style={s.note}>此依据没有必读输入。</p>}<div style={s.row}><Action disabled={cursors.length === 1} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</Action><Action disabled={!page.nextCursor} onClick={() => { if (page.nextCursor) { if (cursors.includes(page.nextCursor)) throw new Error("必读资料游标未推进"); setCursors([...cursors, page.nextCursor]); } }}>下一页</Action></div></>}</ReadView></div>;
}
export function ResourceOutputs(props: { context: UiMountContext; scope: TaskNodeRef; definition: TaskNodeDefinition }) {
  return Object.keys(props.definition.outputResources ?? {}).length ? <ResourceOutputChoices {...props} /> : null;
}
function ResourceOutputChoices({ context, scope, definition }: { context: UiMountContext; scope: TaskNodeRef; definition: TaskNodeDefinition }) {
  const query = useRead(context, `resource-output-options:${scope.taskId}`, async signal => {
    const items = [], cursors = new Set<string>(); let cursor: string | undefined;
    do {
      const page = missionPage(await missionCall(context, { action: "mission.resources", projectId: scope.projectId, missionId: scope.taskId, limit: 100, ...(cursor ? { cursor } : {}) }, signal), raw => missionResource(raw, scope.taskId));
      items.push(...page.items); cursor = page.nextCursor ?? undefined;
      if (cursor) { if (cursors.has(cursor)) throw new Error("资料游标未推进"); cursors.add(cursor); }
    } while (cursor);
    return items;
  });
  return <ReadView state={query.state} retry={query.reload}>{items => <Section title="命名资料产出"><p style={s.note}>显式选择固定草稿版本随本次成果提交；不自动提交目录中的更新。</p>{Object.entries(definition.outputResources ?? {}).map(([name, output]) => <label key={name}>{name}{output.required ? "（必需）" : ""}<FormSelect name={`resource:${name}`} defaultValue="" style={s.select}><option value="">选择确切资料版本</option>{items.filter(item => item.type.provider === output.type.provider && item.type.kind === output.type.kind && item.type.id === output.type.id && item.type.version === output.type.version && item.type.digest === output.type.digest).map(item => <option key={item.resourceId} value={JSON.stringify(item.draft)}>{item.title} · 草稿 v{item.draft.version}</option>)}</FormSelect></label>)}</Section>}</ReadView>;
}
