// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'

export async function waitForClientHealth(commandPath, { corePort, credential, timeoutMs = 60_000, intervalMs = 250, run = execFileSync, request = fetch, now = Date.now, sleep = pause } = {}) {
  if (!Number.isInteger(corePort) || corePort < 1 || corePort > 65535 || typeof credential !== 'string' || !credential) throw new Error('explicit Core readiness binding required')
  const deadline = now() + timeoutMs
  const coreHealth = async () => {
    let response
    try {
      response = await request(`http://127.0.0.1:${corePort}/api/install/readiness`, {
        headers: { authorization: `Bearer ${credential}` }, redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - now()))),
      })
    } catch (error) {
      if (['ECONNREFUSED', 'ECONNRESET'].includes(error.cause?.code) || ['AbortError', 'TimeoutError'].includes(error.name)) return { healthy: false, detail: error.cause?.code ?? error.name }
      throw error
    }
    const body = await response.json()
    if (response.status === 503 && body.error === 'Core business is paused while an update is being applied') return { healthy: false, detail: body.error }
    if (!response.ok) throw new Error(`Core readiness failed: HTTP ${response.status}`)
    if (!Array.isArray(body.components) || !body.components.some(item => item.id === 'client-core' && item.installation?.enabled)) throw new Error('invalid Core readiness inventory')
    if (body.components.some(item => item.installation?.enabled && item.health === 'critical')) throw new Error('Core readiness reports a critical component')
    return { healthy: body.components.every(item => !item.installation?.enabled || item.health === 'healthy') }
  }
  for (;;) {
    let output
    try {
      output = run(commandPath, ['status', '--json'], { encoding: 'utf8', timeout: Math.max(1, Math.min(5000, deadline - now())), maxBuffer: 64 * 1024 })
    } catch (error) {
      if (error.status !== 1 || typeof error.stdout !== 'string') throw error
      output = error.stdout
    }
    let status = JSON.parse(output)
    if (typeof status.healthy !== 'boolean') throw new Error('invalid client health snapshot')
    if (status.healthy) {
      const core = await coreHealth()
      status = { ...status, healthy: core.healthy, core }
      if (status.healthy) return status
    }
    if (now() >= deadline) throw new Error(`client services did not become healthy: ${JSON.stringify(status)}`)
    await sleep(Math.min(intervalMs, deadline - now()))
  }
}
