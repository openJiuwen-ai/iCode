// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, ConfigProvider, Input } from "antd";
import type { UiMountContext } from "../../../../../framework/client/ui/src/contracts/ui.js";
import { Action, colors, s } from "./components.js";
import { bindRequestIdentity, committed, contextIdentity, definiteWriteRejection, KnownWriteFailure, ownerCall, record, replayPending } from "./remote.js";
import { captureWrite, clearPending, isPendingWriteActive, listPending, readPending, UnsentWriteError, type PendingWrite } from "./pending-writes.js";

export function Field({ label, name, value = "", multiline, required = true, type = "text" }: {
  label: string; name: string; value?: string; multiline?: boolean; required?: boolean; type?: string;
}) {
  return <label style={{ ...s.stack, gap: 4 }}>{label}{multiline
    ? <Input.TextArea aria-label={label} name={name} defaultValue={value} required={required} rows={3} />
    : <Input aria-label={label} name={name} defaultValue={value} required={required} type={type} />}</label>;
}
export const textField = (data: FormData, name: string) => String(data.get(name) ?? "").trim();
export function choiceField<const T extends string>(data: FormData, name: string, choices: readonly T[]): T {
  const value = textField(data, name);
  if (!choices.includes(value as T)) throw new Error(`请选择有效的${name}`);
  return value as T;
}
export const linesField = (data: FormData, name: string) => textField(data, name).split(/\r?\n/).map(value => value.trim()).filter(Boolean);
export function localDateTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) throw new Error("业务时间格式无效");
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
const dirtyForms = new WeakMap<UiMountContext, Set<symbol>>();
function markDirty(context: UiMountContext, form: symbol, dirty: boolean) {
  let forms = dirtyForms.get(context);
  if (!forms) { forms = new Set(); dirtyForms.set(context, forms); }
  if (dirty) forms.add(form); else forms.delete(form);
  context.setDirty(forms.size > 0);
}

interface CommandFormProps {
  context: UiMountContext; principal: string; scope: string; label: string; canSubmit?: boolean; buttonType?: "primary" | "default" | "text" | "link"; buttonSize?: "small" | "middle" | "large"; danger?: boolean; children: ReactNode; actions?: ReactNode;
  send(data: FormData, operationId: string, signal: AbortSignal): Promise<unknown>;
  onSaved?(result?: unknown): void; verifyLabel?: string; verify?(operationId: string, signal: AbortSignal, original: PendingWrite): Promise<unknown>;
}
export function CommandForm(props: CommandFormProps) {
  const identity = contextIdentity(props.context);
  if (identity.subject !== props.principal) throw new Error("表单主体与请求身份不匹配");
  const scope = JSON.stringify([identity.subject, identity.serviceBindingId, props.scope]);
  return <BoundCommandForm key={scope} {...props} scope={scope} />;
}
function BoundCommandForm({ context, principal, scope, label, canSubmit = true, buttonType = "primary", buttonSize, danger = false, children, actions, send, onSaved, verify, verifyLabel }: CommandFormProps) {
  const { componentDisabled } = ConfigProvider.useConfig();
  const [state, setState] = useState<{ status: "idle" | "pending" | "saved" | "rejected" | "unknown"; message?: string; operationId?: string }>(() => {
    const previous = readPending(localStorage, scope);
    if (previous && previous.principal !== principal) throw new Error("待核对操作不属于当前账号");
    return previous ? { status: "unknown", operationId: previous.operationId, message: "原写入结果待核对。" } : { status: "idle" };
  });
  const abort = useRef<AbortController | null>(null);
  const identity = useRef(Symbol("project-form"));
  const activeScope = useRef(scope);
  const running = useRef(false);
  useLayoutEffect(() => { activeScope.current = scope; return () => abort.current?.abort(); }, [scope]);
  useEffect(() => {
    const changed = () => {
      if (state.status !== "unknown") return;
      try { if (!readPending(localStorage, scope)) setState({ status: "idle", message: "原操作已处理，请重新读取业务内容。" }); }
      catch (cause) { setState(previous => ({ ...previous, message: `待核对操作读取失败：${failureMessage(cause)}` })); }
    };
    window.addEventListener("project-pending-writes-changed", changed);
    return () => window.removeEventListener("project-pending-writes-changed", changed);
  }, [scope, state.status]);
  useEffect(() => () => { abort.current?.abort(); markDirty(context, identity.current, false); }, [context]);
  const run = async (data?: FormData, replay = false) => {
    if (running.current) return;
    const operationId = data ? crypto.randomUUID() : state.operationId;
    if (!operationId || (data && (state.status === "pending" || state.status === "unknown"))) return;
    running.current = true;
    const controller = new AbortController(); abort.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    const originalScope = scope;
    const capture = data ? captureWrite(signal, localStorage, principal, scope, operationId, contextIdentity(context)) : null;
    setState({ status: "pending", operationId });
    try {
      let savedResult: unknown;
      if (data) { savedResult = await send(data, operationId, signal); committed(savedResult); }
      else {
        const previous = readPending(localStorage, scope);
        if (!previous || previous.principal !== principal || previous.operationId !== operationId) throw new Error("原始写入命令不可用");
        if (!previous.requestIdentity || JSON.stringify(previous.requestIdentity) !== JSON.stringify(contextIdentity(context))) throw new Error("account-request-identity-changed：请切回原账号及业务绑定核对");
        bindRequestIdentity(signal, previous.requestIdentity);
        if (replay) { savedResult = await replayPending(context, previous, signal); committed(savedResult); }
        else if (verify) { savedResult = await verify(operationId, signal, previous); committed(savedResult); }
        else throw new Error("此业务未提供操作核对入口");
      }
      clearPending(localStorage, scope, operationId);
      if (signal.aborted || activeScope.current !== originalScope) return;
      setState({ status: "saved", operationId, message: "已保存。" }); markDirty(context, identity.current, false); onSaved?.(savedResult);
    } catch (cause) {
      if (signal.aborted || activeScope.current !== originalScope) return;
      try {
        const captured = data ? capture?.current() : readPending(localStorage, scope);
        const known = cause instanceof UnsentWriteError || !captured || cause instanceof KnownWriteFailure ||
          !!data && definiteWriteRejection(cause);
        if (known && captured && !(cause instanceof UnsentWriteError)) clearPending(localStorage, scope, operationId);
        setState({ status: known ? "rejected" : "unknown", operationId, message: `${!captured ? "尚未发送写入。" : ""}${failureMessage(cause)}` });
      } catch (storageError) { setState({ status: "unknown", operationId, message: `原操作待核对；记录访问失败：${failureMessage(storageError)}` }); }
    } finally { capture?.dispose(); running.current = false; }
  };
  const hasChildren = children !== null && children !== undefined && children !== false;
  return <form style={hasChildren ? s.stack : { display: "inline-flex", flexDirection: "column", gap: "var(--ui-space-1)", margin: 0 }} onClickCapture={() => markDirty(context, identity.current, true)} onChange={() => markDirty(context, identity.current, true)} onSubmit={event => { event.preventDefault(); void run(new FormData(event.currentTarget)); }}>
    {hasChildren && <ConfigProvider componentDisabled={componentDisabled || state.status === "pending" || state.status === "unknown"}><fieldset disabled={state.status === "pending" || state.status === "unknown"} style={{ ...s.stack, border: 0, padding: 0, margin: 0 }}>{children}</fieldset></ConfigProvider>}
    {actions
      ? <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>{actions}<Button type={buttonType} size={buttonSize} danger={danger} htmlType="submit" disabled={!canSubmit || state.status === "pending" || state.status === "unknown"}>{state.status === "pending" ? "正在处理…" : label}</Button></div>
      : <Button type={buttonType} size={buttonSize} danger={danger} htmlType="submit" disabled={!canSubmit || state.status === "pending" || state.status === "unknown"} style={{ alignSelf: "start" }}>{state.status === "pending" ? "正在处理…" : label}</Button>}
    {state.message && <p role={state.status === "saved" ? "status" : "alert"} style={{ margin: 0, color: state.status === "saved" ? colors.green : colors.amber }}>{state.message}</p>}
    {state.status === "unknown" && <div style={s.stack}>
      <p style={s.note}>结果尚未确认，已保留原操作；请先核对，避免重复写入。</p>
      <code>{state.operationId}</code>
      <div style={{ ...s.row, margin: 0 }}>{verify && <Action onClick={() => void run()}>{verifyLabel ?? "核对原操作"}</Action>}<Action onClick={() => void run(undefined, true)}>显式重试原写入</Action></div>
    </div>}
  </form>;
}

export function PendingWrites({ context, principal, projectId }: { context: UiMountContext; principal: string; projectId?: string | null }) {
  const [revision, setRevision] = useState(0), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const identity = contextIdentity(context);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), [context]);
  useEffect(() => { const update = () => setRevision(value => value + 1); window.addEventListener("project-pending-writes-changed", update); return () => window.removeEventListener("project-pending-writes-changed", update); }, []);
  let entries: PendingWrite[];
  try { entries = listPending(localStorage, principal, projectId, identity.serviceBindingId).filter(entry => {
    const intent = JSON.parse(entry.body) as { teamId?: string };
    return (!intent.teamId || intent.teamId === context.teamId) && !isPendingWriteActive(entry);
  }); }
  catch (cause) { return <p role="alert">待核对操作读取失败：{failureMessage(cause)}</p>; }
  const replay = async (entry: PendingWrite) => {
    if (busy) return;
    const controller = new AbortController(); active.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    setBusy(true);
    try {
      const saved = readPending(localStorage, entry.scope);
      if (!saved || saved.operationId !== entry.operationId || saved.body !== entry.body || !saved.requestIdentity || JSON.stringify(saved.requestIdentity) !== JSON.stringify(identity)) throw new Error("原请求或原业务绑定身份不匹配");
      bindRequestIdentity(signal, saved.requestIdentity);
      committed(await replayPending(context, saved, signal));
      clearPending(localStorage, saved.scope, saved.operationId);
      if (!signal.aborted) setMessage("原请求已返回，请重新读取业务内容核对结果。");
    } catch (cause) { if (!signal.aborted) setMessage(`已保留原操作：${failureMessage(cause)}`); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  const canAbandon = (entry: PendingWrite) => {
    const command = JSON.parse(entry.body) as Record<string, unknown>;
    return entry.componentId === "team-collaboration" && command.action === "project.launch.start" && typeof command.projectId === "string" && typeof command.workId === "string" && command.requestId === entry.operationId;
  };
  const abandon = async (entry: PendingWrite) => {
    if (busy) return;
    const controller = new AbortController(); active.current = controller;
    const signal = AbortSignal.any([context.signal, controller.signal]);
    setBusy(true);
    try {
      const saved = readPending(localStorage, entry.scope);
      if (!saved || saved.operationId !== entry.operationId || saved.body !== entry.body || !saved.requestIdentity || JSON.stringify(saved.requestIdentity) !== JSON.stringify(identity) || !canAbandon(saved)) throw new Error("原请求或原业务绑定身份不匹配");
      const command = JSON.parse(saved.body) as Record<string, unknown>;
      bindRequestIdentity(signal, saved.requestIdentity);
      const result = record(await ownerCall(context, saved.componentId, { action: "project.launch.abandon", projectId: command.projectId, workId: command.workId, requestId: command.requestId }, signal));
      const receipt = record(result.receipt), work = record(result.projectWork);
      if (result.state !== "observed" || receipt.requestId !== saved.operationId || receipt.launch !== "failed" || work.workId !== command.workId || !Array.isArray(work.attempts) || !work.attempts.some((item: unknown) => { const attempt = record(item); return attempt.requestId === saved.operationId && attempt.launch === "failed"; })) throw new Error("终结结果尚未完整记录，请再次核对");
      clearPending(localStorage, saved.scope, saved.operationId);
      if (!signal.aborted) setMessage("已结束尚未启动的原请求；没有创建或打开会话。");
    } catch (cause) { if (!signal.aborted) setMessage(`已保留原操作：${failureMessage(cause)}`); }
    finally { if (!signal.aborted) setBusy(false); }
  };
  return entries.length || message ? <section aria-label="待核对写入" style={{ ...s.panel, margin: "var(--ui-space-3)", color: colors.amber }} data-revision={revision}>
    <details>
      <summary style={{ cursor: "pointer" }}>{entries.length ? `有 ${entries.length} 项操作结果待核对 · 查看详情` : "操作核对结果 · 查看详情"}</summary>
      <p style={s.note}>以下保留的是原始请求，不是项目作业或业务完成记录。重试会重放同一写入。</p>
      {entries.map(entry => <div key={entry.operationId} style={s.stack}><code>{entry.operationId}</code><small>固定于原账号及业务绑定；结果待核对。</small><details><summary>查看原始请求</summary><pre style={{ overflowX: "auto" }}>{JSON.stringify(JSON.parse(entry.body), null, 2)}</pre></details>{canAbandon(entry) && <Action onClick={() => void abandon(entry)} disabled={busy}>结束尚未启动的原请求</Action>}<Action onClick={() => void replay(entry)} disabled={busy}>显式重试原写入</Action></div>)}
      {message && <p role="status">{message}</p>}
    </details>
  </section> : null;
}
