// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigDesired, ConfigReport } from '../../contracts/operations.js'
import type { StoredConfigDesired } from '../../contracts/config-state.js'
import type { RuntimeConfigValues } from '../../../../framework/shared/plugin-contracts/configuration.js'

export async function updateRuntimeConfig(capabilities: {
  state: { readonly current: { configDesired: StoredConfigDesired[] } }
  applyServerConfig(desired: StoredConfigDesired): Promise<ConfigReport>
  save(): Promise<void>
}, scope: ConfigDesired['scope'], componentId: string, values: RuntimeConfigValues, userId: string) {
  const { state, applyServerConfig, save } = capabilities
  const current = state.current.configDesired.find(item => item.scope === scope && item.componentId === componentId)
  const desired: StoredConfigDesired = { scope, componentId, revision: (current?.revision ?? 0) + 1, values, updatedAt: new Date().toISOString(), updatedBy: userId }
  state.current.configDesired = [...state.current.configDesired.filter(item => item !== current), desired]
  const report = scope === 'server' ? await applyServerConfig(desired) : undefined
  await save()
  return { desired, ...(report ? { report } : {}) }
}
