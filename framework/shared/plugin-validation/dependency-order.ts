// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { PluginError } from '../plugin-contracts/plugins.js'

export function dependencyOrder<T>(
  entries: readonly T[],
  id: (entry: T) => string,
  dependencies: (entry: T) => readonly string[],
): T[] {
  const byId = new Map(entries.map(entry => [id(entry), entry]))
  const state = new Map<string, 'visiting' | 'ordered'>()
  const stack: string[] = []
  const ordered: T[] = []
  const visit = (entry: T) => {
    const key = id(entry)
    const seen = state.get(key)
    if (seen === 'ordered') return
    if (seen === 'visiting') {
      throw new PluginError('CYCLIC_DEPENDENCY', `plugin dependencies form a cycle: ${[...stack.slice(stack.indexOf(key)), key].join(' -> ')}`)
    }
    state.set(key, 'visiting')
    stack.push(key)
    for (const dependency of dependencies(entry)) {
      const provider = byId.get(dependency)
      if (provider) visit(provider)
    }
    stack.pop()
    state.set(key, 'ordered')
    ordered.push(entry)
  }
  for (const entry of entries) visit(entry)
  return ordered
}
