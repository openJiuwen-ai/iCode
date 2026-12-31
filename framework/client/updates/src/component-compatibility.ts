// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import type { ComponentDependency } from '../../../shared/plugin-contracts/declarations.js'

export function compatibilityComponents<T extends { id: string; dependencies?: ComponentDependency[] }>(components: T[], componentId?: string): T[] {
  if (componentId === undefined) return components
  const byId = new Map(components.map(component => [component.id, component]))
  const visited = new Set<string>(), selected: T[] = []
  const visit = (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    const component = byId.get(id)
    if (!component) return
    selected.push(component)
    for (const dependency of checkedCatalogDependencyDeclarations(component.dependencies, component.id)) {
      if (dependency.host !== 'service') visit(dependency.componentId)
    }
  }
  visit(componentId)
  return selected
}
