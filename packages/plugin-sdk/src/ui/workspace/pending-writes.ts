// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedUiIdentity, type UiRequestIdentity } from "./contract.js";

export interface PendingWrite {
  version: 1; principal: string; scope: string; operationId: string;
  componentId: string; projectId: string | null; requestIdentity: UiRequestIdentity | null; identityKey: "operationId" | "requestId"; body: string; createdAt: string;
}
export interface PendingStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void; readonly length: number; key(index: number): string | null }
const prefix = "icode.project-ui.pending-write.v1:";
const ownerComponentPattern = /^[a-z][a-z0-9-]{0,127}$/;
const isOwnerComponentId = (value: unknown): value is string => typeof value === "string" && ownerComponentPattern.test(value);
const guards = new WeakMap<AbortSignal, (componentId: string, body: string, identity: UiRequestIdentity) => void>();
const activeQuery = "project-pending-write-active";
interface ActiveQuery { entry: PendingWrite; active: boolean }
export function isPendingWriteActive(entry: PendingWrite): boolean {
  const detail: ActiveQuery = { entry, active: false };
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(activeQuery, { detail }));
  return detail.active;
}
export class UnsentWriteError extends Error {}
const storageKey = (scope: string) => prefix + encodeURIComponent(scope);
export function readPending(storage: PendingStorage, scope: string): PendingWrite | null {
  const raw = storage.getItem(storageKey(scope));
  if (raw === null) return null;
  const value = JSON.parse(raw) as PendingWrite;
  if (value?.version !== 1 || value.scope !== scope || typeof value.principal !== "string" || !value.principal ||
    typeof value.operationId !== "string" || !isOwnerComponentId(value.componentId) || typeof value.body !== "string" ||
    typeof value.createdAt !== "string" || !(value.projectId === null || typeof value.projectId === "string") ||
    !(value.requestIdentity === null || checkedUiIdentity(value.requestIdentity).subject === value.principal) ||
    !(value.identityKey === "operationId" || value.identityKey === "requestId")) throw new Error("待核对操作记录损坏");
  const command = JSON.parse(value.body) as Record<string, unknown>;
  const selection = command.selection && typeof command.selection === "object" ? command.selection as Record<string, unknown> : undefined;
  if (!command || typeof command !== "object" || typeof command.action !== "string" || command[value.identityKey] !== value.operationId ||
    (command.projectId ?? selection?.projectId ?? null) !== value.projectId) throw new Error("待核对操作与原命令不匹配");
  return value;
}
export function listPending(storage: PendingStorage, principal: string, projectId?: string | null, serviceBindingId?: string): PendingWrite[] {
  const results: PendingWrite[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const value = readPending(storage, decodeURIComponent(key.slice(prefix.length)));
    if (value?.principal === principal && (projectId === undefined || value.projectId === projectId) && (serviceBindingId === undefined || value.requestIdentity?.serviceBindingId === serviceBindingId)) results.push(value);
  }
  return results;
}
export function clearPending(storage: PendingStorage, scope: string, operationId: string) {
  const previous = readPending(storage, scope);
  if (previous && previous.operationId !== operationId) throw new Error("不能清除另一个待核对操作");
  storage.removeItem(storageKey(scope));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("project-pending-writes-changed"));
}
export function captureWrite(signal: AbortSignal, storage: PendingStorage, principal: string, scope: string, operationId: string, requestIdentity: UiRequestIdentity, identityKey: "operationId" | "requestId" = "operationId") {
  if (checkedUiIdentity(requestIdentity).subject !== principal) throw new UnsentWriteError("原操作主体与请求身份不匹配");
  let captured: PendingWrite | null = null;
  const answer = (event: Event) => {
    const query = (event as CustomEvent<ActiveQuery>).detail;
    if (captured && !signal.aborted && query.entry.scope === captured.scope && query.entry.operationId === captured.operationId && query.entry.body === captured.body && query.entry.componentId === captured.componentId && query.entry.principal === captured.principal && JSON.stringify(query.entry.requestIdentity) === JSON.stringify(captured.requestIdentity)) query.active = true;
  };
  const dispose = () => {
    guards.delete(signal);
    signal.removeEventListener("abort", dispose);
    if (typeof window !== "undefined") {
      window.removeEventListener(activeQuery, answer);
      if (captured) window.dispatchEvent(new Event("project-pending-writes-changed"));
    }
  };
  if (typeof window !== "undefined") window.addEventListener(activeQuery, answer);
  signal.addEventListener("abort", dispose, { once: true });
  guards.set(signal, (componentId, body, actualIdentity) => {
    const command = JSON.parse(body) as Record<string, unknown>;
    if (command[identityKey] === undefined) return;
    if (JSON.stringify(actualIdentity) !== JSON.stringify(requestIdentity)) throw new UnsentWriteError("account-request-identity-changed");
    if (!isOwnerComponentId(componentId) || command[identityKey] !== operationId) throw new UnsentWriteError("表单写入与原操作标识不一致，尚未发送");
    if (captured && (captured.componentId !== componentId || captured.body !== body)) throw new UnsentWriteError("一次表单不能改写原命令，尚未发送新命令");
    const selection = command.selection && typeof command.selection === "object" ? command.selection as Record<string, unknown> : undefined;
    const projectId = typeof command.projectId === "string" ? command.projectId : typeof selection?.projectId === "string" ? selection.projectId : null;
    const entry: PendingWrite = { version: 1, principal, scope, operationId, identityKey, componentId, body, requestIdentity, projectId, createdAt: captured ? captured.createdAt : new Date().toISOString() };
    const previous = readPending(storage, scope);
    if (previous && (previous.operationId !== operationId || previous.body !== body || previous.principal !== principal || previous.componentId !== componentId || JSON.stringify(previous.requestIdentity) !== JSON.stringify(requestIdentity))) throw new UnsentWriteError("此表单有待核对操作，请先核对原命令");
    try { storage.setItem(storageKey(scope), JSON.stringify(entry)); }
    catch (cause) { throw new UnsentWriteError(`无法保存原操作，尚未发送：${cause instanceof Error ? cause.message : String(cause)}`); }
    captured = entry;
    if (typeof window !== "undefined") window.dispatchEvent(new Event("project-pending-writes-changed"));
  });
  return { current: () => captured, dispose };
}
export function beforeOwnerDispatch(signal: AbortSignal, componentId: string, body: string, identity: UiRequestIdentity) { guards.get(signal)?.(componentId, body, identity); }
