// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useSyncExternalStore } from "react";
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
