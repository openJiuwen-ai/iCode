// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '../../../framework/shared/plugin-contracts/configuration.js'
import type { ConfigReport } from "../contracts/operations.js";
import type { StoredConfigDesired } from '../contracts/config-state.js'

export function createServerConfigApplier(capabilities: {
  business: { configure?(componentId: string, values: RuntimeConfigValues): Promise<void> }
  recordReport(report: ConfigReport): void
}) {
  const appliedServerConfig = new Map<string, StoredConfigDesired>()
  return async (desired: StoredConfigDesired): Promise<ConfigReport> => {
    const previous = appliedServerConfig.get(desired.componentId)
    let report: ConfigReport
    try {
      if (!capabilities.business.configure) throw new Error(`server plugin ${desired.componentId} does not support runtime configuration`)
      await capabilities.business.configure(desired.componentId, desired.values)
      appliedServerConfig.set(desired.componentId, desired)
      report = { componentId: desired.componentId, desiredRevision: desired.revision, appliedRevision: desired.revision }
    } catch (error) {
      let rollbackError: unknown
      if (previous && capabilities.business.configure) try { await capabilities.business.configure(previous.componentId, previous.values) } catch (caught) { rollbackError = caught }
      const message = error instanceof Error ? error.message : String(error)
      report = {
        componentId: desired.componentId, desiredRevision: desired.revision,
        ...(previous ? { appliedRevision: previous.revision } : {}),
        error: (rollbackError ? `${message}; restoring previous config failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}` : message).slice(0, 4_096),
      }
    }
    capabilities.recordReport(report)
    return report
  }
}
