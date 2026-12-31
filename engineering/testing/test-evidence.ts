// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TestContext } from 'node:test'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import { archiveEvidence } from './evidence.js'

export function captureEvidence(t: TestContext, records: () => TelemetryRecord[], logs: () => string[] = () => []) {
  const context = { run: process.env.GITHUB_RUN_ID ?? 'local', attempt: process.env.GITHUB_RUN_ATTEMPT ?? '1',
    invocation: process.env.ICODE_TEST_INVOCATION ?? `local-${process.pid}`,
    scenario: t.name, traceIds: [] as string[], operationIds: [] as string[], startedAt: new Date().toISOString() }
  const directory = process.env.ICODE_TEST_EVIDENCE_DIR
  if (directory) t.after(async () => {
    try { t.diagnostic(`evidence: ${await archiveEvidence(directory, context, records(), logs())}`) }
    catch (error) { t.diagnostic(`optional evidence unavailable: ${String(error)}`) }
  })
  return context
}
