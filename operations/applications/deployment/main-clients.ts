// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { appendFile, lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { releaseHost } from '../../../engineering/release/contracts/release-dependencies.js'
import { publicationEnabled } from '../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { releaseMetadataSha256 } from '../../../engineering/release/src/release-combination.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { parseBusinessYaml } from './install/business/yaml-config.js'
import { ControlCommandReader } from './src/control-reader.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import { assertMainRunEvidence, retainMainRunEvidence, type MainRunEvidence, type MainRunEvidenceOptions } from './src/main-run-evidence.js'
import type { ClientRolloutResult } from './src/client-rollout-batch.js'
import { isControlPushEligibleNode, type ClientRuntimeMode, type ClientUpdateOwner } from '../../devices/contracts/device.js'

interface PushConfig { controlConfig: string; context: string; deploymentFile: string; stateDirectory: string }
interface Membership { validationNodeIds: string[]; sideValidationNodeIds: string[] }
interface ClientNode { id: string; lifecycle?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; components?: Array<{ id: string; installation?: { enabled: boolean } }> }
type Control = Pick<ControlCommandReader, 'command'>
const sameIds = (a: string[], b: string[]) => Array.isArray(a) && a.length === b.length && new Set(a).size === a.length && a.every(id => b.includes(id))

async function privateFile(path: string) {
  if (!isAbsolute(path)) throw new Error('absolute private input path required')
  const info = await lstat(path)
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('private operator-owned regular input required')
  return readFile(path, 'utf8')
}

export function ordinaryMainClients(nodes: ClientNode[], membership: Membership) {
  const excluded = [...membership.validationNodeIds, ...membership.sideValidationNodeIds]
  if (!Array.isArray(nodes) || new Set(nodes.map(node => node.id)).size !== nodes.length
    || nodes.some(node => typeof node.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(node.id))) throw new Error('invalid MAIN device inventory')
  return nodes.filter(node => isControlPushEligibleNode(node) && !excluded.includes(node.id) && !['revoked', 'uninstalled'].includes(node.lifecycle ?? '')
    && (!Array.isArray(node.components) || node.components.find(item => item.id === 'client-core')?.installation?.enabled !== false
      && node.components.some(item => item.installation?.enabled !== false))).map(node => node.id).sort()
}

export function summarizeMainClients(result: ClientRolloutResult) {
  const counts = { offline: 0, preparing: 0, preparedAwaitingRestart: 0, applying: 0, applied: 0, alreadyTarget: 0, superseded: 0, failed: 0 }
  const rolloutDevices: Array<ClientRolloutResult['devices'][number]> = result.devices
  const devices = rolloutDevices.map(device => {
    let state: keyof typeof counts
    if (device.status === 'superseded') state = 'superseded'
    else if (device.error || ['failed', 'rolled-back', 'rejected', 'cancelled'].includes(device.status)) state = 'failed'
    else if (device.status === 'applied') state = 'applied'
    else if (device.status === 'already-target') state = 'alreadyTarget'
    else if (device.status === 'applying') state = 'applying'
    else if (device.status === 'prepared') state = 'preparedAwaitingRestart'
    else if (device.delivery === 'pending-offline') state = 'offline'
    else if (['preview', 'pending', 'preparing'].includes(device.status)) state = 'preparing'
    else throw new Error('unsupported MAIN client status')
    counts[state]++
    return { ...device, state }
  })
  return { counts, devices, pushSettled: devices.every(device => device.preparedAt || ['applied', 'alreadyTarget', 'superseded', 'failed'].includes(device.state)),
    activationComplete: devices.every(device => ['applied', 'alreadyTarget'].includes(device.state)) }
}

function formatMainClientsSummary(runId: number, result: Awaited<ReturnType<typeof runMainClientPush>>) {
  const counts = 'counts' in result ? result.counts : { offline: 0, preparing: 0, preparedAwaitingRestart: 0, applying: 0, applied: 0, alreadyTarget: 0, superseded: 0, failed: 0 }
  return [
    '### MAIN Ordinary Client Rollout',
    '',
    `- Run: \`${runId}\``,
    `- Batch: \`${'batchId' in result ? result.batchId : 'no-targets'}\``,
    `- Status: \`${'status' in result ? result.status : result.counts.failed > 0 ? 'failed' : 'authorized'}\``,
    '',
    '| Bucket | Devices |',
    '| --- | ---: |',
    ...Object.entries(counts).map(([bucket, count]) => `| \`${bucket}\` | ${count} |`),
    '',
  ].join('\n')
}

export async function runMainClientPush(input: {
  runId: number; directory: string; origin: string; membership: Membership; control: Control
  evidence(journal: Awaited<ReturnType<typeof mainTaskJournal>>): Promise<MainRunEvidence>
  evidenceOptions?: MainRunEvidenceOptions
}) {
  const journal = await mainTaskJournal(input.directory), unlock = await acquireFileLock(join(input.directory, '.clients.lock'))
  try {
    if ((await lstat(input.directory)).uid !== process.getuid!()) throw new Error('operator-owned MAIN client task required')
    const evidence = await input.evidence(journal), verified = assertMainRunEvidence(evidence, input.runId, input.evidenceOptions)
    const identity = (await input.control.command<{ purpose: string; channel: string; origin: string; validationNodeIds: string[] }>(['server', 'identity'])).value
    if (identity.purpose !== 'main' || identity.channel !== 'test' || new URL(identity.origin).origin !== input.origin
      || new URL(verified.origin).origin !== input.origin || !sameIds(identity.validationNodeIds, input.membership.validationNodeIds)
      || !input.membership.validationNodeIds.includes(verified.nodeId)) throw new Error('MAIN instance or original dedicated validation membership differs')
    type Intent = { runId: number; attempt: number; sourceCommit: string; selectionId: string; deploymentId: string; origin: string; nodeIds: string[]; membership: Membership; request: { key: string; expiresAt: string } }
    let intent = await journal.read<Intent>('intent')
    const binding = { products: evidence.products, runId: input.runId, attempt: evidence.source.original?.attempt ?? evidence.source.run.run_attempt, sourceCommit: evidence.source.original?.sourceCommit ?? evidence.source.run.head_sha, selectionId: verified.selectionId, deploymentId: verified.deploymentId, origin: input.origin }
    if (intent !== undefined) {
      if (!intent || Object.entries(binding).some(([key, value]) => !isDeepStrictEqual(intent![key as keyof Intent], value))
        || !Array.isArray(intent.nodeIds) || !sameIds(intent.nodeIds, intent.nodeIds) || intent.nodeIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
        || !isDeepStrictEqual(intent.membership, input.membership) || !/^[a-f0-9]{64}$/.test(intent.request?.key)
        || typeof intent.request?.expiresAt !== 'string' || !Number.isFinite(Date.parse(intent.request.expiresAt))) throw new Error('invalid or changed original MAIN client intent; recover it without a replacement task')
    } else {
      if (await journal.read('preview') !== undefined || await journal.read('result') !== undefined || await journal.read('releases') !== undefined) throw new Error('original MAIN request identity is missing; inspect the retained task')
      const nodes = (await input.control.command<ClientNode[]>(['clients', 'list'])).value
      const key = randomBytes(32).toString('hex')
      intent = { ...binding, membership: input.membership, nodeIds: ordinaryMainClients(nodes, input.membership), request: { key, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } }
      await journal.save('intent', intent)
    }
    if (!intent.nodeIds.length) {
      const result = { ...binding, status: 'no-targets', nodeIds: [], started: false, activationComplete: false }
      await journal.save('result', result)
      return result
    }
    const releasesFile = join(input.directory, 'releases.json')
    const retainedReleases = await journal.read('releases')
    if (retainedReleases !== undefined && !isDeepStrictEqual(retainedReleases, evidence.releases)) throw new Error('retained MAIN releases differ')
    if (retainedReleases === undefined) await journal.save('releases', evidence.releases)
    const references = evidence.releases.map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256: releaseMetadataSha256(release) }))
    const targets = evidence.releases.filter(release => ['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')).map(({ componentId, version }) => ({ componentId, version }))
    let preview = await journal.read<ClientRolloutResult>('preview')
    const assertResult = (result: ClientRolloutResult) => {
      if (result?.productRelease?.id !== evidence.products.client?.id || !result || !/^[a-f0-9]{64}$/.test(result.deploymentId) || result.selectionId !== verified.selectionId || !sameIds(result.nodeIds, intent!.nodeIds)
        || !sameIds(result.validationNodeIds, intent!.membership.validationNodeIds) || !Array.isArray(result.devices) || !sameIds(result.devices.map(device => device.nodeId), intent!.nodeIds)
        || !result.selection || !sameIds(result.selection.nodeIds, intent!.nodeIds) || result.selection.installedOnly !== true || result.selection.validation !== undefined
        || !/^[a-f0-9]{64}$/.test(result.selection.requestKey) || result.selection.requestExpiresAt !== intent!.request.expiresAt
        || !/^[a-f0-9]{64}$/.test(result.id) || result.started !== Boolean(result.authorizedAt)
        || !/^[a-f0-9]{64}$/.test(result.catalogRevision) || !/^[a-f0-9]{64}$/.test(result.releaseSnapshotId)
        || !isDeepStrictEqual(result.selection.targets, targets) || !Array.isArray(result.releases)
        || !result.releases.some(ref => ref.componentId === 'client-core')
        || result.releases.some(ref => !references.some(original => isDeepStrictEqual(ref, original)))) throw new Error('MAIN client result escaped the original batch, releases or membership')
      if (preview && (result.deploymentId !== preview.deploymentId || result.id !== preview.id || result.catalogRevision !== preview.catalogRevision || result.releaseSnapshotId !== preview.releaseSnapshotId
        || !isDeepStrictEqual(result.selection, preview.selection) || !isDeepStrictEqual(result.releases, preview.releases))) throw new Error('original MAIN client update identity changed')
      summarizeMainClients(result)
    }
    if (preview === undefined) {
      preview = (await input.control.command<ClientRolloutResult>(['deployments', 'client-rollout-preview', '--releases', releasesFile, ...(evidence.products.client ? ['--product-release-id', evidence.products.client.id] : []), '--clients', intent.nodeIds.join(','), '--request-key', intent.request.key, '--request-expires-at', intent.request.expiresAt])).value
      assertResult(preview)
      await journal.save('preview', preview)
    } else assertResult(preview)
    const batchId = preview.deploymentId
    let result = (await input.control.command<ClientRolloutResult>(['deployments', 'client-rollout', '--id', batchId])).value
    assertResult(result)
    if (!result.started) {
      if (Date.parse(intent.request.expiresAt) <= Date.now()) throw new Error('original MAIN authorization expired; query and recover the original batch')
      result = (await input.control.command<ClientRolloutResult>(['deployments', 'client-rollout', '--id', batchId, '--start'])).value
      assertResult(result)
      if (!result.started || !result.authorizedAt) throw new Error('original MAIN client authorization was not acknowledged')
    }
    const summary = { ...binding, batchId, started: result.started, ...summarizeMainClients(result) }
    await journal.save('result', summary)
    return summary
  } finally { await unlock() }
}

export async function pushMainClients(
  runId: number,
  configInput: string | (PushConfig & { taskDirectory?: string }) = process.env.ICODE_MAIN_CLIENT_ROLLOUT_FILE ?? join(homedir(), '.config/icode-teams/main-clients.json'),
  recovery?: { runId: number; originalAttempt: number },
  options?: { inWorkflow?: boolean },
) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('exact positive MAIN run ID required')
  if (options?.inWorkflow && (process.env.GITHUB_ACTIONS !== 'true' || Number(process.env.GITHUB_RUN_ID) !== runId || recovery !== undefined)) {
    throw new Error('in-workflow MAIN client push requires the active original GitHub workflow run')
  }
  const resolved = typeof configInput === 'string' ? JSON.parse(await privateFile(configInput)) as PushConfig : configInput
  const { taskDirectory, ...config } = resolved as PushConfig & { taskDirectory?: string }
  if (Object.keys(config).sort().join() !== 'context,controlConfig,deploymentFile,stateDirectory'
    || !isAbsolute(config.stateDirectory) || taskDirectory !== undefined && !isAbsolute(taskDirectory)) {
    throw new Error('explicit MAIN context, deployment config and durable state directory required')
  }
  if (taskDirectory !== undefined && resolve(config.deploymentFile) !== join(resolve(taskDirectory), 'environment.yaml')) {
    throw new Error('in-workflow MAIN client push must consume the prepared task environment.yaml')
  }
  const deployment = parseBusinessYaml(await privateFile(config.deploymentFile))
  if (deployment.purpose !== 'main' || deployment.environment !== 'test' || deployment.candidateFile || !deployment.mainValidationNodeIds?.length) throw new Error('archived MAIN deployment configuration and fixed validation devices required')
  await privateFile(config.controlConfig)
  const directory = join(config.stateDirectory, String(runId))
  const operations = operationJournal(join(directory, 'operations')), telemetry = setupTelemetry({ serviceName: 'main-client-push', record: record => operations.record(record) })
  try {
    return await telemetry.observe.run('main.clients.push', { mainRunId: runId }, async operation => {
      let executable: string
      if (taskDirectory) {
        const compiled = JSON.parse(await privateFile(join(taskDirectory, 'prepared/compiled.json'))) as { controlCli?: { prefix?: string } }
        if (!compiled.controlCli?.prefix || !isAbsolute(compiled.controlCli.prefix)) throw new Error('prepared MAIN Control CLI prefix is missing')
        executable = join(compiled.controlCli.prefix, 'node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
        const expectedReleases = JSON.parse(await privateFile(join(taskDirectory, 'environment.yaml.releases.json'))) as Array<{ componentId: string; sha256: string }>
        const expectedCli = expectedReleases.find(item => item.componentId === 'control-cli')
        if (!expectedCli || createHash('sha256').update(await readFile(executable)).digest('hex') !== expectedCli.sha256) throw new Error('prepared MAIN Control CLI differs from frozen selection')
      } else {
        const preparation = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../engineering/release/install-control-cli.mjs', import.meta.url)), '--registry', deployment.artifacts.registry],
          { timeout: 600_000, maxBuffer: 1024 * 1024 })
        executable = (JSON.parse(preparation.stdout) as { executable: string }).executable
      }
      const evidenceOptions = options?.inWorkflow ? { allowInProgressRun: true } : undefined
      const control = new ControlCommandReader({ ...config, controlCli: executable })
      const result = await runMainClientPush({ runId, directory, origin: new URL(deployment.access.url).origin,
        membership: { validationNodeIds: deployment.mainValidationNodeIds!, sideValidationNodeIds: deployment.mainSideValidationNodeIds ?? [] }, control,
        evidence: journal => retainMainRunEvidence(runId, journal, undefined, recovery, evidenceOptions),
        evidenceOptions })
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, formatMainClientsSummary(runId, result))
      operation.result({ status: 'status' in result ? result.status : result.activationComplete ? 'applied' : result.pushSettled ? 'settled' : 'pending' })
      return result
    })
  } finally { await telemetry.shutdown(); await operations.close() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runId, ...extra] = process.argv.slice(2)
  const usage = 'usage: main-clients.ts MAIN_RUN_ID [--recovery-run RECOVERY_RUN ORIGINAL_ATTEMPT] [--in-workflow --task-dir DIR --validation-config FILE --state-dir DIR]'
  if (!runId || !/^[1-9][0-9]*$/.test(runId)) throw new Error(usage)
  let recovery: { runId: number; originalAttempt: number } | undefined
  const rest = [...extra]
  const recoveryIndex = rest.indexOf('--recovery-run')
  if (recoveryIndex !== -1) {
    const values = rest.splice(recoveryIndex, 3)
    if (values.length !== 3 || !values.slice(1).every(value => /^[1-9][0-9]*$/.test(value))) throw new Error(usage)
    recovery = { runId: Number(values[1]), originalAttempt: Number(values[2]) }
  }
  const { values, positionals } = parseArgs({ args: rest, options: {
    'in-workflow': { type: 'boolean' },
    'task-dir': { type: 'string' },
    'validation-config': { type: 'string' },
    'state-dir': { type: 'string' },
  }, strict: true, allowPositionals: true })
  if (positionals.length) throw new Error(usage)
  const workflowInputs = [values['in-workflow'], values['task-dir'], values['validation-config'], values['state-dir']]
  if (workflowInputs.some(Boolean) && !workflowInputs.every(Boolean)) throw new Error(usage)
  let configInput: string | (PushConfig & { taskDirectory?: string }) | undefined
  if (values['in-workflow']) {
    const validation = JSON.parse(await privateFile(values['validation-config']!)) as { controlConfig?: string; context?: string }
    if (!validation.controlConfig || !validation.context) throw new Error('validation configuration must supply controlConfig and context')
    const taskDirectory = values['task-dir']!
    if (!isAbsolute(taskDirectory)) throw new Error('absolute private input path required')
    configInput = { controlConfig: validation.controlConfig, context: validation.context, deploymentFile: join(taskDirectory, 'environment.yaml'), stateDirectory: values['state-dir']!, taskDirectory }
  }
  const result = await pushMainClients(Number(runId), configInput, recovery, values['in-workflow'] ? { inWorkflow: true } : undefined)
  console.log(JSON.stringify(result, null, 2))
  if ('counts' in result && result.counts.failed > 0) process.exitCode = 1
}
