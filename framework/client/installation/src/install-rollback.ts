// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { BuiltinSkillStore } from './builtin-skill-store.js'
import { readPlatformInventory } from './platform-component-store.js'
import { ClientNotReadyError, readInstallPlan, verifyClientReadiness } from './client-install.js'
import { checkBinding, type InstallationBinding } from './management/installation.js'
import { isDeepStrictEqual } from 'node:util'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'

type Reference = { componentId: string; version: string; type: string }
type Readiness = 'ready' | 'not-ready' | 'not-recorded'
interface RollbackBaseline {
  schemaVersion: 1
  root: string
  profile: string
  planId: string
  planSha256: string
  plan: Awaited<ReturnType<typeof readInstallPlan>>
  backedUp: boolean
  ownerBinding: InstallationBinding
  platformSelectionSha256: string | null
  reinstallBaseline: string | null
  readiness: Readiness
  references: Reference[]
  trees: Record<string, string | null>
  helperSha256: string
  runtimeSha256: string
  legacy: boolean
}
const names = ['app', 'runtime', 'state'] as const
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const fileHash = async (file: string) => {
  const before = await lstat(file)
  if (!before.isFile() || await realpath(file) !== resolve(file)) throw new Error('rollback file is redirected or not regular')
  const digest = createHash('sha256')
  for await (const bytes of createReadStream(file)) digest.update(bytes)
  const after = await lstat(file)
  if (before.size !== after.size || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('rollback file changed while being verified')
  return digest.digest('hex')
}

async function treeHash(directory: string): Promise<string | null> {
  try { await lstat(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  const digest = createHash('sha256')
  const walk = async (path: string) => {
    const info = await lstat(path), name = relative(directory, path).split(sep).join('/')
    if (await realpath(path) !== resolve(path)) throw new Error('rollback tree is redirected')
    if (info.isDirectory()) {
      digest.update(JSON.stringify(['directory', name]))
      for (const child of (await readdir(path)).sort()) await walk(join(path, child))
    } else if (info.isFile()) digest.update(JSON.stringify(['file', name, info.size, await fileHash(path)]))
    else throw new Error('rollback tree contains a nonregular entry')
  }
  await walk(directory)
  return digest.digest('hex')
}

async function saveNew(file: string, value: unknown, replacing = false) {
  if (!replacing) { try { await lstat(file); throw new Error('rollback record already exists') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  const temporary = `${file}.${randomUUID()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }) }
}

async function actualBaseline(data: string) {
  const bytes = await readFile(join(data, 'native-inventory.json'))
  const rows = JSON.parse(bytes.toString('utf8'))
  if (!Array.isArray(rows)) throw new Error('invalid rollback native inventory')
  const platform = await readPlatformInventory(data), skills = await new BuiltinSkillStore(data).snapshot()
  const references: Reference[] = platform.components.map(item => ({ componentId: item.componentId, version: item.version, type: 'platform' }))
  for (const row of rows) {
    if (row?.operation) continue
    if (!row?.current?.manifest || typeof row.enabled !== 'boolean') throw new Error('invalid rollback native member')
    if (row.enabled) references.push({ componentId: row.current.manifest.id, version: row.current.manifest.version, type: 'feature' })
  }
  if (new Set(references.map(item => item.componentId)).size !== references.length) throw new Error('duplicate rollback reference')
  return { digest: hash(Buffer.concat([bytes, Buffer.from(JSON.stringify(platform)), Buffer.from(JSON.stringify(skills))])), references }
}

function ownerBinding(value: unknown, root: string, profile: string) {
  const binding = checkBinding(value)
  if (binding.root !== root || binding.profile !== profile || binding.platform !== process.platform || (binding.instance ?? '') !== (process.env.ICODE_INSTALL_INSTANCE ?? '')) throw new Error('original rollback owner binding differs')
  return binding
}

function previousRoot(root: string, previous: string) {
  if (resolve(root) !== root || resolve(previous) !== join(root, 'base-previous')) throw new Error('invalid rollback installation scope')
}

export async function checkLegacyRollbackPlan(planFile: string, root: string, previous: string) {
  previousRoot(root, previous)
  const plan = await readInstallPlan(planFile, process.env.ICODE_PROFILE ?? '')
  const diagnosticRoot = join(root, 'logs', 'client-install')
  if (basename(planFile) !== 'install-plan.json' || dirname(dirname(resolve(planFile))) !== diagnosticRoot || !/^attempt-[A-Za-z0-9]+$/.test(basename(dirname(planFile))) || await realpath(planFile) !== resolve(planFile) || !plan.reinstallBaseline) throw new Error('explicit recovery requires the original diagnostic attempt plan')
  for (const marker of [join(root, 'base-install.pending'), join(previous, '.data-backed-up')]) if (!(await lstat(marker)).isFile()) throw new Error('explicit recovery requires the original pending data backup')
  const actual = await actualBaseline(join(previous, 'state'))
  if (actual.digest !== plan.reinstallBaseline) throw new Error('original rollback inventory differs from the frozen reinstall baseline')
  for (const name of await readdir(diagnosticRoot)) {
    if (!/^attempt-[A-Za-z0-9]+$/.test(name)) continue
    const candidate = JSON.parse(await readFile(join(diagnosticRoot, name, 'install-plan.json'), 'utf8'))
    if (candidate.reinstallBaseline === actual.digest && candidate.planId !== plan.planId) throw new Error('original recovery attempt is ambiguous')
  }
  const binding = JSON.parse(await readFile(join(previous, 'state', 'client-management.json'), 'utf8'))
  if (binding.schemaVersion !== 1 || binding.root !== root || binding.profile !== plan.environment || binding.platform !== process.platform || !binding.owner) throw new Error('original rollback owner binding differs')
  return { planId: plan.planId, reinstallBaseline: actual.digest, originalReadiness: 'not-recorded', valid: true }
}

async function optionalFileHash(file: string): Promise<string | null> {
  try { return await fileHash(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

export async function observeRollbackReadiness(planFile: string, root: string, previous: string) {
  previousRoot(root, previous)
  const plan = await readInstallPlan(planFile, process.env.ICODE_PROFILE ?? '')
  let readiness: Readiness = 'not-recorded'
  const actual = plan.reinstallBaseline ? await actualBaseline(join(root, 'state')) : undefined
  if (actual?.digest !== plan.reinstallBaseline) throw new Error('rollback baseline changed after planning')
  if (actual) {
    try { await verifyClientReadiness(actual.references, root); readiness = 'ready' }
    catch (error) {
      if (!(error instanceof ClientNotReadyError) && (error as { cause?: { code?: string } }).cause?.code !== 'ECONNREFUSED') throw error
      readiness = 'not-ready'
    }
  }
  const binding = ownerBinding(plan.reinstallBaseline ? JSON.parse(await readFile(join(root, 'state', 'client-management.json'), 'utf8')) : JSON.parse(await readFile(join(previous, 'management', 'transaction.json'), 'utf8')).binding, root, plan.environment)
  const baseline: RollbackBaseline = {
    schemaVersion: 1, root, profile: plan.environment, planId: plan.planId, plan, ownerBinding: binding,
    planSha256: hash(JSON.stringify(plan)), reinstallBaseline: plan.reinstallBaseline ?? null,
    backedUp: false, platformSelectionSha256: await optionalFileHash(join(root, 'state', 'platform.json')),
    readiness, references: actual?.references ?? [], legacy: false,
    trees: { app: await treeHash(join(previous, 'app')), runtime: await treeHash(join(previous, 'runtime')), state: null },
    helperSha256: await fileHash(join(previous, 'rollback-install.js')),
    runtimeSha256: await fileHash(join(previous, 'management-runtime', 'node.exe')),
  }
  await saveNew(join(previous, 'rollback-baseline.json'), baseline)
}

export async function captureRollbackBaseline(planFile: string, root: string, previous: string, legacy = false) {
  return observeLocal(root, 'client.install.rollback.capture', { legacy: String(legacy) }, async operation => {
    previousRoot(root, previous)
    const plan = await readInstallPlan(planFile, process.env.ICODE_PROFILE ?? '')
    const actual = plan.reinstallBaseline ? await actualBaseline(join(previous, 'state')) : undefined
    if (actual?.digest !== plan.reinstallBaseline) throw new Error('original rollback inventory differs from the frozen reinstall baseline')
    const file = join(previous, 'rollback-baseline.json')
    let prepared: RollbackBaseline | undefined
    if (legacy) await checkLegacyRollbackPlan(planFile, root, previous)
    else {
      prepared = JSON.parse(await readFile(file, 'utf8')) as RollbackBaseline
      if (prepared.planId !== plan.planId || prepared.backedUp !== false || prepared.planSha256 !== hash(JSON.stringify(plan))) throw new Error('rollback preparation belongs to another plan or phase')
    }
    const trees = Object.fromEntries(await Promise.all(names.map(async name => [name, await treeHash(join(previous, name))])))
    if (prepared && (trees.app !== prepared.trees.app || trees.runtime !== prepared.trees.runtime)) throw new Error('original rollback program backup changed')
    const selection = await optionalFileHash(join(previous, 'state', 'platform.json'))
    if (prepared && selection !== prepared.platformSelectionSha256) throw new Error('original Core selection changed during backup')
    const binding = ownerBinding(actual ? JSON.parse(await readFile(join(previous, 'state', 'client-management.json'), 'utf8')) : prepared?.ownerBinding, root, plan.environment)
    if (prepared && !isDeepStrictEqual(prepared.ownerBinding, binding)) throw new Error('original rollback owner changed during backup')
    const baseline: RollbackBaseline = {
      schemaVersion: 1, root, profile: plan.environment, planId: plan.planId, plan, ownerBinding: binding,
      planSha256: hash(JSON.stringify(plan)), reinstallBaseline: plan.reinstallBaseline ?? null,
      readiness: prepared?.readiness ?? 'not-recorded', references: actual?.references ?? [], trees,
      backedUp: true, platformSelectionSha256: selection,
      helperSha256: await fileHash(join(previous, 'rollback-install.js')),
      runtimeSha256: await fileHash(join(previous, 'management-runtime', 'node.exe')), legacy,
    }
    if (prepared && (prepared.helperSha256 !== baseline.helperSha256 || prepared.runtimeSha256 !== baseline.runtimeSha256)) throw new Error('rollback executor changed during backup')
    await saveNew(file, baseline, !legacy)
    operation.result({ readiness: baseline.readiness, legacy, planId: plan.planId })
  })
}

export async function verifyRollbackBaseline(file: string, root: string, phase: string) {
  return observeLocal(root, 'client.install.rollback.verify', { phase }, async operation => {
    const previous = dirname(file); previousRoot(root, previous)
    const saved = JSON.parse(await readFile(file, 'utf8')) as RollbackBaseline
    if (saved.schemaVersion !== 1 || saved.root !== root || saved.profile !== process.env.ICODE_PROFILE || !/^[a-f0-9]{64}$/.test(saved.planId) || !['ready', 'not-ready', 'not-recorded'].includes(saved.readiness)
      || await fileHash(join(previous, 'rollback-install.js')) !== saved.helperSha256 || await fileHash(join(previous, 'management-runtime', 'node.exe')) !== saved.runtimeSha256
      || hash(JSON.stringify(saved.plan)) !== saved.planSha256 || saved.plan?.planId !== saved.planId || saved.plan.reinstallBaseline !== (saved.reinstallBaseline ?? undefined)
      || typeof saved.backedUp !== 'boolean' || !['backup', 'files', 'readiness'].includes(phase)) throw new Error('invalid frozen rollback baseline')
    const { planId, ...content } = saved.plan
    if (hash(JSON.stringify(content)) !== planId) throw new Error('frozen rollback plan identity changed')
    ownerBinding(saved.ownerBinding, root, saved.profile)
    if (phase === 'backup' || phase === 'files') {
      if (!saved.backedUp) {
        for (const name of ['app', 'runtime', 'data']) {
          try { await lstat(join(previous, `.${name}-touched`)); throw new Error('uncommitted rollback snapshot cannot restore switched files') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
        if (saved.reinstallBaseline && (await actualBaseline(join(root, 'state'))).digest !== saved.reinstallBaseline) throw new Error('untouched original rollback inventory changed')
        if (await optionalFileHash(join(root, 'state', 'platform.json')) !== saved.platformSelectionSha256) throw new Error('untouched original Core selection changed')
      }
      for (const name of names) {
        if (name === 'state' && !saved.backedUp) continue
        if (await treeHash(join(previous, name)) !== saved.trees[name]) throw new Error(`original ${name} backup differs from frozen rollback bytes`)
        if (phase === 'files' && await treeHash(join(root, name)) !== saved.trees[name]) throw new Error(`restored ${name} differs from original rollback bytes`)
      }
      if (saved.backedUp && saved.reinstallBaseline && (await actualBaseline(join(previous, 'state'))).digest !== saved.reinstallBaseline) throw new Error('original rollback inventory changed')
      if (phase === 'files' && saved.reinstallBaseline && (await actualBaseline(join(root, 'state'))).digest !== saved.reinstallBaseline) throw new Error('restored rollback inventory changed')
    } else if (saved.readiness === 'ready') await verifyClientReadiness(saved.references, root)
    const outcome = { restored: phase !== 'backup', originalReadiness: saved.readiness, installationHealthy: phase === 'readiness' && saved.readiness === 'ready', legacy: saved.legacy, planId: saved.planId }
    await saveNew(join(root, 'logs', 'client-install', `rollback-${saved.planId}-${phase}-${randomUUID()}.json`), outcome)
    operation.result(outcome)
    return outcome
  })
}
