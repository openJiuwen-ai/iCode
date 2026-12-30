// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ports } from '../../../../shared/ports/ports.js'
import { installShutdownHandlers } from '../../../../shared/shutdown/shutdown-signals.js'
import { startDaemon } from '../runtime.js'
import { clientPaths } from '../../../application/src/paths.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { join } from 'node:path'
import { stopInstalledCore } from '../../../updates/src/stop-installed-core.js'
import { daemonShutdown } from '../shutdown.js'

const credential = process.env.ICODE_LOCAL_CREDENTIAL
const { installRoot, dataDir } = clientPaths()
if (!credential) throw new Error('ICODE_LOCAL_CREDENTIAL is required')

const startupJournal = operationJournal(join(dataDir, 'logs/daemon-startup'))
const starting = startDaemon({
  port: Number(process.env.ICODE_DAEMON_PORT ?? ports.daemon),
  corePort: Number(process.env.ICODE_CORE_PORT ?? ports.core),
  credential,
  onUpgradeExit: () => { void shutdown(true) },
  serverUrl: process.env.ICODE_SERVER_URL,
  nodeId: process.env.ICODE_NODE_ID,
  nodeHostname: process.env.ICODE_NODE_HOSTNAME,
  nodePlatform: process.env.ICODE_NODE_PLATFORM,
  nodeCredential: process.env.ICODE_NODE_CREDENTIAL,
  pendingNodeId: process.env.ICODE_PENDING_NODE_ID,
  pendingNodeCredential: process.env.ICODE_PENDING_NODE_CREDENTIAL,
  dataDir,
  gatewayPort: Number(process.env.ICODE_UI_PORT ?? ports.ui),
  heartbeatMs: process.env.ICODE_HEARTBEAT_MS ? Number(process.env.ICODE_HEARTBEAT_MS) : undefined,
  telemetryFlushMs: process.env.ICODE_TELEMETRY_FLUSH_MS ? Number(process.env.ICODE_TELEMETRY_FLUSH_MS) : undefined,
  installRoot,
  recordTelemetry: record => { startupJournal.record(record) },
}).finally(() => startupJournal.close())

const shutdownRuntime = daemonShutdown(async options => (await starting).close(options), () => stopInstalledCore(dataDir, credential))
let shutdownTask: Promise<void> | undefined
function shutdown(preserveCore: boolean): Promise<void> {
  const task = shutdownRuntime(preserveCore)
  if (!shutdownTask) shutdownTask = task.then(() => { process.exit(0) }, error => {
    console.error('Daemon shutdown failed', error)
    process.exit(1)
  })
  return shutdownTask
}
installShutdownHandlers(() => shutdown(false))
await starting
