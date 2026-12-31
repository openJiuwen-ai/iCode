// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useSyncExternalStore } from "react";
import { isRecord, isStringArray } from "@icode-teams/plugin-sdk/ui/workspace";

export function createDemoSessions<T>(
  initial: (projectId: string) => T,
  persistence?: {
    namespace: string;
    decode(value: unknown, projectId: string): T;
  },
) {
  const states = new Map<string, T>(),
    listeners = new Set<() => void>();
  const read = (key: string) => {
    if (!states.has(key)) {
      const saved = persistence
        ? localStorage.getItem(`${persistence.namespace}:${key}`)
        : null;
      states.set(
        key,
        saved === null
          ? initial(key)
          : persistence!.decode(JSON.parse(saved), key),
      );
    }
    return states.get(key)!;
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const change = (key: string, update: Partial<T> | ((previous: T) => T)) => {
    const next =
      typeof update === "function"
        ? update(read(key))
        : { ...read(key), ...update };
    if (Object.is(next, read(key))) return;
    if (persistence)
      localStorage.setItem(
        `${persistence.namespace}:${key}`,
        JSON.stringify(next),
      );
    states.set(key, next);
    for (const listener of listeners) listener();
  };
  return {
    read,
    change,
    useSession(
      key: string,
    ): [T, (value: Partial<T> | ((previous: T) => T)) => void] {
      const state = useSyncExternalStore(subscribe, () => read(key));
      const update = useCallback(
        (value: Partial<T> | ((previous: T) => T)) => change(key, value),
        [key],
      );
      return [state, update];
    },
  };
}

export interface DemoWorkTarget {
  page: "management" | "delivery" | "release";
  item?: string;
  sources?: string[];
  task?: string;
  node?: string;
  version?: string;
  phase?: "prep" | "post";
  feature?: string;
}

export interface DemoWorkContext {
  projectId: string;
  key: string;
  target: DemoWorkTarget;
  title: string;
  short: string;
  location: string;
  status: string;
  action: string;
  alternatives: string[];
  inputs: string[];
  criteria: string[];
  resultTitle: string;
  resultText: string;
  owner: string;
}

export function workKey(target: DemoWorkTarget): string {
  if (target.page === "management")
    return `management:${target.item}${target.sources?.length ? ":" + [...target.sources].sort().join("+") : ""}`;
  if (target.page === "delivery")
    return `delivery:${target.task}:${target.node}`;
  return `release:${target.version}:${target.phase}:${target.feature ?? "version"}`;
}

export function isWorkTarget(value: unknown): value is DemoWorkTarget {
  if (
    !isRecord(value) ||
    !["management", "delivery", "release"].includes(String(value.page))
  )
    return false;
  if (
    ["item", "task", "node", "version", "feature"].some(
      (key) => value[key] !== undefined && typeof value[key] !== "string",
    )
  )
    return false;
  if (value.sources !== undefined && !isStringArray(value.sources))
    return false;
  if (value.page === "management") return typeof value.item === "string";
  if (value.page === "delivery")
    return typeof value.task === "string" && typeof value.node === "string";
  return (
    typeof value.version === "string" &&
    ["prep", "post"].includes(String(value.phase))
  );
}

export function isWorkContext(value: unknown): value is DemoWorkContext {
  return (
    isRecord(value) &&
    isWorkTarget(value.target) &&
    [
      "projectId",
      "key",
      "title",
      "short",
      "location",
      "status",
      "action",
      "resultTitle",
      "resultText",
      "owner",
    ].every((key) => typeof value[key] === "string") &&
    ["alternatives", "inputs", "criteria"].every((key) =>
      isStringArray(value[key]),
    ) &&
    value.key === workKey(value.target)
  );
}
