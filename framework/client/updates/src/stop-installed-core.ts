// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { coreInstanceAlive, coreProcessExists, readCoreInstance, verifyCoreInstance } from '../../shared/core-instance/core-instance.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'

export async function stopInstalledCore(dataDir: string, credential: string | undefined): Promise<void> {
  const identity = await readCoreInstance(dataDir)
  if (!identity || !await coreInstanceAlive(dataDir, identity)) return
  if (!credential) throw new Error('Core shutdown requires the installation local credential')
  let connectionFailure: TypeError | undefined
  try {
    await verifyCoreInstance(identity, credential, traceHeaders)
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    traceHeaders(headers)
    const response = await fetch(`http://127.0.0.1:${identity.port}/api/supervision/stop`, {
      method: 'POST', headers,
      body: JSON.stringify({ instanceId: identity.instanceId }), signal: AbortSignal.timeout(2000), redirect: 'error',
    })
    if (response.status !== 202) throw new Error(`Core shutdown was not accepted (${response.status})`)
  } catch (error) {
    if (!(error instanceof TypeError) || (error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ECONNREFUSED') throw error
    connectionFailure = error
  }
  const deadline = Date.now() + 5000
  while (coreProcessExists(identity.pid)) {
    if (Date.now() >= deadline) throw connectionFailure ?? new Error('retained Core did not stop within 5 seconds')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
