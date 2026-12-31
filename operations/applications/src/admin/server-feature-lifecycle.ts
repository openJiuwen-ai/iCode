// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { bootstrapComponentIds } from '../../deployment/contracts/server-bootstrap.js'

export async function disableServerFeature(capabilities: { components(): Promise<ComponentState[]> | ComponentState[]; disable(componentId: string): Promise<void> }, componentId: string) {
  const components = await capabilities.components()
  const target = components.find(item => item.id === componentId)
  if (!target || target.type !== 'feature' || (bootstrapComponentIds as readonly string[]).includes(componentId)) throw new HttpError(400, 'only optional installed server features may be disabled')
  if (components.some(item => item.id !== componentId && item.installation?.enabled && item.dependencies?.some(dep => dep.componentId === componentId))) throw new HttpError(409, 'enabled components depend on this feature')
  await capabilities.disable(componentId)
}
