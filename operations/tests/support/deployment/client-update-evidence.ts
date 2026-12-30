// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, open, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { safeText } from '../../../../observability/telemetry/src/telemetry-record.js'

const digest = /^[a-f0-9]{64}$/
const component = /^[a-z0-9][a-z0-9-]{0,127}$/
const phases = ['preparing', 'ready', 'applying', 'switching', 'restoring', 'completed', 'rolled-back', 'failed', 'cancelled']
const requireEvidence: (condition: unknown, message: string) => asserts condition = (condition, message) => {
  if (!condition) throw new Error(`native update evidence: ${message}`)
}
const object = (value: any) => { requireEvidence(value && typeof value === 'object' && !Array.isArray(value), 'invalid record'); return value }
const identity = (value: unknown) => { requireEvidence(typeof value === 'string' && digest.test(value), 'invalid plan or artifact identity'); return value }
const boundedItems = (value: any): any[] => { requireEvidence(Array.isArray(value) && value.length <= 1000, 'invalid item budget'); return value }

export async function collectNativeUpdateEvidence(installRoot: string, redact: (text: string) => string) {
  requireEvidence(isAbsolute(installRoot), 'installation root must be absolute')
  const rootInfo = await lstat(installRoot)
  requireEvidence(rootInfo.isDirectory() && !rootInfo.isSymbolicLink(), 'invalid installation directory')
  let total = 0
  const files: Array<{ path: string; present: boolean; sha256?: string; observedAt: string; value?: unknown }> = []
  const results = new Set<string>()
  const directory = async (parts: string[]) => {
    let path = installRoot
    for (const name of parts) {
      requireEvidence(/^[a-z0-9-]+$/.test(name), 'invalid directory identity')
      path = join(path, name)
      let info
      try { info = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
      requireEvidence(info.isDirectory() && !info.isSymbolicLink(), 'linked or invalid state directory')
    }
    return true
  }
  const read = async (parts: string[], maximum: number, project: (value: any) => unknown) => {
    requireEvidence(files.length < 2004, 'file count exceeds budget')
    const record: typeof files[number] = { path: parts.join('/'), present: false, observedAt: new Date().toISOString() }
    files.push(record)
    if (!await directory(parts.slice(0, -1))) return
    const path = join(installRoot, ...parts)
    let info
    try { info = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    requireEvidence(info.isFile() && !info.isSymbolicLink() && info.size <= maximum, 'linked, nonregular or oversized state file')
    const handle = await open(path, 'r')
    try {
      const opened = await handle.stat()
      requireEvidence(opened.isFile() && opened.ino === info.ino && opened.dev === info.dev, 'state file changed during open')
      const buffer = Buffer.alloc(maximum + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      total += length
      requireEvidence(length <= maximum && total <= 64 * 1024 * 1024, 'state bytes exceed budget')
      const bytes = buffer.subarray(0, length)
      record.value = project(object(JSON.parse(bytes.toString('utf8'))))
      record.present = true
      record.sha256 = sha256(bytes)
    } finally { await handle.close() }
  }
  const error = (value: unknown) => {
    if (value === undefined) return {}
    requireEvidence(typeof value === 'string' && value.length <= 16_384, 'invalid error field')
    return { error: safeText(redact(value), 16_384) }
  }
  const item = (raw: any) => {
    const value = object(raw)
    requireEvidence(typeof value.componentId === 'string' && component.test(value.componentId)
      && typeof value.version === 'string' && /^[a-zA-Z0-9.+-]{1,128}$/.test(value.version)
      && typeof value.attemptId === 'string' && /^[a-f0-9-]{36}$/.test(value.attemptId)
      && phases.includes(value.phase), 'invalid component execution fields')
    return { componentId: value.componentId, version: value.version, sha256: identity(value.sha256),
      attemptId: value.attemptId, phase: value.phase, ...error(value.error) }
  }
  const execution = (raw: any) => {
    const value = object(raw), planId = identity(value.planId)
    requireEvidence(['applying', 'completed', 'failed'].includes(value.status), 'invalid execution status')
    results.add(planId)
    return { planId, status: value.status, items: boundedItems(value.items).map(item) }
  }
  await read(['state', 'platform-updates.json'], 4 * 1024 * 1024, value => {
    requireEvidence(value.schema === 2, 'invalid platform state schema')
    const items = boundedItems(value.items).map(raw => {
      const value = object(raw), reference = object(value.reference), desired = object(value.desired)
      requireEvidence(desired.id === reference.componentId && desired.version === reference.version, 'pending component identity differs')
      return item({ ...reference, attemptId: value.attemptId, phase: value.phase, error: value.error })
    })
    const executingPlanId = value.executingPlan === undefined ? undefined : identity(object(value.executingPlan).id)
    if (executingPlanId) results.add(executingPlanId)
    return { schema: 2, items, executingPlanId, lastExecution: value.lastExecution === undefined ? undefined : execution(value.lastExecution) }
  })
  const deployment = (value: any, expected?: string) => {
    requireEvidence(value.schema === 1 && phases.includes(value.phase) && typeof value.prepared === 'boolean'
      && typeof value.confirmed === 'boolean', 'invalid deployment fields')
    const instruction = object(value.instruction), host = object(instruction.host), planId = identity(instruction.planId)
    requireEvidence(expected === undefined || planId === expected, 'deployment directory differs from original plan')
    requireEvidence(host.role === 'client' && typeof host.nodeId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(host.nodeId), 'invalid deployment host')
    const preparationId = identity(instruction.preparationId)
    requireEvidence(preparationId === sha256(Buffer.from(JSON.stringify({ planId, host }))), 'deployment preparation differs from frozen host')
    const executorPlanId = value.executorPlanId === undefined ? undefined : identity(value.executorPlanId)
    if (executorPlanId) results.add(executorPlanId)
    const earlyAttempts = Object.fromEntries(Object.entries(value.earlyAttempts === undefined ? {} : object(value.earlyAttempts)).map(([id, value]) => {
      requireEvidence(component.test(id), 'invalid early component identity')
      const planId = identity(value); results.add(planId); return [id, planId]
    }))
    requireEvidence(Object.keys(earlyAttempts).length <= 1000, 'early attempts exceed budget')
    return { schema: 1, planId, preparationId, nodeId: host.nodeId, phase: value.phase, prepared: value.prepared, confirmed: value.confirmed,
      parentPlanId: host.stagedUpdate === undefined ? undefined : identity(object(host.stagedUpdate).parentPlanId), executorPlanId, earlyAttempts, ...error(value.error) }
  }
  await read(['state', 'host-deployment.json'], 16 * 1024 * 1024, value => deployment(value))
  if (await directory(['state', 'deployment-plans'])) {
    const entries = await readdir(join(installRoot, 'state', 'deployment-plans'))
    requireEvidence(entries.length <= 1000, 'deployment count exceeds budget')
    for (const id of entries.sort()) await read(['state', 'deployment-plans', identity(id), 'host-deployment.json'], 16 * 1024 * 1024, value => deployment(value, id))
  }
  requireEvidence(results.size <= 1000, 'linked result count exceeds budget')
  for (const id of [...results].sort()) await read(['state', 'update-results', `${id}.json`], 4 * 1024 * 1024, value => {
    requireEvidence(value.planId === id && ['completed', 'failed'].includes(value.status), 'result differs from original executor')
    return execution(value)
  })
  const evidence = { schema: 1, kind: 'native-update-evidence', files }
  requireEvidence(Buffer.byteLength(JSON.stringify(evidence)) <= 4 * 1024 * 1024, 'projected evidence exceeds budget')
  return evidence
}
