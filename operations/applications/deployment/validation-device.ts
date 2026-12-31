// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { PlatformUpdateState } from '../../../framework/shared/installation-contracts/platform-update-state.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { Site } from './src/delivery-config.js'

export interface DeviceChange { id: string; enabled: boolean; version: string; digest: string; artifactSha256: string }

export function matchesDeviceChange(components: ComponentState[], change: DeviceChange, projection: 'local' | 'control' = 'local') {
  const item = components.find(entry => entry.id === change.id)
  return item?.type === 'feature' && (projection === 'control' && item.extensionType === undefined || item.extensionType === 'native') && item.version === change.version
    && (projection === 'control' && item.enabled === undefined || item.enabled === change.enabled) && item.installation?.enabled === change.enabled && item.installation.version === change.version
    && item.installation.artifactSha256 === change.artifactSha256 && item.installation.digest === change.digest
}

function deviceChangeOrder(components: ComponentState[], changes: DeviceChange[]) {
  const targets = new Map(changes.map(item => [item.id, item]))
  const next = new Map(components.map(item => [item.id, targets.get(item.id)?.enabled ?? item.installation?.enabled]))
  const prerequisites = new Map(changes.map(item => [item.id, new Set<string>()]))
  for (const item of components) for (const dependency of item.dependencies ?? []) {
    if (dependency.optional || dependency.host === 'service') continue
    const provider = dependency.componentId
    if (next.get(item.id) && !next.get(provider) && (targets.has(item.id) || targets.has(provider))) {
      throw new Error(`dedicated TEST plugin ${item.id} requires ${provider}`)
    }
    if (targets.has(item.id) && targets.has(provider)) {
      if (next.get(provider)) prerequisites.get(item.id)!.add(provider)
      else prerequisites.get(provider)!.add(item.id)
    }
  }
  const pending = new Set(changes), ordered: DeviceChange[] = []
  while (pending.size) {
    const ready = [...pending].find(item => !prerequisites.get(item.id)!.size)
    if (!ready) throw new Error('dedicated TEST plugin dependency cycle')
    pending.delete(ready)
    ordered.push(ready)
    for (const providers of prerequisites.values()) providers.delete(ready.id)
  }
  return ordered
}

export async function changeDevicePlugins(root: string, nodeId: string, origin: string, changes: DeviceChange[], preflight?: { deferredRetirements?: boolean }) {
  const values: Record<string, string> = {}
  for (const line of readFileSync(join(root, 'state/client.env'), 'utf8').split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('='), key = line.slice(0, separator)
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(values, key)) throw new Error('invalid TEST device environment')
    values[key] = line.slice(separator + 1)
  }
  const port = Number(values.ICODE_CORE_PORT), daemonPort = Number(values.ICODE_DAEMON_PORT)
  if (values.ICODE_PROFILE !== 'test' || values.ICODE_NODE_ID !== nodeId || values.ICODE_INSTALL_INSTANCE === 'main'
    || !values.ICODE_SERVER_URL || new URL(values.ICODE_SERVER_URL).origin !== new URL(origin).origin
    || !values.ICODE_LOCAL_CREDENTIAL || ![port, daemonPort].every(value => Number.isInteger(value) && value > 0 && value <= 65535)) throw new Error('dedicated TEST installation differs')
  if (!Array.isArray(changes) || !changes.length || changes.length > 256 || new Set(changes.map(change => change.id)).size !== changes.length
    || changes.some(change => !/^[a-z][a-z0-9-]{0,127}$/.test(change.id) || typeof change.enabled !== 'boolean'
      || !/^[a-f0-9]{64}$/.test(change.digest) || !/^[a-f0-9]{64}$/.test(change.artifactSha256))) throw new Error('invalid TEST plugin changes')
  const local = async <T>(path: string, method = 'GET', target = port) => {
    const response = await fetch(`http://127.0.0.1:${target}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      ...(method === 'POST' ? { body: '{}' } : {}),
      headers: { authorization: `Bearer ${values.ICODE_LOCAL_CREDENTIAL}`, 'content-type': 'application/json' } })
    if (!response.ok) throw new Error(`dedicated TEST plugin request failed: ${path} (${response.status})`)
    return await response.json() as T
  }
  const coreState = () => local<{ components: ComponentState[]; updates?: PlatformUpdateState }>('/api/local-state')
  const { heartbeatTrigger } = await local<{ heartbeatTrigger?: { protocol: number; nodeId: string; origin: string } }>('/api/state', 'GET', daemonPort)
  if (heartbeatTrigger !== undefined && (heartbeatTrigger?.protocol !== 1 || heartbeatTrigger.nodeId !== nodeId
    || heartbeatTrigger.origin !== new URL(origin).origin)) throw new Error('dedicated TEST heartbeat capability differs')
  let state = await coreState()
  let changed = false
  for (const change of changes) {
    if (!matchesDeviceChange(state.components, change) && !matchesDeviceChange(state.components, { ...change, enabled: !change.enabled })) {
      throw new Error(`dedicated TEST installation changed: ${change.id}`)
    }
  }
  const ordered = deviceChangeOrder(state.components, preflight?.deferredRetirements ? changes.filter(item => item.enabled) : changes)
  for (const change of preflight ? changes : ordered) {
    if (matchesDeviceChange(state.components, change)) continue
    if (state.updates?.execution?.status === 'applying' || state.updates?.items?.some(item => ['preparing', 'ready', 'applying'].includes(item.phase))
      || state.updates?.restartTarget && ['downloading', 'prepared', 'activating'].includes(state.updates.restartTarget.phase)) {
      throw new Error('dedicated TEST plugin changes wait for the existing update')
    }
    if (!matchesDeviceChange(state.components, { ...change, enabled: !change.enabled })) throw new Error(`dedicated TEST installation changed: ${change.id}`)
    if (preflight) continue
    await local(`/api/extensions/${change.id}/${change.enabled ? 'enable' : 'disable'}`, 'POST')
    state = await coreState()
    if (!matchesDeviceChange(state.components, change)) throw new Error(`dedicated TEST plugin identity was not preserved: ${change.id}`)
    changed = true
  }
  if (changed && heartbeatTrigger) {
    const reported = await local<{ nodeId: string; lastHeartbeat: string }>('/api/management/heartbeat', 'POST', daemonPort)
    if (reported.nodeId !== nodeId || !Number.isFinite(Date.parse(reported.lastHeartbeat))) throw new Error('dedicated TEST heartbeat acknowledgement differs')
  }
  return { nodeId, changes }
}

export function onDevice(action: string, node: string, target: string, root: string, command: string, ca: string) {
  const read = (file: string) => readFileSync(join(root, file), 'utf8')
  const values = read('state/client.env').split(/\r?\n/)
  if (!values.includes('ICODE_PROFILE=test') || !values.includes('ICODE_NODE_ID=' + node)) throw new Error('dedicated TEST installation differs')
  readFileSync(ca)
  const run = (...args: string[]) => execFileSync(command, args, { timeout: 90000, stdio: 'pipe', encoding: 'utf8',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: ca } })
  if (action === 'restart') {
    const { current } = JSON.parse(read('state/client-update.json'))
    const record = JSON.parse(read('installation/transactions/' + target + '/record.json'))
    if (current.target.id !== target || current.cancelled || current.resultDisposition || record.phase !== 'prepared'
      || record.target.id !== target) throw new Error('dedicated TEST target is not prepared')
    run('restart')
    return { accepted: true, nodeId: node, targetId: target }
  }
  if (action !== 'business' || JSON.parse(run('business', 'account', 'refresh', '--operation-id', 'deployment-' + randomUUID(), '--json')).status !== 'ok') {
    throw new Error('dedicated account refresh failed')
  }
  return { completed: true }
}

async function validate(action: string, file: string) {
  const { device, controlCli, controlConfig, context } = JSON.parse(readFileSync(file, 'utf8')) as {
    device: NonNullable<Site['device']>; controlCli: string; controlConfig: string; context: string
  }
  const { nodeId, ssh, root, command, ca } = device
  const target = action === 'restart' ? process.env.ICODE_VALIDATION_TARGET_ID : 'none'
  if (!target || action === 'restart' && nodeId !== process.env.ICODE_VALIDATION_NODE_ID
    || ![nodeId, target, action].every(s => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s))
    || !/^[A-Za-z0-9][A-Za-z0-9.@_-]+$/.test(ssh) || ![root, command, ca].every(s => /^\/[A-Za-z0-9./_-]+$/.test(s))) throw new Error('invalid dedicated device')
  const since = new Date().toISOString()
  const result = JSON.parse(execFileSync('ssh', ['-o', 'BatchMode=yes', ssh, 'node', '--input-type=module-typescript', '-', action, nodeId, target, root, command, ca],
    { input: readFileSync(process.argv[1]), encoding: 'utf8', timeout: 110000 }))
  if (action === 'restart') return result
  if (!result.completed) throw new Error('refresh incomplete')
  const until = new Date().toISOString()
  for (let i = 0; i < 15; i++) {
    await sleep(2000)
    const window = JSON.parse(execFileSync(process.execPath, [controlCli, 'telemetry', 'list', '--node-id', nodeId,
      '--since', since, '--until', until, '--context', context, '--json'], { encoding: 'utf8', timeout: 20000,
      env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: controlConfig } })) as { records: TelemetryRecord[]; truncated: boolean }
    const hits = window.records.filter(x => x.nodeId === 'server' && x.kind === 'span' && x.name === 'accounts.refresh'
      && x.componentId === 'account-access-server' && x.status === 'ok' && window.records.some(y =>
        y.nodeId === nodeId && y.traceId === x.traceId && y.name === 'account.session.renew'))
    if (window.truncated || hits.length > 1) throw new Error('ambiguous dedicated refresh')
    if (hits.length) return hits.map(({ operationId, componentId, name }) => ({ operationId, componentId, name }))
  }
  throw new Error('dedicated refresh trace missing')
}

if (process.argv[1] === '-' && import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, file, action, ...args] = process.argv
  if (file === '-' && (action === 'plugins' || action === 'check-plugins')) {
    const { origin, changes, deferredRetirements } = JSON.parse(Buffer.from(args[2], 'base64url').toString('utf8'))
    console.log(JSON.stringify(await changeDevicePlugins(args[1], args[0], origin, changes, action === 'check-plugins' ? { deferredRetirements } : undefined)))
  } else console.log(JSON.stringify(file === '-' ? onDevice(action, args[0], args[1], args[2], args[3], args[4]) : await validate(action, args[0])))
}
