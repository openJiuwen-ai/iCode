// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '../../../shared/plugin-contracts/configuration.js'
import type { ConfigDesired, ConfigReport } from '../../../shared/plugin-contracts/configuration-state.js';

export function createConfigController(configure: (componentId: string, values: RuntimeConfigValues) => Promise<void>) {
  const configReports = new Map<string, ConfigReport>()
  const appliedConfig = new Map<string, ConfigDesired>()
  const applyConfig = async (desired: ConfigDesired) => {
    const previous = configReports.get(desired.componentId)
    if (previous?.desiredRevision === desired.revision && (previous.appliedRevision === desired.revision || previous.error)) return
    try {
      await configure(desired.componentId, desired.values)
      appliedConfig.set(desired.componentId, desired)
      configReports.set(desired.componentId, { componentId: desired.componentId, desiredRevision: desired.revision, appliedRevision: desired.revision })
    } catch (error) {
      const rollback = appliedConfig.get(desired.componentId)
      let rollbackError: unknown
      if (rollback) try { await configure(rollback.componentId, rollback.values) } catch (caught) { rollbackError = caught }
      const message = error instanceof Error ? error.message : String(error)
      configReports.set(desired.componentId, {
        componentId: desired.componentId, desiredRevision: desired.revision,
        ...(previous?.appliedRevision === undefined ? {} : { appliedRevision: previous.appliedRevision }),
        error: (rollbackError ? `${message}; restoring previous config failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}` : message).slice(0, 4_096),
      })
    }
  }
  return { applyConfig, reports: () => [...configReports.values()] }
}
