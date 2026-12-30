// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ports } from '../../../../shared/ports/ports.js'
import { installShutdownHandlers } from '../../../../shared/shutdown/shutdown-signals.js'
import { startCore } from '../runtime.js'
import { startRemoteBridge } from './remote-bridge.js'
import { clientPaths } from '../../../application/src/paths.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../ui/src/contracts/ui.js'
import { uiApiGatewayComponentIds, uiApiHostComponentIds } from '../../../../../engineering/release/contracts/ui-api.js'
import { refreshClientProcessEnvironment } from '../../../../shared/process-environment/environment.js'
import { parseSideloadArgs } from '../../../../shared/plugin-sideload/sideload.js'

await refreshClientProcessEnvironment()

if (process.argv.includes('--headless-remote') || process.env.ICODE_CLIENT_MODE === 'remote-headless') {
  const bridge = await startRemoteBridge()
  let shutdownTask: Promise<void> | undefined
  const shutdown = () => {
    if (shutdownTask) return
    shutdownTask = bridge.close().then(() => { process.exit(0) }, error => {
      process.stderr.write(`remote-bridge shutdown failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exit(1)
    })
  }
  bridge.mux.once('close', shutdown)
  installShutdownHandlers(shutdown)
} else {
  const credential = process.env.ICODE_LOCAL_CREDENTIAL
  if (!credential) throw new Error('ICODE_LOCAL_CREDENTIAL is required')
  const { installRoot, dataDir } = clientPaths()
  const sideloadDirs = parseSideloadArgs(process.argv.slice(2), process.env)

  const runtime = await startCore({
    port: Number(process.env.ICODE_CORE_PORT ?? ports.core),
    credential,
    supervised: true,
    onShutdownRequested: () => { process.emit('SIGTERM') },
    daemonUrl: process.env.ICODE_DAEMON_URL,
    businessUrl: process.env.ICODE_BUSINESS_URL,
    controlUrl: process.env.ICODE_NODE_ID && process.env.ICODE_NODE_CREDENTIAL ? process.env.ICODE_SERVER_URL : undefined,
    nodeCredential: process.env.ICODE_NODE_CREDENTIAL,
    nodeId: process.env.ICODE_NODE_ID,
    pendingNodeId: process.env.ICODE_PENDING_NODE_ID,
    dataDir,
    sourceLauncher: process.env.ICODE_SOURCE_CLI_LAUNCHER ? JSON.parse(process.env.ICODE_SOURCE_CLI_LAUNCHER) : undefined,
    ...(!installRoot && import.meta.url.endsWith('.ts') ? { sourceUiHostCapabilities: (uiApi?: string) => [...uiApiHostComponentIds, ...(Number(uiApi) === 10 || Number(uiApi) === 14 ? uiApiGatewayComponentIds : [])].map(componentId => ({
      componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
    })) } : {}),
    heartbeatMs: process.env.ICODE_HEARTBEAT_MS ? Number(process.env.ICODE_HEARTBEAT_MS) : undefined,
    telemetryFlushMs: process.env.ICODE_TELEMETRY_FLUSH_MS ? Number(process.env.ICODE_TELEMETRY_FLUSH_MS) : undefined,
    pluginExecutionTimeoutMs: process.env.ICODE_PLUGIN_EXECUTION_TIMEOUT_MS ? Number(process.env.ICODE_PLUGIN_EXECUTION_TIMEOUT_MS) : undefined,
    pluginLifecycleTimeoutMs: process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS ? Number(process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS) : undefined,
    ...(sideloadDirs.length ? { sideloadDirs } : {}),
  })

  let shutdownTask: Promise<void> | undefined
  function shutdown(): void {
    if (shutdownTask) return
    shutdownTask = runtime.close().then(() => { process.exit(0) }, error => {
      console.error('Core shutdown failed', error)
      process.exit(1)
    })
  }
  installShutdownHandlers(shutdown)
}
