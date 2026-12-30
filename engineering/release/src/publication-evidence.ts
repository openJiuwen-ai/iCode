// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationScope } from '../../../framework/shared/plugin-contracts/observation.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { join } from 'node:path'

export async function publicationEvidence<T>(root: string, name: string, body: (operation: OperationScope) => Promise<T>): Promise<T> {
  const journal = operationJournal(join(root, 'logs/publication-operations'))
  const telemetry = setupTelemetry({ serviceName: 'archive-publication', record: record => journal.record(record) })
  try { return await telemetry.observe.run(name, {}, body) }
  finally { await telemetry.shutdown(); await journal.close() }
}
