// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { DeploymentArchiveStore } from '../../contracts/deployment-history.js'
import { loadDeploymentState, hasActiveServerInstallWork, type DeploymentReference } from '../../src/delivery/deployment-checkpoint.js'
import { join, resolve } from 'node:path'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { mainTaskJournal } from '../../src/main-task-journal.js'
import { copyServerState, restoreServerState, verifyServerStateSnapshot, serverStateScope, type ServerRole, type ServerStateScope, type ServerStateSnapshot } from './server-state.js'
import { checkedHostProgramSelection } from '../../src/program-retention.js'
import { composeEnvironment } from './env-file.js'

type Execute = (command: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => Promise<string | void>
export interface ServerInstallRecovery {
  schemaVersion: 2 | 3; root: string; state: string; systemdDir: string; environment: 'test' | 'prod' | 'main'; release: string; candidateId?: string
  affectedRoles?: ServerRole[]; stateScopes?: ServerStateScope[]
  previousCurrent?: string; previousCompose?: string; previousConfig?: string; previousUnit?: string; previousUpdaterDropin?: string
  previousComponents: Record<'control' | 'business', { current?: string; identity?: string; selection?: string }>
}
async function optional<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
export async function assertHostInstallationHold(state: string, selectionId: string | undefined) {
  const file = join(state, 'control/server.json')
  const snapshot = JSON.parse(await readFile(file, 'utf8')) as DeploymentArchiveStore & { deploymentSnapshot?: DeploymentReference; mainDeploymentHold?: { candidateId: string; createdBy: string; createdAt: string } }
  const hold = snapshot.mainDeploymentHold
  if (!selectionId || !hold || Object.keys(hold).sort().join() !== 'candidateId,createdAt,createdBy' || hold.candidateId !== selectionId
    || typeof hold.createdBy !== 'string' || !hold.createdBy || typeof hold.createdAt !== 'string' || !Number.isFinite(Date.parse(hold.createdAt))) throw new Error('Host installation requires its exact existing installation hold')
  await loadDeploymentState(file, snapshot)
  if (hasActiveServerInstallWork(snapshot)) throw new Error('Host installation requires no active or queued server deployment')
  return hold
}


export async function serverInstallStatus(root: string, state: string) {
  let names: string[]
  try { names = (await readdir(state)).filter(name => name.startsWith('.server-install-')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; names = [] }
  return { root, state, transactions: await Promise.all(names.sort().map(async name => {
    const record = await optional<Partial<ServerInstallRecovery>>(join(state, name, 'recovery.json'))
    const phase = await optional<{ phase: string }>(join(state, name, 'phase.json'))
    return { transaction: name, candidateId: record?.candidateId, release: record?.release, phase: phase?.phase ?? 'legacy-or-incomplete-record',
      recoverySupported: [2, 3].includes(record?.schemaVersion ?? 0) && record?.root === root && record.state === state }
  })) }
}

async function recoverServerInstallWork(input: { root: string; state: string; systemdDir: string; environment: 'test' | 'prod' | 'main'; transaction: string; cancelHold?: { candidateId: string; createdBy: string } }, execute: Execute) {
  if (!/^\.server-install-[A-Za-z0-9]+$/.test(input.transaction)) throw new Error('exact original server installation transaction required')
  const root = resolve(input.root), state = resolve(input.state), directory = join(state, input.transaction)
  const unlock = await acquireFileLock(join(root, '.server-install.lock'))
  try {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.mode & 0o077) throw new Error('private server recovery transaction required')
    const record = await optional<ServerInstallRecovery>(join(directory, 'recovery.json'))
    const phase = await optional<{ phase: string; snapshotsReady?: boolean }>(join(directory, 'phase.json'))
    if (!record || ![2, 3].includes(record.schemaVersion) || record.root !== root || record.state !== state || record.systemdDir !== resolve(input.systemdDir)
      || record.environment !== input.environment || !phase || !['prepared', 'stopping', 'copying', 'switching', 'committed', 'restoring', 'restored'].includes(phase.phase)) throw new Error('original server recovery identity is incomplete; retain the hold and snapshots for explicit diagnosis')
    const journal = await mainTaskJournal(directory)
    const affectedRoles: ServerRole[] = record.schemaVersion === 2 ? ['control', 'business'] : record.affectedRoles!
    if (!Array.isArray(affectedRoles) || affectedRoles.some(role => !['control', 'business'].includes(role)) || new Set(affectedRoles).size !== affectedRoles.length
      || record.schemaVersion === 3 && !isDeepStrictEqual(record.stateScopes, affectedRoles.map(serverStateScope))) throw new Error('original server recovery role scopes are invalid')
    const cancellation = input.cancelHold
    if (cancellation && phase.phase === 'committed') throw new Error('completed installation cannot cancel an old hold')
    if (!cancellation && ['committed', 'restored'].includes(phase.phase)) { await rm(directory, { recursive: true }); return { transaction: input.transaction, status: phase.phase } }
    const snapshots = new Map<ServerRole, ServerStateSnapshot>()
    let snapshotsReady = false
    if (record.schemaVersion === 3) {
      const set = await journal.read<{ roles: ServerRole[] }>('snapshot-set')
      if (set && !isDeepStrictEqual(set, { roles: affectedRoles }) || !set && (phase.phase === 'switching' || phase.phase === 'restoring' && phase.snapshotsReady !== false)) throw new Error('original server state snapshot set is incomplete')
      if (set) for (const role of affectedRoles) {
        const snapshot = await journal.read<ServerStateSnapshot>(`state-snapshot-${role}`)
        if (!snapshot || snapshot.source !== join(state, role) || !isDeepStrictEqual(snapshot.scope, serverStateScope(role))) throw new Error('original server state snapshot scope differs')
        await verifyServerStateSnapshot(join(directory, `previous-${role}`), snapshot)
        snapshots.set(role, snapshot)
      }
      snapshotsReady = Boolean(set)
      if (cancellation && !snapshots.has('control')) throw new Error('explicit hold cancellation requires the original Control state snapshot')
    }
    type Hold = { candidateId: string; createdBy: string; createdAt: string }
    type Cancellation = { hold: Hold; snapshotSha256: string }
    type CancellationCheckpoints = { schemaVersion: 1; snapshotSha256: string; status: 'restoring' | 'restored'; files: Array<{ name: string; original: string | null; before: string | null }> }
    const checkpointNames = ['server.json', 'server.json.deployments.0.json', 'server.json.deployments.1.json']
    const checkpointHash = async (file: string): Promise<string | null> => {
      const info = await optionalFile(file)
      if (!info) return null
      if (!info.isFile()) throw new Error('recovery cancellation checkpoint must be a regular file')
      const hash = createHash('sha256')
      for await (const bytes of createReadStream(file)) hash.update(bytes)
      return hash.digest('hex')
    }
    let cancellationCheckpoints: CancellationCheckpoints | undefined
    let cancelOriginal: Cancellation | undefined
    const inspectCancellation = async () => {
      if (!cancellation) return
      if (!/^[a-f0-9]{64}$/.test(cancellation.candidateId) || typeof cancellation.createdBy !== 'string' || !cancellation.createdBy || record.candidateId !== cancellation.candidateId) throw new Error('explicit cancellation must match the original recorded installation and owner')
      const snapshotFile = join(directory, 'previous-control', 'server.json')
      const snapshot = await readFile(snapshotFile), original = JSON.parse(snapshot.toString('utf8')) as DeploymentArchiveStore & { deploymentSnapshot?: DeploymentReference; mainDeploymentHold?: Hold }
      const hold = original.mainDeploymentHold
      if (!hold || Object.keys(hold).sort().join() !== 'candidateId,createdAt,createdBy' || hold.candidateId !== cancellation.candidateId
        || typeof hold.createdBy !== 'string' || hold.createdBy !== cancellation.createdBy || typeof hold.createdAt !== 'string' || !Number.isFinite(Date.parse(hold.createdAt))) throw new Error('original recovery snapshot does not hold this installation and owner')
      const expected = { hold, snapshotSha256: createHash('sha256').update(snapshot).digest('hex') }
      const prior = await journal.read<Cancellation>('hold-cancellation')
      if (prior && !isDeepStrictEqual(prior, expected)) throw new Error('original recovery cancellation identity changed')
      const liveBytes = await readFile(join(state, 'control', 'server.json'))
      const live = JSON.parse(liveBytes.toString('utf8')) as DeploymentArchiveStore & { deploymentSnapshot?: DeploymentReference; mainDeploymentHold?: Hold }
      if (!isDeepStrictEqual(live.mainDeploymentHold, hold) && !(prior && ['restoring', 'restored'].includes(phase.phase) && live.mainDeploymentHold === undefined)) throw new Error('live recovery installation hold is missing or owned by another task')
      if (phase.phase === 'restored' && (!prior || live.mainDeploymentHold !== undefined)) throw new Error('completed recovery cancellation is inconsistent')
      let knownPartialRestore = false
      if (record.schemaVersion === 3) {
        cancellationCheckpoints = await journal.read<CancellationCheckpoints>('hold-cancellation-checkpoints')
        if (cancellationCheckpoints) {
          const proof = cancellationCheckpoints, digest = (value: unknown) => value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
          if (!prior || Object.keys(proof).sort().join() !== 'files,schemaVersion,snapshotSha256,status' || proof.schemaVersion !== 1 || proof.snapshotSha256 !== expected.snapshotSha256
            || !['restoring', 'restored'].includes(proof.status) || !Array.isArray(proof.files) || proof.files.length !== checkpointNames.length
            || proof.files.some((file, index) => !file || Object.keys(file).sort().join() !== 'before,name,original' || file.name !== checkpointNames[index] || !digest(file.before) || !digest(file.original))
            || proof.files[0]!.before === null || proof.files[0]!.original === null) throw new Error('original recovery cancellation checkpoint identity changed')
          for (const file of proof.files) if (file.original !== await checkpointHash(join(directory, 'previous-control', file.name))) throw new Error('original recovery cancellation checkpoint identity changed')
          if (proof.status === 'restoring') {
            if (phase.phase !== 'restoring') throw new Error('original recovery cancellation checkpoint phase differs')
            const cancelled = { ...original }; delete cancelled.mainDeploymentHold
            const cancelledRoot = createHash('sha256').update(JSON.stringify(cancelled)).digest('hex')
            for (const file of proof.files) {
              const current = await checkpointHash(join(state, 'control', file.name))
              if (current !== file.original && current !== file.before && !(file.name === 'server.json' && current === cancelledRoot)) throw new Error('live recovery cancellation checkpoint contains unknown bytes')
            }
            knownPartialRestore = true
          }
        }
      }
      const liveWork = structuredClone(live), originalWork = structuredClone(original)
      if (!knownPartialRestore) await loadDeploymentState(join(state, 'control', 'server.json'), liveWork)
      await loadDeploymentState(snapshotFile, originalWork)
      if ((!knownPartialRestore && hasActiveServerInstallWork(liveWork)) || hasActiveServerInstallWork(originalWork)) throw new Error('active or queued server deployment prevents explicit recovery cancellation')
      cancelOriginal = expected
    }
    await inspectCancellation()

    if (['committed', 'restored'].includes(phase.phase)) { await rm(directory, { recursive: true }); return { transaction: input.transaction, status: phase.phase } }
    const services = await optional<{ previousServices: string[]; updaterWasActive: boolean }>(join(directory, 'previous-services.json'))
    if (cancellation && !services?.previousServices?.includes('control')) throw new Error('explicit hold cancellation requires the original Control service and health restoration')
    if (record.previousConfig && !services) {
      if (phase.phase !== 'prepared') throw new Error('original service state is missing; recovery cannot guess which services to restart')
      await rm(directory, { recursive: true }); return { transaction: input.transaction, status: 'not-started' }
    }
    if (services && (!Array.isArray(services.previousServices) || services.previousServices.some(role => !affectedRoles.includes(role as ServerRole)) || typeof services.updaterWasActive !== 'boolean')) throw new Error('invalid original service recovery state')
    const binary = (value: string) => {
      const bytes = Buffer.from(value, 'base64')
      if (bytes.toString('base64') !== value) throw new Error('invalid original recovery bytes')
      return bytes
    }
    for (const value of [record.previousConfig, record.previousUnit, record.previousUpdaterDropin]) if (value !== undefined) {
      if (typeof value !== 'string') throw new Error('invalid original recovery bytes')
      binary(value)
    }
    for (const role of ['control', 'business'] as const) {
      const previous = record.previousComponents?.[role]
      if (!previous || typeof previous !== 'object' || (previous.current !== undefined && typeof previous.current !== 'string')
        || Boolean(previous.current) !== Boolean(previous.identity)) throw new Error('original Host recovery identity is missing')
      if (previous.identity !== undefined) { if (typeof previous.identity !== 'string') throw new Error('invalid original recovery bytes'); binary(previous.identity) }
      if (record.schemaVersion === 3 && previous.selection !== undefined) {
        if (typeof previous.selection !== 'string') throw new Error('invalid original recovery bytes')
        checkedHostProgramSelection(JSON.parse(binary(previous.selection).toString('utf8')), `${role}-host`)
      }
    }
    if ([record.previousCurrent, record.previousCompose].some(value => value !== undefined && typeof value !== 'string')
      || services?.previousServices.length && !record.previousCompose) throw new Error('original installation recovery identity is incomplete')
    const atomicFile = async (file: string, encoded: string | undefined, mode = 0o600) => {
      if (encoded === undefined) { await rm(file, { force: true }); return }
      const pending = file + '.recovery'
      await mkdir(join(file, '..'), { recursive: true })
      await writeFile(pending, binary(encoded), { mode, flush: true }); await rename(pending, file)
    }
    const restoreLink = async (file: string, target?: string) => {
      const pending = file + '.recovery'
      await rm(pending, { force: true })
      if (!target) { await rm(file, { force: true }); return }
      await symlink(target, pending); await rename(pending, file)
    }
    if (record.schemaVersion === 3 && !snapshotsReady) for (const role of affectedRoles) {
      await rm(join(directory, `previous-${role}`), { recursive: true, force: true })
      await rm(join(directory, `restored-${role}`), { recursive: true, force: true })
      await rm(join(directory, `state-snapshot-${role}.json`), { force: true })
    }
    await journal.save('phase', { phase: 'restoring', ...(record.schemaVersion === 3 ? { snapshotsReady } : {}) })
    if (await optionalFile(join(input.systemdDir, 'icode-teams-updater@.service'))) await execute('systemctl', ['stop', `icode-teams-updater@${input.environment}.service`])
    const stack = join(root, 'stack.env')
    if (await optionalFile(stack)) {
      const compose = await optionalFile(join(root, 'current', 'compose.yaml')) ? join(root, 'current', 'compose.yaml') : record.previousCompose
      if (!compose) throw new Error('installed Compose is unavailable; recovery cannot stop application writers')
      if (affectedRoles.length) await execute('docker', ['compose', '--env-file', stack, '-f', compose, 'stop', ...affectedRoles], root, composeEnvironment(await readFile(stack, 'utf8'), process.env))
    }
    await inspectCancellation()
    if (cancelOriginal) await journal.save('hold-cancellation', cancelOriginal)
    if (record.schemaVersion === 3 && cancelOriginal && cancellationCheckpoints?.status !== 'restoring') {
      cancellationCheckpoints = { schemaVersion: 1, snapshotSha256: cancelOriginal.snapshotSha256, status: 'restoring', files: await Promise.all(checkpointNames.map(async name => ({ name,
        original: await checkpointHash(join(directory, 'previous-control', name)), before: await checkpointHash(join(state, 'control', name)),
      }))) }
      await journal.save('hold-cancellation-checkpoints', cancellationCheckpoints)
    }
    for (const role of affectedRoles) {
      const snapshot = join(directory, `previous-${role}`)
      if (record.schemaVersion === 3) {
        const frozen = snapshots.get(role)
        if (!frozen) continue
        await restoreServerState(snapshot, join(state, role), frozen, join(directory, `restored-${role}`))
        if (role === 'control' && cancelOriginal) {
          const file = join(state, role, 'server.json'), value = JSON.parse(await readFile(file, 'utf8')) as { mainDeploymentHold?: Hold }
          if (!isDeepStrictEqual(value.mainDeploymentHold, cancelOriginal.hold)) throw new Error('restored recovery hold differs from the original cancellation')
          delete value.mainDeploymentHold
          await writeFile(file + '.cancellation', JSON.stringify(value), { mode: 0o600, flush: true }); await rename(file + '.cancellation', file)
        }
        continue
      }
      if (!await optionalFile(snapshot)) continue
      const restored = join(directory, `restored-${role}`), failed = join(directory, `failed-recovery-${role}`)
      await rm(restored, { recursive: true, force: true }); await copyServerState(snapshot, restored)
      if (role === 'control' && cancelOriginal) {
        const file = join(restored, 'server.json'), value = JSON.parse(await readFile(file, 'utf8')) as { mainDeploymentHold?: Hold }
        if (!isDeepStrictEqual(value.mainDeploymentHold, cancelOriginal.hold)) throw new Error('copied recovery hold differs from the original cancellation')
        delete value.mainDeploymentHold
        await writeFile(file + '.cancellation', JSON.stringify(value), { mode: 0o600, flush: true }); await rename(file + '.cancellation', file)
      }
      await execute('chown', ['-R', '1000:1000', restored])
      await rm(failed, { recursive: true, force: true })
      if (await optionalFile(join(state, role))) await rename(join(state, role), failed)
      await rename(restored, join(state, role))
    }
    if (record.schemaVersion === 3 && cancellationCheckpoints) {
      cancellationCheckpoints = { ...cancellationCheckpoints, status: 'restored' }
      await journal.save('hold-cancellation-checkpoints', cancellationCheckpoints)
    }
    await restoreLink(join(root, 'current'), record.previousCurrent)
    for (const role of affectedRoles) {
      const previous = record.previousComponents?.[role]
      if (!previous) throw new Error('original Host recovery identity is missing')
      const component = join(root, 'components', `${role}-host`)
      await mkdir(component, { recursive: true })
      await restoreLink(join(component, 'current'), previous.current)
      await atomicFile(join(component, 'identity.env'), previous.identity)
      if (record.schemaVersion === 3) await atomicFile(join(component, 'program-selection.json'), previous.selection)
    }
    await atomicFile(stack, record.previousConfig)
    await atomicFile(join(input.systemdDir, 'icode-teams-updater@.service'), record.previousUnit, 0o644)
    await atomicFile(join(input.systemdDir, `icode-teams-updater@${input.environment}.service.d/10-icode-updater-release.conf`), record.previousUpdaterDropin, 0o644)
    await execute('systemctl', ['daemon-reload'])
    if (services?.previousServices.length) {
      if (!record.previousCompose) throw new Error('original Compose identity is missing')
      await execute('docker', ['compose', '--env-file', stack, '-f', record.previousCompose, 'up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', ...services.previousServices], root, composeEnvironment(await readFile(stack, 'utf8'), process.env))
    }
    if (services?.updaterWasActive) await execute('systemctl', ['restart', `icode-teams-updater@${input.environment}.service`])
    await journal.save('phase', { phase: 'restored' })
    await rm(directory, { recursive: true })
    return { transaction: input.transaction, status: 'restored' }
  } finally { await unlock() }
}
export async function recoverServerInstall(input: Parameters<typeof recoverServerInstallWork>[0], execute: Execute) {
  const journal = operationJournal(join(resolve(input.root), 'logs/server-install-operations'))
  const telemetry = setupTelemetry({ serviceName: 'server-installer', record: record => journal.record(record) })
  try {
    return await telemetry.observe.run('server.install.recovery', { transaction: input.transaction, environment: input.environment }, async operation => {
      const recovered = await recoverServerInstallWork(input, execute)
      const result = { ...recovered, ...(input.cancelHold ? { cancelledSelectionId: input.cancelHold.candidateId, cancelledHoldOwner: input.cancelHold.createdBy } : {}) }
      operation.event('server.install.recovery.completed', { transaction: input.transaction, status: result.status, ...(input.cancelHold ? { cancelledSelectionId: input.cancelHold.candidateId, createdBy: input.cancelHold.createdBy } : {}) })
      operation.result(result)
      return result
    })
  } finally { await telemetry.shutdown(); await journal.close() }
}
async function optionalFile(path: string) {
  try { return await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined }
}
