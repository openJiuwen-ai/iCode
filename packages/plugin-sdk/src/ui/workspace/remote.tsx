// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ConfigProvider, Tooltip } from "antd";
import type { UiMountContext } from "../../../../../framework/client/ui/src/contracts/ui.js";
import { classifyBusinessFailure } from "../../../../../framework/shared/plugin-contracts/calls.js";
import { Action, s } from "./components.js";
import { checkedUiIdentity, isRecord, type UiRequestIdentity } from "./contract.js";
import { beforeOwnerDispatch, type PendingWrite } from "./pending-writes.js";

export class ProjectRequestError extends Error {
  constructor(message: string, readonly status: number, readonly guarded = false, readonly code?: string) { super(message); }
}
export class KnownWriteFailure extends ProjectRequestError {}
export function definiteWriteRejection(cause: unknown) {
  return cause instanceof KnownWriteFailure || cause instanceof ProjectRequestError && !cause.guarded && [400, 401, 403, 404, 409, 413, 415, 422].includes(cause.status);
}
const requestIdentities = new WeakMap<AbortSignal, UiRequestIdentity>();
export function bindRequestIdentity(signal: AbortSignal, value: UiRequestIdentity) {
  const identity = checkedUiIdentity(value), previous = requestIdentities.get(signal);
  if (previous && JSON.stringify(previous) !== JSON.stringify(identity)) throw new Error("account-request-identity-changed");
  requestIdentities.set(signal, identity);
}
export function contextIdentity(context: UiMountContext): UiRequestIdentity {
  return checkedUiIdentity(record(context.regionInput).requestIdentity);
}
export async function readRequestIdentity(context: UiMountContext, signal: AbortSignal): Promise<UiRequestIdentity> {
  if (!context.observation) throw new Error("客户端观测能力不可用");
  const { response, value } = await context.observation.tracedJson<unknown>("project.ui.request-identity", "/api/bundles/account-access/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "request-identity" }), signal: AbortSignal.any([context.signal, signal]) });
  const envelope = record(value);
  if (!response.ok) {
    const status = typeof envelope.status === "number" && Number.isSafeInteger(envelope.status) && envelope.status >= 400 && envelope.status < 600 ? envelope.status : response.status;
    const code = typeof envelope.code === "string" && envelope.code ? envelope.code : undefined;
    throw withDiagnosticId(new ProjectRequestError(typeof envelope.error === "string" ? envelope.error : "无法取得当前请求身份", status, false, code), response);
  }
  return checkedUiIdentity(envelope.result);
}
export function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("业务响应格式无效");
  return value;
}
export function versioned(value: unknown): Record<string, unknown> {
  const result = record(value);
  if (result.contractVersion !== 1) throw new Error("业务合同版本不受支持");
  return result;
}
export async function ownerCall<C>(
  context: UiMountContext, componentId: string, command: C, signal: AbortSignal,
  options: { timeoutMs?: number; cancelOnDisconnect?: boolean } = {},
): Promise<unknown> {
  if (!context.observation) throw new Error("客户端观测能力不可用");
  signal.throwIfAborted(); context.signal.throwIfAborted();
  const fromSignal = requestIdentities.get(signal);
  const fromContext = isRecord(context.regionInput) && context.regionInput.requestIdentity !== undefined ? checkedUiIdentity(context.regionInput.requestIdentity) : undefined;
  if (fromSignal && fromContext && JSON.stringify(fromSignal) !== JSON.stringify(fromContext)) throw new Error("account-request-identity-changed");
  const identity = fromSignal ?? fromContext;
  if (!identity) throw new Error("缺少已固定的业务绑定身份，尚未发送请求");
  const body = JSON.stringify(command);
  beforeOwnerDispatch(signal, componentId, body, identity);
  const budget: Record<string, string> = options.timeoutMs === undefined ? {} : { "x-icode-business-call-timeout-ms": String(options.timeoutMs) };
  const headers: Record<string, string> = { "content-type": "application/json", "x-icode-expected-identity": JSON.stringify(identity), ...budget };
  if (options.cancelOnDisconnect) headers["x-icode-cancel-on-disconnect"] = "1";
  const { response, value } = await context.observation.tracedJson<unknown>(
    "project.ui.owner-call", `/api/bundles/${encodeURIComponent(componentId)}/call-bound`, {
      method: "POST", headers,
      body, signal: AbortSignal.any([context.signal, signal]),
    },
  );
  const envelope = record(value);
  if (!response.ok) {
    const status = typeof envelope.status === "number" && Number.isSafeInteger(envelope.status) && envelope.status >= 400 && envelope.status < 600 ? envelope.status : response.status;
    const code = typeof envelope.code === "string" && envelope.code ? envelope.code : undefined;
    throw withDiagnosticId(new ProjectRequestError(
      typeof envelope.error === "string" ? envelope.error : `业务请求失败（${status}）`, status, true, code,
    ), response);
  }
  if (!Object.hasOwn(envelope, "result")) throw withDiagnosticId(new Error("业务响应缺少结果"), response);
  return envelope.result;
}
export async function replayPending(context: UiMountContext, entry: PendingWrite, signal: AbortSignal) {
  const current = contextIdentity(context);
  if (!entry.requestIdentity || entry.principal !== current.subject || JSON.stringify(entry.requestIdentity) !== JSON.stringify(current)) throw new Error("account-request-identity-changed");
  bindRequestIdentity(signal, entry.requestIdentity);
  return ownerCall(context, entry.componentId, JSON.parse(entry.body), signal);
}
export type ReadState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; refreshing?: boolean }
  | { status: "offline" | "auth" | "forbidden" | "missing" | "failed"; error: Error };

export async function settleRead<T>(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, value: (result: T) => void, failed: (cause: unknown) => void) {
  try { const result = await load(signal); if (!signal.aborted) value(result); }
  catch (cause) { if (!signal.aborted) failed(cause); }
}

export function useRead<T>(context: UiMountContext, queryKey: string, load: (signal: AbortSignal) => Promise<T>) {
  const partition = isRecord(context.regionInput) && context.regionInput.requestIdentity !== undefined ? checkedUiIdentity(context.regionInput.requestIdentity) : undefined;
  const key = JSON.stringify([partition?.subject, partition?.serviceBindingId, queryKey]);
  const loader = useRef(load);
  useEffect(() => { loader.current = load; }, [load]);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; revision: number; state: ReadState<T> }>({ key, revision, state: { status: "loading" } });
  useEffect(() => {
    const abort = new AbortController();
    const signal = AbortSignal.any([context.signal, abort.signal]);
    setResult(previous => ({ key, revision, state: previous.key === key && previous.state.status === "ready" ? { ...previous.state, refreshing: true } : { status: "loading" } }));
    void settleRead(loader.current, signal, value => {
      if (!signal.aborted) setResult({ key, revision, state: { status: "ready", value } });
    }, cause => {
      if (signal.aborted) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      const failure = classifyBusinessFailure(error);
      const status: Extract<ReadState<T>, { error: Error }>["status"] =
        failure.kind === "offline" ? "offline"
        : failure.kind === "auth" ? "auth"
        : failure.kind === "forbidden" ? "forbidden"
        : failure.kind === "not-found" ? "missing"
        : "failed";
      setResult({ key, revision, state: { status, error } });
    });
    return () => abort.abort();
  }, [context.signal, key, revision]);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  return {
    state: result.key !== key ? { status: "loading" } as ReadState<T>
      : result.revision !== revision && result.state.status === "ready" ? { ...result.state, refreshing: true } : result.state,
    reload,
  };
}
export function ReadView<T>({ state, retry, compact = false, children }: {
  state: ReadState<T>; retry(): void; compact?: boolean; children(value: T): ReactNode;
}) {
  const { componentDisabled } = ConfigProvider.useConfig();
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const errorMessage = state.status === "loading" || state.status === "ready" ? null : `${state.status}:${state.error.message}`;
  useEffect(() => { if (errorMessage === null) setDismissedError(null) }, [errorMessage]);
  if (state.status === "ready") return <div aria-busy={state.refreshing || undefined} style={{ display: "contents" }}><ConfigProvider componentDisabled={componentDisabled || state.refreshing === true}><fieldset disabled={state.refreshing} style={{ display: "contents", border: 0, padding: 0, margin: 0 }}>{children(state.value)}</fieldset></ConfigProvider></div>;
  if (state.status === "loading") return <p role="status" style={{ ...s.note, margin: compact ? "4px 10px" : 0 }}>正在读取…</p>;
  if (dismissedError === errorMessage) return <p role="status" style={{ ...s.note, margin: compact ? "4px 10px" : 0, color: state.status === "offline" ? "var(--ui-color-warning)" : "var(--ui-color-danger)" }}>{state.status === "offline" ? "云端暂不可达。" : "内容读取失败，已关闭提示。"}<Action onClick={retry}>重新读取</Action></p>;
  const isOffline = state.status === "offline";
  const lead = isOffline ? "云端服务暂不可达。"
    : state.status === "auth" ? "登录状态已失效，请重新登录。"
    : state.status === "forbidden" ? "当前账号无权访问此内容。"
    : state.status === "missing" ? "内容不存在或已移除。"
    : "读取失败。";
  return <div role="alert" data-read-state={state.status} style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: compact ? 6 : 10, padding: compact ? "8px 10px" : "14px 18px", borderRadius: compact ? 6 : "var(--ui-radius-card)", border: compact ? 0 : `1px solid ${isOffline ? "var(--ui-color-warning-soft)" : "var(--ui-color-danger-soft)"}`, background: compact ? "var(--ui-color-surface-sunken)" : "var(--ui-color-surface)", minWidth: 0 }}>
    <button type="button" aria-label="关闭提示" onClick={() => setDismissedError(errorMessage)} style={{ position: "absolute", top: compact ? 2 : 6, right: compact ? 2 : 6, width: 22, height: 22, padding: 0, border: 0, borderRadius: "var(--ui-radius)", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 14, lineHeight: 1, opacity: 0.6, transition: "opacity .15s ease, background-color .15s ease" }} onMouseEnter={event => { event.currentTarget.style.opacity = "1"; event.currentTarget.style.background = "var(--ui-color-fill)" }} onMouseLeave={event => { event.currentTarget.style.opacity = "0.6"; event.currentTarget.style.background = "transparent" }}>×</button>
    {isOffline
      ? <Tooltip title={failureMessage(state.error)}><p style={{ margin: 0, fontSize: compact ? 12 : 13, lineHeight: 1.5, color: "var(--ui-color-warning)", overflowWrap: "anywhere", paddingRight: 22 }}>{failureMessage(state.error, compact ? "云端暂不可达" : `${lead} 请恢复网络后重试。`)}</p></Tooltip>
      : <p style={{ margin: 0, fontSize: compact ? 12 : 13, lineHeight: 1.5, color: "var(--ui-color-danger)", overflowWrap: "anywhere", paddingRight: 22 }}>{lead} {failureMessage(state.error)}</p>}
    <div style={{ alignSelf: "flex-start" }}><Action onClick={retry}>重新读取</Action></div>
  </div>;
}
export function committed(value: unknown): unknown {
  const result = record(value);
  if (isRecord(result.associationRepair) && result.associationRepair.status === "failed") throw withDiagnosticId(new ProjectRequestError("业务关联尚未保存，请核对并修复原请求。", 0), result);
  if (result.state === "committed" && result.contractVersion === 1 && typeof result.operationId === "string" && result.operationId.length > 0
    && typeof result.subject === "string" && result.access === "member" && Number.isSafeInteger(result.changeSequence) && (result.changeSequence as number) > 0
    && isRecord(result.data) && isRecord(result.data.task) && typeof result.data.task.taskId === "string" && typeof result.data.task.projectId === "string") return value;
  if (typeof result.state === "string" && result.state !== "succeeded") {
    const Failure = result.state === "failed" ? KnownWriteFailure : ProjectRequestError;
    throw withDiagnosticId(new Failure(
      result.state === "failed" ? "操作已失败，请核对业务记录。" : "操作结果尚未确认，请核对原操作。",
      result.state === "failed" ? 422 : 0,
    ), result);
  }
  return value;
}
