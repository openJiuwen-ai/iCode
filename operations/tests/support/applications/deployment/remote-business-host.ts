// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { after } from 'node:test'
import { RemoteBusinessHost as ProductionRemoteBusinessHost, ServiceSnapshotUnavailableError } from '../../../../../console/src/service-client.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
export { ServiceSnapshotUnavailableError }

export class RemoteBusinessHost extends ProductionRemoteBusinessHost {
  readonly flushObservation: () => Promise<void>
  constructor(url: string, token: string, timeouts?: { queryMs: number; changeMs: number }, readonly records: TelemetryRecord[] = [], enabled = true) {
    const telemetry = setupTelemetry({ serviceName: 'teams-server', enabled, emit: record => { records.push(record) } })
    super(url, token, telemetry.observe, timeouts)
    let flushed: Promise<void> | undefined
    this.flushObservation = () => flushed ??= telemetry.shutdown()
    after(async () => { if (!flushed) { await this.close(); await this.flushObservation() } })
  }
}
