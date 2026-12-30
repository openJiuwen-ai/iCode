// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleArtifact, CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { waitFor } from '../../../../engineering/testing/async.js'
import {
  assertLocatorCount,
  assertLocatorTextContains,
  assertLocatorVisible,
  openTestPage,
} from '../../../../engineering/testing/browser.js'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { sourceClientLauncherPlan } from '../../../../framework/client/application/src/source-cli-launcher.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import {
  readPlatformInventory,
  stagePlatformComponent,
  writePlatformInventory,
} from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { ObjectStoragePermission } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { startRealDataPlatformClient, startRealCodeAttributionClient } from '../../support/data-platform/boundary-clients.js'
import { type ServerComponentId, type ClientComponentId, packClientCached } from '../../support/data-platform/boundary-components.js'
import { applyServerComponents, closeBoundaryResources, createIsolatedDatabase, saveEnv } from '../../support/data-platform/boundary-host.js'
import { runExecFile, sha256Hex } from '../../support/data-platform/boundary-repository.js'
import type { DataPlatformService } from '../../../domain/data-platform/src/client/index.js'
import {
  SESSION_ARCHIVE_SCHEMA,
  SESSION_ROLLBACK_SCHEMA,
  SIDE_QUESTION_SCHEMA,
  sideQuestionCanonicalFields,
  type CollectionResult,
  type ConsentResult,
  type DiagnosticsResult,
  type FlushResult,
  type HookExecutionsResult,
  type HookInspection,
  type HookRepairResult,
  type HooksResult,
  type QueuePage,
  type RepositoryAddResult,
  type RepositoryRemoveResult,
  type SessionArchiveManifest,
  type TasksPage,
  type WorkspaceStatesPage,
} from '../../../domain/data-platform/src/contract.js'
import { dataAccessTestKeys } from '../../support/data-access/harness.js'

interface IsolatedHostHandle {
  root: string
  pgUrl: string
  url: string
  managementToken: string
  callToken: string
  queryPg: <T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>
  call: (componentId: string, input: unknown, accessToken?: string) => Promise<{ status: number; body: Record<string, unknown> }>
  ok: <T = Record<string, unknown>>(componentId: string, input: unknown, accessToken: string | undefined, check: Assertions) => Promise<T>
  register: (username: string, check: Assertions) => Promise<{ userId: string; accessToken: string; username: string }>
  uploadVerifiedObject: (accessToken: string, bytes: Buffer, channel: string, check: Assertions) => Promise<{ sha256: string; size: number }>
  close: () => Promise<void>
}

async function startIsolatedBusinessHost(options: {
  prefix: string
  components: readonly ServerComponentId[]
  objectStorageComponents?: readonly ServerComponentId[]
  recordTelemetry?: (record: TelemetryRecord) => void
  env?: Record<string, string | undefined>
  beforeApply?: (hostUrl: string, callToken: string) => void
}): Promise<IsolatedHostHandle> {
  const root = await mkdtemp(join(realpathSync(tmpdir()), `dp-b-hook-${options.prefix}-`))
  let db: Awaited<ReturnType<typeof createIsolatedDatabase>> | undefined
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let inspectPool: Pool | undefined
  const envKeys = [
    'ICODE_DATA_PLATFORM_TRUSTED_SUBJECT',
    'ICODE_DATA_PLATFORM_INTERNAL_CALLERS',
    'ICODE_DATA_PLATFORM_TENANT',
    'ICODE_DATA_ACCESS_DP_SERVER_URL',
    'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
    'ICODE_BUSINESS_CALL_TOKEN',
    'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS',
    'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS',
    'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS',
    ...Object.keys(options.env ?? {}),
  ]
  const { restore: restoreEnv } = saveEnv(envKeys)

  const close = () => closeBoundaryResources(
    () => inspectPool?.end(), () => host?.close(), () => db?.drop(),
    restoreEnv, () => rm(root, { recursive: true, force: true }),
  )

  try {
    db = await createIsolatedDatabase()
    const managementToken = `mgmt-${randomBytes(8).toString('hex')}`
    const callToken = `call-${randomBytes(8).toString('hex')}`

    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }

    const storageComponents = options.objectStorageComponents ?? ['account-access-server', 'data-platform-server']
    const bindings = Object.fromEntries(storageComponents.map(componentId => {
      const permissions: ObjectStoragePermission[] = componentId === 'account-access-server'
        ? ['upload', 'download', 'stat', 'delete']
        : ['upload', 'download', 'stat']
      return [
        componentId,
        componentId === 'account-access-server'
          ? { store: 'local', permissions, maxUploadBytes: 2_097_152, maxAccessTtlSeconds: 60 }
          : { store: 'local', permissions, maxUploadBytes: 64 * 1024 * 1024, maxAccessTtlSeconds: 300 },
      ]
    }))

    host = await createBusinessHost({
      dataDir: join(root, 'service'),
      token: managementToken,
      callToken,
      publicKey: dataAccessTestKeys.publicKey,
      authorizerComponentId: 'account-access-server',
      pg: { url: db.pgUrl, maxConnections: 8 },
      ...(options.recordTelemetry ? { recordTelemetry: options.recordTelemetry } : {}),
      objectStorage: {
        schemaVersion: 1,
        stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: `${options.prefix}/` } },
        bindings,
      },
    })

    options.beforeApply?.(host.url, callToken)

    await applyServerComponents(host.url, managementToken, options.components)

    inspectPool = new Pool({ connectionString: db.pgUrl, max: 2 })

    const call = async (componentId: string, input: unknown, accessToken?: string) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      }
      traceHeaders(headers)
      const response = await fetch(`${host!.url}/business/${componentId}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input }),
      })
      const text = await response.text()
      let body: Record<string, unknown>
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        body = { raw: text }
      }
      return { status: response.status, body }
    }

    const ok = async <T = Record<string, unknown>>(
      componentId: string,
      input: unknown,
      accessToken: string | undefined,
      check: Assertions,
    ): Promise<T> => {
      const response = await call(componentId, input, accessToken)
      check.equal(response.status, 200, `${componentId} ${JSON.stringify(response.body)}`)
      return response.body as T
    }

    const register = async (username: string, check: Assertions) => {
      const account = await ok<{ userId: string; accessToken: string }>(
        'account-access-server',
        { action: 'register', username, password: `${username}-password-123` },
        undefined,
        check,
      )
      return { ...account, username }
    }

    const uploadVerifiedObject = async (accessToken: string, bytes: Buffer, channel: string, check: Assertions) => {
      const digest = sha256Hex(bytes)
      const begun = await ok<{
        items: Array<{
          sha256: string
          status: 'stored' | 'ticket'
          uploadId?: string
          ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] }
        }>
      }>('data-platform-server', {
        action: 'object.begin',
        objects: [{ sha256: digest, sizeBytes: bytes.length, channel }],
      }, accessToken, check)
      const item = begun.items[0]!
      if (item.status === 'ticket') {
        const upload = await fetch(item.ticket!.url, {
          method: item.ticket!.method,
          headers: item.ticket!.headers,
          body: bytes as Uint8Array<ArrayBuffer>,
        })
        check.ok(item.ticket!.successStatuses.includes(upload.status), `upload status ${upload.status}`)
        await upload.body?.cancel()
        const verified = await ok<{ items: Array<{ status: string }> }>('data-platform-server', {
          action: 'object.verify',
          items: [{ sha256: digest, uploadId: item.uploadId }],
        }, accessToken, check)
        check.equal(verified.items[0]?.status, 'verified')
      }
      return { sha256: digest, size: bytes.length }
    }

    return {
      root,
      pgUrl: db.pgUrl,
      url: host.url,
      managementToken,
      callToken,
      queryPg: async <T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) => {
        const result = await inspectPool!.query(text, values)
        return result.rows as T[]
      },
      call,
      ok,
      register,
      uploadVerifiedObject,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

async function initTempGitRepo(
  parent: string,
  name: string,
  options: { remote?: string; ignoredFiles?: boolean; dirtyWorktree?: boolean } = {},
): Promise<{ root: string; identity: string; headSha: string; treeSha: string }> {
  const dir = join(parent, name)
  await mkdir(join(dir, 'src'), { recursive: true })
  const runGit = (args: string[]) => runExecFile('git', args, { cwd: dir })
  await runGit(['init', '--quiet'])
  await runGit(['config', 'user.name', 'Hook Boundary User'])
  await runGit(['config', 'user.email', 'hook-boundary@example.test'])
  await runGit(['config', 'core.autocrlf', 'false'])
  await runGit(['config', 'commit.gpgsign', 'false'])
  if (options.remote) await runGit(['remote', 'add', 'origin', options.remote])
  await writeFile(join(dir, 'README.md'), `# ${name}\n`, 'utf8')
  if (options.ignoredFiles) {
    await writeFile(join(dir, '.gitignore'), 'build-cache/\n*.log\n', 'utf8')
  }
  await runGit(['add', '-A'])
  await runGit(['commit', '-m', 'initial commit'])
  const headSha = (await runGit(['rev-parse', 'HEAD'])).stdout.trim()
  const treeSha = (await runGit(['rev-parse', 'HEAD^{tree}'])).stdout.trim()
  if (options.ignoredFiles) {
    await mkdir(join(dir, 'build-cache'), { recursive: true })
    await writeFile(join(dir, 'build-cache', 'artifact.tmp'), 'cached\n', 'utf8')
    await writeFile(join(dir, 'debug.log'), 'trace line\n', 'utf8')
  }
  if (options.dirtyWorktree) {
    await writeFile(join(dir, 'staged-file.txt'), 'staged line\n', 'utf8')
    await runGit(['add', 'staged-file.txt'])
    await writeFile(join(dir, 'README.md'), `# ${name}\nworktree edit\n`, 'utf8')
    await writeFile(join(dir, 'untracked-note.txt'), 'untracked content\n', 'utf8')
  }
  const realRoot = await realpath(dir)
  const commonDir = await realpath(join(realRoot, '.git'))
  const normalized = process.platform === 'win32' ? commonDir.toLowerCase() : commonDir
  return { root: realRoot, identity: sha256Hex(normalized), headSha, treeSha }
}

interface StatefulHookRecord {
  registrationId: string
  owner: string
  target: Record<string, unknown>
  revision: string
  state: 'configured' | 'drifted' | 'missing' | 'conflict'
  enabled: boolean
  source: string
  definition: Record<string, unknown>
  delivery: Record<string, unknown>
}

interface StatefulHookManager {
  call: (input: Record<string, unknown>, callerOwner?: string) => Record<string, unknown>
  setDrift: (registrationId: string, state: 'configured' | 'drifted' | 'missing') => void
  pushExecution: (row: {
    id: string
    registrationId: string
    event: string
    state: 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled'
    startedAt: string
    endedAt?: string
    result?: Record<string, unknown>
  }) => void
  declaredRepos: () => string[]
  registrationIds: () => string[]
}

function createStatefulHookManager(icodeConfigRoot: string): StatefulHookManager {
  let revisionCounter = 1
  const nextRevision = () => sha256Hex(`hook-rev-${revisionCounter++}`)
  const icodeTarget: Record<string, unknown> = {
    tool: 'chrys',
    entry: icodeConfigRoot,
    target: icodeConfigRoot,
    configRoot: icodeConfigRoot,
    version: '0.28.0',
  }
  let gitRepos: string[] = []
  const records = new Map<string, StatefulHookRecord>()
  const executions: Array<Record<string, unknown>> = []

  const keyFor = (owner: string, target: Record<string, unknown>, registrationId: string) =>
    `${owner}:${String(target.tool)}:${String(target.configRoot ?? target.repo ?? '')}:${String(target.kind ?? '')}:${registrationId}`

  const targetMatches = (left: Record<string, unknown>, right: Record<string, unknown>) =>
    left.tool === right.tool && left.configRoot === right.configRoot && left.repo === right.repo && left.kind === right.kind

  const sourceFor = (target: Record<string, unknown>) =>
    target.tool === 'chrys'
      ? join(String(target.configRoot), 'hooks', 'hooks.yaml')
      : join(String(target.repo), '.git', 'hooks', String(target.kind ?? 'post-commit'))

  return {
    setDrift(registrationId, state) {
      for (const record of records.values()) {
        if (record.registrationId === registrationId) {
          record.state = state
          record.revision = nextRevision()
        }
      }
    },
    pushExecution(row) {
      executions.push(row)
    },
    declaredRepos: () => [...gitRepos],
    registrationIds: () => [...records.values()].map(item => item.registrationId).sort(),
    call(input, callerOwner = 'data-platform') {
      const action = String(input.action ?? '')
      if (action === 'hook.targets.list') {
        const targets = [
          { target: icodeTarget, label: 'iCode', writable: true },
          ...gitRepos.map(repo => ({
            target: { tool: 'git', kind: 'post-commit', repo },
            label: `${repo} post-commit`,
            writable: true,
          })),
        ]
        return { targets }
      }
      if (action === 'hook.targets.declare') {
        if (input.tool === 'git') {
          gitRepos = Array.isArray(input.repositories) ? input.repositories.map(String) : []
          return { repositories: [...gitRepos] }
        }
        return { ok: true }
      }
      if (action === 'hook.targets.probe') {
        return { usable: true, state: 'healthy' }
      }
      if (action === 'hooks.list') {
        const target = (input.target ?? {}) as Record<string, unknown>
        const matched = [...records.values()].filter(record => targetMatches(record.target, target))
        return {
          registrations: matched.map(record => ({
            registrationId: record.registrationId,
            owner: record.owner,
            revision: record.revision,
            state: record.state,
            enabled: record.enabled,
          })),
          revision: nextRevision(),
          source: sourceFor(target),
        }
      }
      if (action === 'hooks.plan-deliveries' || action === 'hooks.commit-deliveries') {
        const target = input.target as Record<string, unknown>
        const source = sourceFor(target)
        if (action === 'hooks.plan-deliveries') return { revision: nextRevision(), source, conflicts: [] }
        const deliveries = input.deliveries as StatefulHookRecord[]
        for (const item of deliveries) {
          const { registrationId, definition, delivery } = item
          records.set(keyFor(callerOwner, target, registrationId), {
            registrationId, definition, delivery, owner: callerOwner, target, source, revision: nextRevision(), state: 'configured', enabled: true,
          })
        }
        return { source, registered: deliveries.map(item => item.registrationId) }
      }
      if (action === 'hooks.register' || action === 'hooks.update') {
        const target = (input.target ?? {}) as Record<string, unknown>
        const registrationId = String(input.registrationId)
        const key = keyFor(callerOwner, target, registrationId)
        const existing = records.get(key)
        if (action === 'hooks.update' && existing && input.expectedRevision !== existing.revision) {
          throw new Error(`revision conflict for ${registrationId}`)
        }
        const revision = nextRevision()
        records.set(key, {
          registrationId,
          owner: callerOwner,
          target: { ...target },
          revision,
          state: 'configured',
          enabled: true,
          source: sourceFor(target),
          definition: (input.definition ?? {}) as Record<string, unknown>,
          delivery: (input.delivery ?? {}) as Record<string, unknown>,
        })
        return { registration: { registrationId }, revision }
      }
      if (action === 'hooks.remove') {
        const target = (input.target ?? {}) as Record<string, unknown>
        const registrationId = String(input.registrationId)
        const key = keyFor(callerOwner, target, registrationId)
        const existing = records.get(key)
        if (existing && input.expectedRevision !== existing.revision) {
          throw new Error(`revision conflict removing ${registrationId}`)
        }
        records.delete(key)
        return { revision: nextRevision() }
      }
      if (action === 'hooks.check') {
        const owned = [...records.values()].filter(record => record.owner === callerOwner)
        return {
          registrations: owned.map(record => ({
            registrationId: record.registrationId,
            owner: record.owner,
            revision: record.revision,
            state: record.state,
            enabled: record.enabled,
            target: record.target,
            source: record.source,
          })),
          healthy: owned.every(record => record.state === 'configured'),
        }
      }
      if (action === 'hooks.repair') {
        const target = (input.target ?? {}) as Record<string, unknown>
        const registrationId = String(input.registrationId)
        const key = keyFor(callerOwner, target, registrationId)
        const existing = records.get(key)
        if (!existing) throw new Error(`hook not found: ${registrationId}`)
        if (input.expectedRevision !== existing.revision) {
          throw new Error(`revision conflict repairing ${registrationId}`)
        }
        const repaired = existing.state !== 'configured'
        existing.state = 'configured'
        existing.revision = nextRevision()
        return { repaired, revision: existing.revision }
      }
      if (action === 'hooks.bindings') {
        const owned = [...records.values()].filter(record => record.owner === callerOwner)
        if (input.tool === 'chrys') {
          const hasIcode = owned.some(record => record.target.tool === 'chrys')
          return {
            bindings: hasIcode
              ? [{ tool: 'chrys', configRoot: icodeConfigRoot, state: 'healthy', revision: nextRevision() }]
              : [],
          }
        }
        const repoFilter = typeof input.repo === 'string' ? input.repo : undefined
        const seen = new Set<string>()
        const bindings: Array<Record<string, unknown>> = []
        for (const record of owned) {
          if (record.target.tool !== 'git') continue
          const repo = String(record.target.repo)
          const kind = String(record.target.kind)
          if (repoFilter !== undefined && repo !== repoFilter) continue
          const pair = `${repo}\0${kind}`
          if (seen.has(pair)) continue
          seen.add(pair)
          bindings.push({
            tool: 'git',
            repo,
            kind,
            state: gitRepos.includes(repo) ? 'healthy' : 'undeclared',
            revision: nextRevision(),
          })
        }
        return { bindings }
      }
      if (action === 'hooks.discard') {
        const discarded: Array<{ registrationId: string }> = []
        for (const [key, record] of [...records.entries()]) {
          if (record.owner !== callerOwner) continue
          if (input.tool === 'git' && record.target.tool === 'git' && record.target.repo === input.repo && record.target.kind === input.kind) {
            records.delete(key)
            discarded.push({ registrationId: record.registrationId })
          }
          if (input.tool === 'chrys' && record.target.tool === 'chrys' && record.target.configRoot === input.configRoot) {
            records.delete(key)
            discarded.push({ registrationId: record.registrationId })
          }
        }
        return { discarded, retired: [], revision: nextRevision() }
      }
      if (action === 'hooks.executions') {
        return { executions: [...executions] }
      }
      throw new Error(`unexpected hook-management action: ${action}`)
    },
  }
}

function createHostPeerCall(
  hostUrl: string,
  subject: string,
  accessToken: string,
  hookManager: StatefulHookManager,
  wrapAction?: (action: string, send: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  options: { callerOwner?: string; dataPlatform?: () => DataPlatformService | undefined; dpPeerCall?: () => CallClientPlugin | undefined } = {},
): CallClientPlugin {
  const identity = {
    contractVersion: 1 as const,
    subject,
    serviceBindingId: `sha256:${sha256Hex(new URL(hostUrl).href)}`,
  }
  return async (pluginId, input) => {
    const req = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    if (pluginId === 'account-access') {
      if (req.action === 'status') return { account: { signedIn: true, userId: subject, username: 'hook-owner' } }
      if (req.action === 'request-identity') return identity
      if (req.action === 'invoke' || req.action === 'invoke-bound') {
        const componentId = String(req.componentId)
        const inner = (req.input && typeof req.input === 'object' ? req.input : {}) as Record<string, unknown>
        const innerAction = typeof inner.action === 'string' ? inner.action : ''
        const send = async () => {
          const headers: Record<string, string> = {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          }
          traceHeaders(headers)
          const response = await fetch(`${hostUrl}/business/${componentId}/call`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ input: req.input }),
          })
          const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as Record<string, unknown>
          if (!response.ok) {
            throw new Error(`${String(body.error ?? 'business call failed')} (${response.status})`)
          }
          return body
        }
        return wrapAction ? await wrapAction(innerAction, send) : await send()
      }
      throw new Error(`unexpected account-access action: ${String(req.action)}`)
    }
    if (pluginId === 'data-platform') {
      const dp = options.dataPlatform?.()
      if (!dp) throw new Error('data-platform service is unavailable')
      return await dp.call(req, options.dpPeerCall?.())
    }
    if (pluginId === 'hook-management') {
      return hookManager.call(req, options.callerOwner ?? 'data-platform')
    }
    if (pluginId === 'agent-management') {
      if (req.action === 'session.capture.sources') return { sources: [] }
      if (req.action === 'work.instances') return { instances: [] }
      if (req.action === 'work.defaults') return {}
      return {}
    }
    if (pluginId === 'project-management') {
      if (req.action === 'binding.list') return { bindings: [] }
      if (req.action === 'domain.resolve-attribution') return { matched: false }
      return {}
    }
    throw new Error(`unexpected peer call: ${pluginId}:${String(req.action)}`)
  }
}

async function installAlignedPlatformFixture(dataDir: string): Promise<void> {
  await installClientPlatformFixture(dataDir, {}, currentClientPlatformApis)
  const platform = await readPlatformInventory(dataDir)
  const overrides = new Map<'client-core' | 'client-cli', { componentId: 'client-core' | 'client-cli'; version: string; sha256: string }>()
  for (const componentId of ['client-core', 'client-cli'] as const) {
    const version = declaredVersions.components[componentId]
    const bytes = Buffer.from(JSON.stringify({
      componentId,
      version,
      files: Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from('export {};').toString('base64')])),
      supportedUiApis: currentClientPlatformApis[componentId] ?? [...SUPPORTED_UI_API_VERSIONS],
    }))
    const reference = { componentId, version, sha256: sha256(bytes) }
    await stagePlatformComponent(dataDir, reference, bytes)
    overrides.set(componentId, reference)
  }
  await writePlatformInventory(
    dataDir,
    platform.components.map(item => {
      const replacement = overrides.get(item.componentId as 'client-core' | 'client-cli')
      return replacement ?? item
    }),
  )
}

interface TrimmedClientHarness {
  host: IsolatedHostHandle
  corePort: number
  gatewayUrl: string
  credential: string
  callCoreBundle: (bundleId: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>
  getContributions: () => Promise<{ bundles: Array<{ id: string; contributions?: Array<{ id: string; target?: string }> }> }>
  close: () => Promise<void>
}

async function startTrimmedClientStack(options: {
  prefix: string
  serverComponents: readonly ServerComponentId[]
  clientComponents: readonly ClientComponentId[]
  objectStorageComponents?: readonly ServerComponentId[]
  serverEnv?: Record<string, string | undefined>
  beforeServerApply?: (hostUrl: string, callToken: string) => void
}): Promise<TrimmedClientHarness> {
  const host = await startIsolatedBusinessHost({
    prefix: options.prefix,
    components: options.serverComponents,
    objectStorageComponents: options.objectStorageComponents,
    env: options.serverEnv,
    beforeApply: options.beforeServerApply,
  })
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  const credential = `trim-secret-${randomBytes(12).toString('hex')}`
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const clientDataDir = join(host.root, 'client-data')
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined

  const restoreClientEnv = () => {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }

  try {
    await installAlignedPlatformFixture(clientDataDir)
    const launcherPlan = sourceClientLauncherPlan(clientDataDir, 'http://127.0.0.1:45831')
    for (const [filePath, contents] of launcherPlan.files) {
      await writeFile(filePath, contents, 'utf8')
    }
    const initialBundles: Array<{ manifest: BundleArtifact['manifest']; artifactPath: string }> = []
    for (const componentId of options.clientComponents) {
      const artifact = await packClientCached(componentId)
      const bundleDir = join(host.root, 'bundles', componentId)
      await mkdir(bundleDir, { recursive: true })
      const manifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? ('teams' as const) }
      await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(manifest))
      for (const [name, text] of Object.entries(artifact.files)) {
        await writeFile(join(bundleDir, name), text)
      }
      initialBundles.push({ manifest, artifactPath: bundleDir })
    }
    core = await startCore({
      credential,
      dataDir: clientDataDir,
      businessUrl: host.url,
      sourceLauncher: launcherPlan.launcher,
      initialBundles,
    })
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, {
      installRoot: host.root,
      dataDir: clientDataDir,
      daemonUrl: `http://127.0.0.1:${core.port}`,
    })
    await once(gateway, 'listening')
    const gatewayPort = (gateway.address() as { port: number }).port
    const gatewayUrl = `http://127.0.0.1:${gatewayPort}`

    return {
      host,
      corePort: core.port,
      gatewayUrl,
      credential,
      callCoreBundle: async (bundleId, body) => {
        const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${bundleId}/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        })
        const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>
        return { status: response.status, body: parsed }
      },
      getContributions: async () => {
        const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/contributions`, {
          headers: { authorization: `Bearer ${credential}` },
        })
        return (await response.json()) as { bundles: Array<{ id: string; contributions?: Array<{ id: string; target?: string }> }> }
      },
      close: async () => {
        if (gateway) {
          gateway.closeAllConnections()
          await new Promise<void>(done => gateway!.close(() => done()))
          await gateway.closeTrace()
        }
        await core?.close()
        restoreClientEnv()
        await host.close()
      },
    }
  } catch (error) {
    if (gateway) {
      gateway.closeAllConnections()
      await new Promise<void>(done => gateway!.close(() => done()))
      await gateway.closeTrace()
    }
    await core?.close().catch(() => {})
    restoreClientEnv()
    await host.close()
    throw error
  }
}

flowTest('S1 boundary: black-box hook lifecycle, repository management, malformed payload rejection, and real delivery envelopes into BusinessHost PG', {
  category: 'business',
  timeout: 120_000,
}, async flow => {
  const records: TelemetryRecord[] = []
  const workspaceWitness = bindObservedOperation(flow, () => records, {
    name: 'data.server.workspace-state.put',
    componentId: 'data-platform-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'data-platform-server' },
      { name: 'service.business.call', componentId: 'data-platform-server' },
    ],
    checkpoints: {
      workspacePersisted: { event: 'operation.completed', attributes: { name: 'data.server.workspace-state.put' } },
    },
  })
  const afterTurnWitness = bindObservedOperation(flow, () => records, {
    name: 'data.server.session.put',
    componentId: 'data-platform-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'data-platform-server' },
      { name: 'service.business.call', componentId: 'data-platform-server' },
    ],
    checkpoints: {
      afterTurnPersisted: { event: 'operation.completed', attributes: { name: 'data.server.session.put' } },
    },
  })
  const sessionEndWitness = bindObservedOperation(flow, () => records, {
    name: 'data.server.session.put',
    componentId: 'data-platform-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'data-platform-server' },
      { name: 'service.business.call', componentId: 'data-platform-server' },
    ],
    checkpoints: {
      sessionEndPersisted: { event: 'operation.completed', attributes: { name: 'data.server.session.put' } },
    },
  })
  const adoptionWitness = bindObservedOperation(flow, () => records, {
    name: 'code-attribution.server.adoption.put',
    componentId: 'code-attribution-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'code-attribution-server' },
      { name: 'service.business.call', componentId: 'code-attribution-server' },
    ],
    checkpoints: {
      gitCommitSettled: { event: 'operation.completed', attributes: { name: 'code-attribution.server.adoption.put' } },
    },
  })

  const host = await startIsolatedBusinessHost({
    prefix: 's1-hooks',
    components: ['account-access-server', 'team-groups-server', 'project-management-server', 'data-platform-server', 'session-management-server', 'code-attribution-server'],
    recordTelemetry: record => records.push(record),
  })
  let client: Awaited<ReturnType<typeof startRealDataPlatformClient>> | undefined
  let caClient: Awaited<ReturnType<typeof startRealCodeAttributionClient>> | undefined

  try {
    let owner!: { userId: string; accessToken: string; username: string }
    await flow.precondition('Register owner account on isolated BusinessHost', async (check: Assertions) => {
      owner = await host.register('hook-owner', check)
    })

    const repoA = await initTempGitRepo(host.root, 'repo-alpha', {
      remote: 'https://codehub.example.test/team/repo-alpha.git',
      ignoredFiles: true,
      dirtyWorktree: true,
    })
    const repoB = await initTempGitRepo(host.root, 'repo-beta', {
      remote: 'https://codehub.example.test/team/repo-beta.git',
    })

    const icodeConfigRoot = join(host.root, 'icode-config')
    const sessionsRoot = join(host.root, 'icode-sessions')
    const clientDataDir = join(host.root, 'client-data')
    await mkdir(join(icodeConfigRoot, 'hooks'), { recursive: true })
    await mkdir(sessionsRoot, { recursive: true })

    const sessionId = randomUUID()
    const sessionDir = join(sessionsRoot, sessionId.replace(/-/g, '').slice(0, 12))
    const featureRelPath = 'src/hook-feature.ts'
    const featureAbsPath = join(repoA.root, featureRelPath)
    const featureContent = [
      'export function computeHookDelta(a: number, b: number): number {',
      '  const sum = a + b',
      '  return sum * 2',
      '}',
      '',
    ].join('\n')
    const turn1At = Date.now() - 15_000
    const writeSessionJson = async (turnCount: number, title: string) => {
      await mkdir(sessionDir, { recursive: true })
      const messages = turnCount === 1
        ? [
            { role: 'user', content: 'implement computeHookDelta' },
            { role: 'assistant', content: 'created src/hook-feature.ts' },
          ]
        : [
            { role: 'user', content: 'implement computeHookDelta' },
            { role: 'assistant', content: 'created src/hook-feature.ts' },
            { role: 'user', content: 'finalize and summarize' },
            { role: 'assistant', content: 'done summarizing hook feature' },
          ]
      await writeFile(
        join(sessionDir, 'session.json'),
        JSON.stringify({
          meta: {
            session_id: sessionId,
            schema_version: 1,
            app_version: '0.28.0',
            title,
            turn_count: turnCount,
            message_count: messages.length,
            total_tokens: turnCount * 320,
            primary_cwd: repoA.root,
            created_at: new Date(turn1At).toISOString(),
            updated_at: new Date().toISOString(),
          },
          state: {
            turn_counter: turnCount,
            messages,
            chrys_mutations: {
              turns: [{
                turn_id: 1,
                mutations: [{
                  path: featureAbsPath,
                  operation: 'create',
                  source: 'write_file',
                  after_hash: sha256Hex(featureContent),
                  t_end: turn1At,
                }],
              }],
            },
          },
        }),
        'utf8',
      )
    }

    const caDataDir = join(host.root, 'ca-client-data')
    const hookManager = createStatefulHookManager(icodeConfigRoot)
    const pendingWitnesses = new Map<string, Array<{ run: <T>(body: () => T) => T }>>([
      ['workspace-state.put', [workspaceWitness]],
      ['session.put', [afterTurnWitness, sessionEndWitness]],
      ['adoption.put', [adoptionWitness]],
    ])
    const wrapAction = async (action: string, send: () => Promise<Record<string, unknown>>) => {
      const queue = pendingWitnesses.get(action)
      const next = queue?.shift()
      return next ? await next.run(send) : await send()
    }
    const peerCall = createHostPeerCall(host.url, owner.userId, owner.accessToken, hookManager, wrapAction, {
      callerOwner: 'data-platform',
    })
    const caPeerCall = createHostPeerCall(host.url, owner.userId, owner.accessToken, hookManager, wrapAction, {
      callerOwner: 'code-attribution',
      dataPlatform: () => client?.service,
      dpPeerCall: () => peerCall,
    })
    client = await startRealDataPlatformClient(clientDataDir, { businessUrl: host.url, dependencies: { call: peerCall }, version: '1.0.0-boundary-hook' })
    caClient = await startRealCodeAttributionClient(caDataDir, { businessUrl: host.url, dependencies: { call: caPeerCall }, version: '1.0.0-boundary-hook' })
    const callClient = <T = unknown>(input: unknown) => client!.service.call(input, peerCall) as Promise<T>
    const callCaClient = <T = unknown>(input: unknown) => caClient!.service.call(input, caPeerCall) as Promise<T>

    let gitRegId = ''

    await flow.precondition('Hook lifecycle: consent gate, repository add/remove, install, inspect, executions, repair, and malformed payload rejections', async (check: Assertions) => {
      const configured = await callClient<CollectionResult>({
        action: 'collection.configure',
        sessionsRoot,
        icodeConfigRoot,
      })
      check.equal(configured.collection.sessionsRoot, sessionsRoot)
      check.equal(configured.collection.icodeConfigRoot, icodeConfigRoot)

      const disabled = await callClient<ConsentResult>({ action: 'consent.set', enabled: false })
      check.equal(disabled.consent.enabled, false)
      await check.rejects(callClient({ action: 'hooks.install' }), /采集授权未开启/)
      await check.rejects(callCaClient({ action: 'hooks.install' }), /采集授权未开启/)

      const abortedGitDelivery = await callCaClient<{ outcome: string; reason: string }>({
        action: 'code-attribution.git-commit',
        event: 'post-commit',
        target: repoA.root,
      })
      check.equal(abortedGitDelivery.outcome, 'git-commit-aborted')
      check.equal(abortedGitDelivery.reason, 'consent-disabled')

      const enabled = await callClient<ConsentResult>({ action: 'consent.set', enabled: true })
      check.equal(enabled.consent.enabled, true)
      check.equal(enabled.hooks.outcome, 'registered')

      const addedA = await callClient<RepositoryAddResult>({ action: 'hooks.repository.add', path: repoA.root })
      check.ok(addedA.repositories.includes(repoA.root))
      const addedB = await callClient<RepositoryAddResult>({ action: 'hooks.repository.add', path: repoB.root })
      check.equal(addedB.repositories.length, 2)
      check.ok(addedB.repositories.includes(repoB.root))
      check.equal(addedB.hooks.state, 'healthy')

      const removedB = await callClient<RepositoryRemoveResult>({ action: 'hooks.repository.remove', path: repoB.root })
      check.equal(removedB.repository, repoB.root)
      check.equal(removedB.removed, 0)
      check.deepEqual(removedB.repositories, [repoA.root])

      const installed = await callClient<HooksResult>({ action: 'hooks.install' })
      check.equal(installed.hooks.icode.state, 'installed')
      check.equal(installed.hooks.icode.entries, 3)
      check.equal(installed.hooks.icode.expected, 3)

      const caInstalled = await callCaClient<{ repositories: number; installed: number; mode: string }>({ action: 'hooks.install' })
      check.equal(caInstalled.repositories, 1)
      check.equal(caInstalled.installed, 1)
      check.equal(caInstalled.mode, 'teams')
      gitRegId = `git-${sha256Hex(repoA.root).slice(0, 16)}-post-commit`
      check.ok(hookManager.registrationIds().includes(gitRegId))

      const inspected = await callClient<HookInspection>({ action: 'hooks.inspect', refresh: true })
      check.equal(inspected.state, 'healthy')
      check.equal(inspected.icodeBound, true)
      const slugs = inspected.entries.filter(entry => entry.tool === 'chrys').map(entry => entry.registrationId).sort()
      check.deepEqual(slugs, ['after-turn', 'session-end', 'session-start'])

      hookManager.pushExecution({
        id: 'exec-1',
        registrationId: 'session-start',
        event: 'session_start',
        state: 'completed',
        startedAt: '2026-12-26T08:00:00.000Z',
        endedAt: '2026-12-26T08:00:00.120Z',
      })
      hookManager.pushExecution({
        id: 'exec-2',
        registrationId: 'after-turn',
        event: 'after_turn',
        state: 'failed',
        startedAt: '2026-12-26T08:01:00.000Z',
        endedAt: '2026-12-26T08:01:00.500Z',
        result: { exitCode: 12 },
      })
      const executions = await callClient<HookExecutionsResult>({ action: 'hooks.executions' })
      check.equal(executions.total, 2)
      check.equal(executions.executions[0]?.id, 'exec-2')
      check.equal(executions.executions[0]?.detail, '退出码 12')
      check.equal(executions.executions[1]?.id, 'exec-1')

      hookManager.setDrift('after-turn', 'drifted')
      const drifted = await callClient<HookInspection>({ action: 'hooks.inspect', refresh: true })
      check.equal(drifted.state, 'attention')
      const driftedEntry = drifted.entries.find(entry => entry.registrationId === 'after-turn')
      check.equal(driftedEntry?.state, 'drifted')
      check.ok(driftedEntry?.repair !== undefined)

      const repaired = await callClient<HookRepairResult>({
        action: 'hooks.repair',
        registrationId: 'after-turn',
        target: driftedEntry!.repair!.target,
        expectedRevision: driftedEntry!.repair!.expectedRevision,
      })
      check.equal(repaired.repaired, true)
      check.equal(repaired.hooks.state, 'healthy')

      await check.rejects(callClient({ action: 'data-platform.hook-event' }), /event name/)
      await check.rejects(callClient({ action: 'data-platform.hook-event', event: '' }), /event name/)
      await check.rejects(callClient({ action: 'data-platform.hook-event', event: 'x'.repeat(129) }), /event name/)
      await check.rejects(callClient({ action: 'data-platform.hook-event', event: 'session_start', auth: 123 }), /auth/)
      await check.rejects(callClient({ action: 'data-platform.git-commit', event: 'post-commit', target: repoA.root }), /unknown action/)
      await check.rejects(callCaClient({ action: 'code-attribution.git-commit' }), /event name/)
      await check.rejects(callCaClient({ action: 'code-attribution.git-commit', event: '' }), /event name/)
      await check.rejects(callCaClient({ action: 'code-attribution.git-commit', event: 'x'.repeat(129) }), /event name/)
      await check.rejects(
        callClient({ action: 'hooks.repair', registrationId: 'INVALID!', target: {}, expectedRevision: 'bad' }),
        /invalid data-platform command/,
      )
      const unknownRepoCommit = await callCaClient<{ outcome: string; count: number; reason: string }>({
        action: 'code-attribution.git-commit',
        event: 'post-commit',
        registrationId: 'git-0000000000000000-post-commit',
      })
      check.equal(unknownRepoCommit.outcome, 'repo-unknown')
      check.equal(unknownRepoCommit.reason, 'unregistered-repository')
      check.equal(unknownRepoCommit.count, 1)
    })

    const waitCategoryIdle = async (category: 'workspace' | 'session') => {
      await waitFor(
        async () => {
          const page = await callClient<TasksPage>({ action: 'tasks.list', category })
          const stats = page.status.categories[category]
          return stats.queued + stats.running
        },
        remaining => remaining === 0,
        `${category} tasks settle`,
        15_000,
      )
    }

    await workspaceWitness.checkpoint('workspacePersisted', async (check: Assertions) => {
      const startDelivery = await callClient<{ recorded: boolean; trigger: boolean; repositories: number }>({
        action: 'data-platform.hook-event',
        event: 'session_start',
        payload: { session_id: sessionId, cwd: repoA.root, timestamp: new Date(turn1At).toISOString() },
      })
      check.equal(startDelivery.recorded, true)
      check.equal(startDelivery.trigger, true)

      await waitCategoryIdle('workspace')
      const flushed = await callClient<FlushResult>({ action: 'flush', budgetMs: 15_000 })
      check.ok(flushed.uploaded >= 1, `expected workspace-state upload: ${JSON.stringify(flushed)}`)

      const listed = await host.ok<WorkspaceStatesPage>(
        'data-platform-server',
        { action: 'workspaceStates.list', sessionId },
        owner.accessToken,
        check,
      )
      check.equal(listed.items.length, 1)
      check.equal(listed.items[0]?.repositoryIdentity, repoA.identity)
      check.equal(listed.items[0]?.headSha, repoA.headSha)
      check.equal(listed.items[0]?.stagedEntries, 1)
      check.equal(listed.items[0]?.worktreeEntries, 1)
      check.equal(listed.items[0]?.untrackedEntries, 1)
      check.equal(listed.items[0]?.ignored?.count, 2)
      check.equal(listed.items[0]?.body.state, 'verified')

      const pgRows = await host.queryPg<{ external_session_id: string; user_id: string; complete: boolean }>(
        'SELECT external_session_id, user_id, complete FROM data_platform_shared.workspace_states WHERE external_session_id = $1',
        [sessionId],
      )
      check.equal(pgRows.length, 1)
      check.equal(pgRows[0]?.user_id, owner.userId)
      check.equal(pgRows[0]?.complete, true)
    })

    await afterTurnWitness.checkpoint('afterTurnPersisted', async (check: Assertions) => {
      await writeSessionJson(1, 'Hook Boundary Session Turn 1')
      const turnDelivery = await callClient<{ recorded: boolean; trigger: boolean; repositories: number }>({
        action: 'data-platform.hook-event',
        event: 'after_turn',
        payload: { session_id: sessionId, cwd: repoA.root, timestamp: new Date().toISOString() },
      })
      check.equal(turnDelivery.recorded, true)
      check.equal(turnDelivery.trigger, true)

      await waitCategoryIdle('session')
      const flushed = await callClient<FlushResult>({ action: 'flush', budgetMs: 15_000 })
      check.ok(flushed.uploaded >= 1, `expected after_turn session upload: ${JSON.stringify(flushed)}`)

      const sessions = await host.ok<{ items: Array<{ sessionId: string; title?: string; turns: number; messages: number }> }>(
        'data-platform-server',
        { action: 'sessions.list', limit: 20 },
        owner.accessToken,
        check,
      )
      const matched = sessions.items.find(item => item.sessionId === sessionId)
      check.ok(matched !== undefined)
      check.equal(matched?.title, 'Hook Boundary Session Turn 1')
      check.equal(matched?.turns, 1)
      check.equal(matched?.messages, 2)
    })

    await sessionEndWitness.checkpoint('sessionEndPersisted', async (check: Assertions) => {
      await writeSessionJson(2, 'Hook Boundary Session Final')
      const endDelivery = await callClient<{ recorded: boolean; trigger: boolean; repositories: number }>({
        action: 'data-platform.hook-event',
        event: 'session_end',
        payload: { session_id: sessionId, cwd: repoA.root, timestamp: new Date().toISOString() },
      })
      check.equal(endDelivery.recorded, true)
      check.equal(endDelivery.trigger, true)

      await waitCategoryIdle('session')
      const queuedBeforeFlush = await callClient<QueuePage>({ action: 'queue.list', state: 'prepared' })
      check.ok(
        queuedBeforeFlush.items.some(item => item.kind === 'session' && item.sessionId === sessionId),
        `session_end must admit a session task and enqueue the updated session before flush: ${JSON.stringify(queuedBeforeFlush.items)}`,
      )

      const diag = await callClient<DiagnosticsResult>({ action: 'diagnostics' })
      check.equal(diag.journal.state, 'counted')

      const flushed = await callClient<FlushResult>({ action: 'flush', budgetMs: 15_000 })
      check.ok(flushed.uploaded >= 1, `expected session_end flush upload: ${JSON.stringify(flushed)}`)

      const sessions = await host.ok<{ items: Array<{ sessionId: string; title?: string; turns: number; messages: number }> }>(
        'data-platform-server',
        { action: 'sessions.list', limit: 20 },
        owner.accessToken,
        check,
      )
      const matched = sessions.items.find(item => item.sessionId === sessionId)
      check.equal(matched?.title, 'Hook Boundary Session Final')
      check.equal(matched?.turns, 2)
      check.equal(matched?.messages, 4)
    })

    await adoptionWitness.checkpoint('gitCommitSettled', async (check: Assertions) => {
      await writeFile(featureAbsPath, featureContent, 'utf8')
      await runExecFile('git', ['add', featureRelPath], { cwd: repoA.root })
      await runExecFile('git', ['commit', '-m', 'feat: commit AI hook output'], { cwd: repoA.root })
      const committedSha = (await runExecFile('git', ['rev-parse', 'HEAD'], { cwd: repoA.root })).stdout.trim()

      const gitDelivery = await callCaClient<{ outcome: string; repositories?: number; matched?: number; uploaded?: number }>({
        action: 'code-attribution.git-commit',
        event: 'post-commit',
        registrationId: gitRegId,
      })
      check.equal(gitDelivery.outcome, 'git-commit-settled')
      check.equal(gitDelivery.repositories, 1)
      check.ok((gitDelivery.uploaded ?? 0) >= 1, `expected commit+adoption upload: ${JSON.stringify(gitDelivery)}`)

      const adoptions = await host.ok<{ items: Array<{ commitSha: string; path: string; sessionId: string; match: string; adoptedLines: number }> }>(
        'code-attribution-server',
        { action: 'adoptions.list', repositoryIdentity: repoA.identity, commitSha: committedSha },
        owner.accessToken,
        check,
      )
      check.equal(adoptions.items.length, 1)
      check.equal(adoptions.items[0]?.path, featureRelPath)
      check.equal(adoptions.items[0]?.sessionId, sessionId)
      check.equal(adoptions.items[0]?.match, 'file_exact')
      check.ok((adoptions.items[0]?.adoptedLines ?? 0) >= 4)

      const commitRows = await host.queryPg<{ commit_sha: string; observation_outcome: string; evidence_origin: string; time_basis: string }>(
        'SELECT commit_sha, observation_outcome, evidence_origin, time_basis FROM code_attribution.commit_bindings WHERE repository_identity = $1 AND commit_sha = $2',
        [repoA.identity, committedSha],
      )
      check.equal(commitRows.length, 1)
      check.equal(commitRows[0]?.observation_outcome, 'matched')
      check.equal(commitRows[0]?.evidence_origin, 'backfill')
      check.equal(commitRows[0]?.time_basis, 'reflog')

      const caRemoved = await callCaClient<{ removed: number }>({ action: 'hooks.remove' })
      check.equal(caRemoved.removed, 1)
      const removed = await callClient<HooksResult>({ action: 'hooks.remove' })
      check.equal(removed.hooks.icode.state, 'missing')
      check.equal(removed.hooks.icode.entries, 0)
      check.deepEqual(hookManager.registrationIds(), [])
    })
  } finally {
    await caClient?.dispose()
    await client?.dispose()
    await host.close()
  }
})

flowTest('S2 boundary: all four auxiliary observations (workspace_states, agent_config, side_questions, session archive & rollback) enforce auth, validation, idempotency, persistence, and isolation probes', {
  category: 'business',
  timeout: 120_000,
}, async flow => {
  const records: TelemetryRecord[] = []
  const makeServerWitness = (action: string, checkpointKey: string) => bindObservedOperation(flow, () => records, {
    name: `data.server.${action}`,
    componentId: 'data-platform-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'data-platform-server' },
      { name: 'service.business.call', componentId: 'data-platform-server' },
    ],
    checkpoints: {
      [checkpointKey]: { event: 'operation.completed', attributes: { name: `data.server.${action}` } },
    },
  })

  const wsWitness = makeServerWitness('workspace-state.put', 'workspaceState')
  const configWitness = makeServerWitness('agent_config.put', 'agentConfig')
  const sideQuestionWitness = makeServerWitness('side_question.put', 'sideQuestion')
  const archiveWitness = makeServerWitness('session.archive.put', 'archive')
  const rollbackWitness = makeServerWitness('session.rollback.put', 'rollback')

  const host = await startIsolatedBusinessHost({
    prefix: 's2-aux-obs',
    components: ['account-access-server', 'team-groups-server', 'project-management-server', 'data-platform-server'],
    recordTelemetry: record => records.push(record),
  })

  try {
    let owner!: { userId: string; accessToken: string; username: string }
    let outsider!: { userId: string; accessToken: string; username: string }
    const ownerSessionId = `aux-owner-${randomUUID()}`
    const archiveSessionId = `aux-archive-${randomUUID()}`
    const crossWriteProbeSessionId = `aux-probe-${randomUUID()}`

    await flow.precondition('Register owner and outsider accounts and seed owner session', async (check: Assertions) => {
      owner = await host.register('aux-owner', check)
      outsider = await host.register('aux-outsider', check)

      const snapBytes = Buffer.from(JSON.stringify({ meta: { session_id: ownerSessionId }, state: { messages: [] } }), 'utf8')
      const snapObj = await host.uploadVerifiedObject(owner.accessToken, snapBytes, 'session', check)
      const sessionStored = await host.ok<{ outcome: string }>('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: ownerSessionId,
        generation: 0,
        sequence: 1,
        contentHash: snapObj.sha256,
        snapshot: { sha256: snapObj.sha256, size: snapObj.size },
        turns: [{ turnNumber: 1, turnId: 't-1', durationMs: 80, endReason: 'completed' }],
        meta: { schemaVersion: 1, title: 'Owner Aux Session', turnCount: 1, messageCount: 2, totalTokens: 100 },
      }, owner.accessToken, check)
      check.equal(sessionStored.outcome, 'stored')
    })

    await wsWitness.checkpoint('workspaceState', async (check: Assertions) => {
      const repoIdentity = sha256Hex('workspace-state-repo-a')
      const wsBlobBytes = Buffer.from('IGWS-boundary-workspace-mirror-payload', 'utf8')
      const wsBlob = await host.uploadVerifiedObject(owner.accessToken, wsBlobBytes, 'workspace_state', check)

      const validPayload = {
        action: 'workspace-state.put',
        schema: 'workspace-state/1.0',
        sessionId: ownerSessionId,
        repositoryIdentity: repoIdentity,
        repositoryRootDigest: sha256Hex('/workspace/repo-a'),
        headSha: 'a'.repeat(40),
        headTreeSha: 'b'.repeat(40),
        branch: 'main',
        detached: false,
        remoteKind: 'origin',
        counts: { staged: 2, worktree: 1, untracked: 3, omitted: 0 },
        complete: true,
        sessionStartedAt: '2026-12-26T06:00:00.000Z',
        capturedAt: '2026-12-26T06:00:02.000Z',
        captureDurationMs: 42,
        ignored: { count: 2, truncated: false, entries: [{ path: 'dist', kind: 'dir' }, { path: 'app.log', kind: 'file' }] },
        blob: { sha256: wsBlob.sha256, size: wsBlob.size },
      }

      check.equal((await host.call('data-platform-server', validPayload)).status, 401)
      check.equal((await host.call('data-platform-server', { action: 'workspaceStates.list', sessionId: ownerSessionId })).status, 401)

      check.equal((await host.call('data-platform-server', { ...validPayload, remoteKind: 'invalid' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, counts: { staged: -1, worktree: 0, untracked: 0, omitted: 0 } }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, blob: { sha256: 'f'.repeat(64), size: 99 } }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, ignored: { count: 1, truncated: false, entries: [{ path: 'a', kind: 'file' }, { path: 'b', kind: 'dir' }] } }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { action: 'workspaceStates.list' }, owner.accessToken)).status, 400)

      const first = await wsWitness.run(() => host.ok<{ outcome: string }>('data-platform-server', validPayload, owner.accessToken, check))
      check.equal(first.outcome, 'stored')
      const replay = await host.ok<{ outcome: string }>('data-platform-server', validPayload, owner.accessToken, check)
      check.equal(replay.outcome, 'duplicate')

      const outsiderCfgObj = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from(JSON.stringify({ schema: 'agent-config/2.0', runtime: { appVersion: '0.28.0' }, outsider: true }), 'utf8'), 'agent_config', check)
      const outsiderCfgPut = await host.call(
        'data-platform-server',
        {
          ...validPayload,
          contentHash: outsiderCfgObj.sha256,
          agentConfig: { sha256: outsiderCfgObj.sha256, size: outsiderCfgObj.size },
        },
        outsider.accessToken,
      )
      check.equal(outsiderCfgPut.status, 403, 'outsider must receive 403 on agent_config.put for another user session')

      const ownerList = await host.ok<WorkspaceStatesPage>(
        'data-platform-server',
        { action: 'workspaceStates.list', sessionId: ownerSessionId },
        owner.accessToken,
        check,
      )
      check.equal(ownerList.sessionId, ownerSessionId)
      check.equal(ownerList.items.length, 1)
      check.equal(ownerList.items[0]?.repositoryIdentity, repoIdentity)
      check.equal(ownerList.items[0]?.branch, 'main')
      check.equal(ownerList.items[0]?.ignored?.count, 2)
      check.equal(ownerList.items[0]?.body.sha256, wsBlob.sha256)
      check.equal(ownerList.items[0]?.body.state, 'verified')

      const ownerDownload = await host.ok<{ ticket: { url: string; method: string; headers?: Record<string, string> } }>(
        'data-platform-server',
        { action: 'body.download', sessionId: ownerSessionId, role: 'workspaceState', repositoryIdentity: repoIdentity },
        owner.accessToken,
        check,
      )
      const bodyResp = await fetch(ownerDownload.ticket.url, {
        method: ownerDownload.ticket.method,
        headers: ownerDownload.ticket.headers,
      })
      check.equal(bodyResp.status, 200)
      check.equal(Buffer.from(await bodyResp.arrayBuffer()).toString('utf8'), wsBlobBytes.toString('utf8'))

      const outsiderDownload = await host.call(
        'data-platform-server',
        { action: 'body.download', sessionId: ownerSessionId, role: 'workspaceState', repositoryIdentity: repoIdentity },
        outsider.accessToken,
      )
      check.equal(outsiderDownload.status, 403)

      const outsiderList = await host.call(
        'data-platform-server',
        { action: 'workspaceStates.list', sessionId: ownerSessionId },
        outsider.accessToken,
      )
      check.equal(outsiderList.status, 403, 'outsider must receive 403 on workspaceStates.list for another user session')

      const outsiderWsBlob = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from('outsider-ws-payload', 'utf8'), 'workspace_state', check)
      const outsiderWsPut = await host.call(
        'data-platform-server',
        {
          ...validPayload,
          repositoryIdentity: sha256Hex('outsider-hijack-repo'),
          blob: { sha256: outsiderWsBlob.sha256, size: outsiderWsBlob.size },
        },
        outsider.accessToken,
      )
      check.equal(outsiderWsPut.status, 403, 'outsider must receive 403 on workspace-state.put for another user session')

      const pgRows = await host.queryPg<{ user_id: string; body_sha256: string }>(
        'SELECT user_id, body_sha256 FROM data_platform_shared.workspace_states WHERE external_session_id = $1',
        [ownerSessionId],
      )
      check.equal(pgRows.length, 1)
      check.equal(pgRows[0]?.user_id, owner.userId)
      check.equal(pgRows[0]?.body_sha256, wsBlob.sha256)
    })

    await configWitness.checkpoint('agentConfig', async (check: Assertions) => {
      const cfgBytes = Buffer.from(JSON.stringify({ schema: 'agent-config/2.0', runtime: { appVersion: '0.28.0' }, redacted: ['apiKey'] }), 'utf8')
      const cfgObj = await host.uploadVerifiedObject(owner.accessToken, cfgBytes, 'agent_config', check)
      const validPayload = {
        action: 'agent_config.put',
        schema: 'agent-config/2.0',
        sessionId: ownerSessionId,
        contentHash: cfgObj.sha256,
        agentConfig: { sha256: cfgObj.sha256, size: cfgObj.size },
        workspaceKind: 'git',
        capturedAt: '2026-12-26T06:05:00.000Z',
      }

      check.equal((await host.call('data-platform-server', validPayload)).status, 401)
      check.equal((await host.call('data-platform-server', { ...validPayload, contentHash: '0'.repeat(64) }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, workspaceKind: 'mercurial' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, capturedAt: 'not-a-timestamp' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, contentHash: 'e'.repeat(64), agentConfig: { sha256: 'e'.repeat(64), size: 32 } }, owner.accessToken)).status, 400)

      const first = await configWitness.run(() => host.ok<{ outcome: string; contentHash: string; workspaceKind: string }>(
        'data-platform-server',
        validPayload,
        owner.accessToken,
        check,
      ))
      check.equal(first.outcome, 'stored')
      check.equal(first.contentHash, cfgObj.sha256)
      check.equal(first.workspaceKind, 'git')

      const replay = await host.ok<{ outcome: string }>('data-platform-server', validPayload, owner.accessToken, check)
      check.equal(replay.outcome, 'duplicate')

      const outsiderCfgObj = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from(JSON.stringify({ schema: 'agent-config/2.0', runtime: { appVersion: '0.28.0' }, outsider: true }), 'utf8'), 'agent_config', check)
      const outsiderCfgPut = await host.call(
        'data-platform-server',
        {
          ...validPayload,
          contentHash: outsiderCfgObj.sha256,
          agentConfig: { sha256: outsiderCfgObj.sha256, size: outsiderCfgObj.size },
        },
        outsider.accessToken,
      )
      check.equal(outsiderCfgPut.status, 403, 'outsider must receive 403 on agent_config.put for another user session')

      const pgRows = await host.queryPg<{ content_sha256: string; body_size_bytes: string | number; workspace_kind: string }>(
        'SELECT content_sha256, body_size_bytes, workspace_kind FROM data_platform_shared.agent_config_observations WHERE external_session_id = $1',
        [ownerSessionId],
      )
      check.equal(pgRows.length, 1)
      check.equal(pgRows[0]?.content_sha256, cfgObj.sha256)
      check.equal(Number(pgRows[0]?.body_size_bytes), cfgObj.size)
      check.equal(pgRows[0]?.workspace_kind, 'git')
    })

    await sideQuestionWitness.checkpoint('sideQuestion', async (check: Assertions) => {
      const makeEntry = (fields: {
        createdAt: string
        question: string
        answer: string
        capturedAt: string
        threadId?: string
        turnNumber?: number
        isMidTurn?: boolean
        lastItemId?: string
      }) => {
        const canonical = {
          createdAt: fields.createdAt,
          question: fields.question,
          answer: fields.answer,
          ...(fields.threadId === undefined ? {} : { threadId: fields.threadId }),
          ...(fields.turnNumber === undefined ? {} : { turnNumber: fields.turnNumber }),
          ...(fields.isMidTurn === undefined ? {} : { isMidTurn: fields.isMidTurn }),
          ...(fields.lastItemId === undefined ? {} : { lastItemId: fields.lastItemId }),
        }
        return {
          ...canonical,
          entryKey: sha256Hex(`${fields.createdAt}\u0000${fields.question}`),
          contentHash: sha256Hex(sideQuestionCanonicalFields(canonical)),
          capturedAt: fields.capturedAt,
        }
      }

      const baseEntry = makeEntry({
        createdAt: '2026-12-26T06:10:00.000Z',
        question: 'Why does PG isolation drop databases with FORCE?',
        answer: 'To terminate active pool connections before cleanup.',
        capturedAt: '2026-12-26T06:10:05.000Z',
        threadId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        turnNumber: 1,
        isMidTurn: true,
        lastItemId: 'item-17',
      })
      const validPayload = {
        action: 'side_question.put',
        schema: SIDE_QUESTION_SCHEMA,
        sessionId: ownerSessionId,
        items: [baseEntry],
      }

      check.equal((await host.call('data-platform-server', validPayload)).status, 401)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [{ ...baseEntry, contentHash: '0'.repeat(64) }] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [{ ...baseEntry, entryKey: '1'.repeat(64) }] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [baseEntry, baseEntry] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [{ ...baseEntry, createdAt: '2026-12-26T06:10:00' }] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [{ ...baseEntry, isMidTurn: undefined }] }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...validPayload, items: [{ ...baseEntry, question: 'bad\u0000nul' }] }, owner.accessToken)).status, 400)

      const first = await sideQuestionWitness.run(() => host.ok<{ outcome: string; sessionId: string; entries: number }>(
        'data-platform-server',
        validPayload,
        owner.accessToken,
        check,
      ))
      check.equal(first.outcome, 'stored')
      check.equal(first.sessionId, ownerSessionId)
      check.equal(first.entries, 1)

      const replay = await host.ok<{ outcome: string }>('data-platform-server', validPayload, owner.accessToken, check)
      check.equal(replay.outcome, 'duplicate')

      const outsiderCfgObj = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from(JSON.stringify({ schema: 'agent-config/2.0', runtime: { appVersion: '0.28.0' }, outsider: true }), 'utf8'), 'agent_config', check)
      const outsiderCfgPut = await host.call(
        'data-platform-server',
        {
          ...validPayload,
          contentHash: outsiderCfgObj.sha256,
          agentConfig: { sha256: outsiderCfgObj.sha256, size: outsiderCfgObj.size },
        },
        outsider.accessToken,
      )
      check.equal(outsiderCfgPut.status, 403, 'outsider must receive 403 on agent_config.put for another user session')

      const refinedEntry = makeEntry({
        createdAt: baseEntry.createdAt,
        question: baseEntry.question,
        answer: 'Updated answer after streaming completed.',
        capturedAt: '2026-12-26T06:10:15.000Z',
        threadId: baseEntry.threadId,
        turnNumber: 1,
        isMidTurn: false,
        lastItemId: 'item-18',
      })
      const updated = await host.ok<{ outcome: string }>(
        'data-platform-server',
        { action: 'side_question.put', schema: SIDE_QUESTION_SCHEMA, sessionId: ownerSessionId, items: [refinedEntry] },
        owner.accessToken,
        check,
      )
      check.equal(updated.outcome, 'stored')

      const staleEntry = makeEntry({
        createdAt: baseEntry.createdAt,
        question: baseEntry.question,
        answer: 'Stale delayed answer must not overwrite.',
        capturedAt: '2026-12-26T06:10:02.000Z',
        threadId: baseEntry.threadId,
        turnNumber: 1,
        isMidTurn: true,
        lastItemId: 'item-16',
      })
      await host.ok('data-platform-server', { action: 'side_question.put', schema: SIDE_QUESTION_SCHEMA, sessionId: ownerSessionId, items: [staleEntry] }, owner.accessToken, check)

      const outsiderSideEntry = makeEntry({
        createdAt: '2026-12-26T06:11:00.000Z',
        question: 'Cross-user injection attempt?',
        answer: 'Must be rejected with 403.',
        capturedAt: '2026-12-26T06:11:05.000Z',
      })
      const outsiderSideQPut = await host.call(
        'data-platform-server',
        { action: 'side_question.put', schema: SIDE_QUESTION_SCHEMA, sessionId: ownerSessionId, items: [outsiderSideEntry] },
        outsider.accessToken,
      )
      check.equal(outsiderSideQPut.status, 403, 'outsider must receive 403 on side_question.put for another user session')

      const pgRows = await host.queryPg<{ entry_key: string; answer: string; user_id: string; is_mid_turn: boolean }>(
        'SELECT entry_key, answer, user_id, is_mid_turn FROM data_platform_shared.side_questions WHERE external_session_id = $1',
        [ownerSessionId],
      )
      check.equal(pgRows.length, 1)
      check.equal(pgRows[0]?.entry_key, baseEntry.entryKey)
      check.equal(pgRows[0]?.answer, 'Updated answer after streaming completed.')
      check.equal(pgRows[0]?.user_id, owner.userId)
      check.equal(pgRows[0]?.is_mid_turn, false)
    })

    const archiveSnapBytes = Buffer.from(JSON.stringify({ meta: { session_id: archiveSessionId }, state: { turn_counter: 4 } }), 'utf8')
    const archiveDiffBytes = Buffer.from(JSON.stringify({ schema: 'code-change/1.0', files: ['a.ts', 'b.ts'] }), 'utf8')
    const rollbackSupersededBytes = Buffer.from(JSON.stringify({ schema: 'session-superseded/1.0', removedCount: 2 }), 'utf8')
    const rollbackDiffBytes = Buffer.from(JSON.stringify({ schema: 'code-change/1.0', files: ['b.ts'] }), 'utf8')

    let archiveSnap!: { sha256: string; size: number }
    let archiveDiff!: { sha256: string; size: number }
    let rollbackSuperseded!: { sha256: string; size: number }
    let rollbackDiff!: { sha256: string; size: number }

    await archiveWitness.checkpoint('archive', async (check: Assertions) => {
      archiveSnap = await host.uploadVerifiedObject(owner.accessToken, archiveSnapBytes, 'session-archive', check)
      archiveDiff = await host.uploadVerifiedObject(owner.accessToken, archiveDiffBytes, 'code-change', check)

      const archivePayload = {
        action: 'session.archive.put',
        schema: SESSION_ARCHIVE_SCHEMA,
        sessionId: archiveSessionId,
        generation: 1,
        branchId: 'branch-main',
        turn: 4,
        snapshot: { sha256: archiveSnap.sha256, size: archiveSnap.size },
        codeChange: { sha256: archiveDiff.sha256, size: archiveDiff.size, fileCount: 2 },
        capturedAt: '2026-12-26T06:20:00.000Z',
      }

      check.equal((await host.call('data-platform-server', archivePayload)).status, 401)
      check.equal((await host.call('data-platform-server', { action: 'session.archive.get', sessionId: archiveSessionId })).status, 401)
      check.equal((await host.call('data-platform-server', { ...archivePayload, sessionId: '../escape' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...archivePayload, branchId: '' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...archivePayload, codeChange: { sha256: '9'.repeat(64), size: 12, fileCount: 1 } }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { action: 'session.archive.get', sessionId: 'missing-archive-id' }, owner.accessToken)).status, 404)
      check.equal((await host.call('data-platform-server', { action: 'session.archive.get', sessionId: ownerSessionId }, owner.accessToken)).status, 404)

      const stored = await archiveWitness.run(() => host.ok<{ outcome: string; sessionId: string; generation: number }>(
        'data-platform-server',
        archivePayload,
        owner.accessToken,
        check,
      ))
      check.equal(stored.outcome, 'stored')
      check.equal(stored.sessionId, archiveSessionId)
      check.equal(stored.generation, 1)

      const replay = await host.ok<{ outcome: string }>('data-platform-server', archivePayload, owner.accessToken, check)
      check.equal(replay.outcome, 'duplicate')

      const manifest = await host.ok<SessionArchiveManifest>(
        'data-platform-server',
        { action: 'session.archive.get', sessionId: archiveSessionId },
        owner.accessToken,
        check,
      )
      check.equal(manifest.schema, SESSION_ARCHIVE_SCHEMA)
      check.equal(manifest.sessionId, archiveSessionId)
      check.equal(manifest.branchId, 'branch-main')
      check.equal(manifest.final?.sessionSnapshot.sha256, archiveSnap.sha256)
      check.equal(manifest.final?.codeChange.fileCount, 2)
      check.deepEqual(manifest.rollbacks, [])

      const outsiderCodeChangeDownload = await host.call(
        'data-platform-server',
        { action: 'body.download', sessionId: archiveSessionId, role: 'codeChange' },
        outsider.accessToken,
      )
      check.equal(outsiderCodeChangeDownload.status, 403)

      const outsiderArchiveGet = await host.call(
        'data-platform-server',
        { action: 'session.archive.get', sessionId: archiveSessionId },
        outsider.accessToken,
      )
      check.equal(outsiderArchiveGet.status, 403, 'outsider must receive 403 on session.archive.get for another user session')

      const outsiderArchiveSnap = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from('outsider-archive-snap', 'utf8'), 'session-archive', check)
      const outsiderArchiveDiff = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from('outsider-archive-diff', 'utf8'), 'code-change', check)
      const outsiderArchivePut = await host.call(
        'data-platform-server',
        {
          ...archivePayload,
          sessionId: ownerSessionId,
          snapshot: { sha256: outsiderArchiveSnap.sha256, size: outsiderArchiveSnap.size },
          codeChange: { sha256: outsiderArchiveDiff.sha256, size: outsiderArchiveDiff.size, fileCount: 1 },
        },
        outsider.accessToken,
      )
      check.equal(outsiderArchivePut.status, 403, 'outsider must receive 403 on session.archive.put for another user session')
    })

    await rollbackWitness.checkpoint('rollback', async (check: Assertions) => {
      rollbackSuperseded = await host.uploadVerifiedObject(owner.accessToken, rollbackSupersededBytes, 'session-rollback', check)
      rollbackDiff = await host.uploadVerifiedObject(owner.accessToken, rollbackDiffBytes, 'code-change', check)

      const rollbackId = `rb-${randomUUID()}`
      const rollbackPayload = {
        action: 'session.rollback.put',
        schema: SESSION_ROLLBACK_SCHEMA,
        rollbackId,
        sessionId: archiveSessionId,
        occurredAt: '2026-12-26T06:25:00.000Z',
        fromTurn: 4,
        toTurn: 2,
        oldBranchId: 'branch-main',
        newBranchId: 'branch-retry',
        supersededFromSequence: 20,
        supersededToSequence: 35,
        superseded: { sha256: rollbackSuperseded.sha256, size: rollbackSuperseded.size },
        codeChange: { sha256: rollbackDiff.sha256, size: rollbackDiff.size, fileCount: 1 },
      }

      check.equal((await host.call('data-platform-server', rollbackPayload)).status, 401)
      check.equal((await host.call('data-platform-server', { ...rollbackPayload, fromTurn: 2, toTurn: 5 }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...rollbackPayload, supersededFromSequence: 50, supersededToSequence: 10 }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...rollbackPayload, rollbackId: '' }, owner.accessToken)).status, 400)
      check.equal((await host.call('data-platform-server', { ...rollbackPayload, superseded: { sha256: '8'.repeat(64), size: 10 } }, owner.accessToken)).status, 400)

      const stored = await rollbackWitness.run(() => host.ok<{ outcome: string; rollbackId: string; rollbacks: number }>(
        'data-platform-server',
        rollbackPayload,
        owner.accessToken,
        check,
      ))
      check.equal(stored.outcome, 'stored')
      check.equal(stored.rollbackId, rollbackId)
      check.equal(stored.rollbacks, 1)

      const replay = await host.ok<{ outcome: string; rollbacks: number }>(
        'data-platform-server',
        rollbackPayload,
        owner.accessToken,
        check,
      )
      check.equal(replay.outcome, 'duplicate')
      check.equal(replay.rollbacks, 1)

      const manifestAfter = await host.ok<SessionArchiveManifest>(
        'data-platform-server',
        { action: 'session.archive.get', sessionId: archiveSessionId },
        owner.accessToken,
        check,
      )
      check.equal(manifestAfter.rollbacks.length, 1)
      check.equal(manifestAfter.rollbacks[0]?.rollbackId, rollbackId)
      check.equal(manifestAfter.rollbacks[0]?.fromTurn, 4)
      check.equal(manifestAfter.rollbacks[0]?.toTurn, 2)
      check.equal(manifestAfter.rollbacks[0]?.newBranchId, 'branch-retry')
      check.equal(manifestAfter.rollbacks[0]?.superseded.sha256, rollbackSuperseded.sha256)

      const bodyStatus = await host.ok<{ bodyState: string; total: number }>(
        'data-platform-server',
        { action: 'body.status', sessionId: archiveSessionId },
        owner.accessToken,
        check,
      )
      check.equal(bodyStatus.bodyState, 'consistent')
      check.equal(bodyStatus.total, 4)

      const ownerSupersededDownload = await host.ok<{ ticket: { url: string; method: string; headers?: Record<string, string> } }>(
        'data-platform-server',
        { action: 'body.download', sessionId: archiveSessionId, role: 'superseded' },
        owner.accessToken,
        check,
      )
      const supersededRes = await fetch(ownerSupersededDownload.ticket.url, {
        method: ownerSupersededDownload.ticket.method,
        headers: ownerSupersededDownload.ticket.headers,
      })
      check.equal(supersededRes.status, 200)
      check.equal(Buffer.from(await supersededRes.arrayBuffer()).toString('utf8'), rollbackSupersededBytes.toString('utf8'))

      const outsiderSupersededDownload = await host.call(
        'data-platform-server',
        { action: 'body.download', sessionId: archiveSessionId, role: 'superseded' },
        outsider.accessToken,
      )
      check.equal(outsiderSupersededDownload.status, 403)

      const probeSnap = await host.uploadVerifiedObject(owner.accessToken, Buffer.from('probe-owner-snap', 'utf8'), 'session-archive', check)
      const probeDiff = await host.uploadVerifiedObject(owner.accessToken, Buffer.from('probe-owner-diff', 'utf8'), 'code-change', check)
      await host.ok('data-platform-server', {
        action: 'session.archive.put',
        schema: SESSION_ARCHIVE_SCHEMA,
        sessionId: crossWriteProbeSessionId,
        generation: 0,
        branchId: 'owner-branch',
        turn: 3,
        snapshot: { sha256: probeSnap.sha256, size: probeSnap.size },
        codeChange: { sha256: probeDiff.sha256, size: probeDiff.size, fileCount: 1 },
        capturedAt: '2026-12-26T06:26:00.000Z',
      }, owner.accessToken, check)
      const outsiderSup = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from('outsider-rb-sup', 'utf8'), 'session-rollback', check)
      const outsiderDiff = await host.uploadVerifiedObject(outsider.accessToken, Buffer.from('outsider-rb-diff', 'utf8'), 'code-change', check)
      const crossRollback = await host.call('data-platform-server', {
        action: 'session.rollback.put',
        schema: SESSION_ROLLBACK_SCHEMA,
        rollbackId: `rb-outsider-${randomUUID()}`,
        sessionId: crossWriteProbeSessionId,
        occurredAt: '2026-12-26T06:27:00.000Z',
        fromTurn: 3,
        toTurn: 1,
        superseded: { sha256: outsiderSup.sha256, size: outsiderSup.size },
        codeChange: { sha256: outsiderDiff.sha256, size: outsiderDiff.size, fileCount: 1 },
      }, outsider.accessToken)
      check.equal(crossRollback.status, 403, 'outsider must receive 403 on session.rollback.put for another user session')

      const pgRollbacks = await host.queryPg<{ rollback_id: string; from_turn: number; to_turn: number }>(
        'SELECT rollback_id, from_turn, to_turn FROM data_platform_shared.session_rollbacks WHERE session_id = $1',
        [archiveSessionId],
      )
      check.equal(pgRollbacks.length, 1)
      check.equal(pgRollbacks[0]?.rollback_id, rollbackId)
      check.equal(pgRollbacks[0]?.from_turn, 4)
      check.equal(pgRollbacks[0]?.to_turn, 2)
    })
  } finally {
    await host.close()
  }
})

caseTest('S3 Client Trim A (No data-access): real Core, Gateway, Chromium login flow, #agent-sessions?tab=sync and #extension/data-platform/data-platform-settings render with zero page errors', {
  category: 'unit',
  reason: 'Real Core + Gateway + BusinessHost + headless Chromium with trimmed client bundles (account-access + data-platform + required foundations, omitting data-access) verifies interactive login and data-platform views render cleanly without uncaught errors.',
  timeout: 90_000,
}, async () => {
  const stack = await startTrimmedClientStack({
    prefix: 'trim-a',
    serverComponents: ['account-access-server', 'team-groups-server', 'project-management-server', 'data-platform-server'],
    clientComponents: ['account-access', 'hook-management', 'agent-management', 'project-management', 'data-platform'],
  })
  const pageHandle = await openTestPage({ viewport: { width: 1440, height: 960 } })
  const { page } = pageHandle
  page.setDefaultTimeout(15_000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  try {
    await stack.host.register('trim-a-user', checkpoint)

    const contributions = await stack.getContributions()
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'data-platform'))
    checkpoint.equal(contributions.bundles.some(bundle => bundle.id === 'data-access'), false)

    await page.goto(`${stack.gatewayUrl}/#home`)
    await assertLocatorVisible(page.getByRole('heading', { name: '登录 iCode Teams' }), { timeout: 15_000 })
    await page.locator('[name=username]').fill('trim-a-user')
    await page.locator('[name=password]').fill('trim-a-user-password-123')
    await page.getByRole('button', { name: '登录', exact: true }).click()

    await assertLocatorVisible(page.getByRole('heading', { name: '确认成员信息' }), { timeout: 15_000 })
    await page.locator('[name=nickname]').fill('TrimA成员')
    await page.getByRole('button', { name: '保存并进入' }).click()

    const nav = page.getByRole('navigation', { name: '应用导航' })
    await assertLocatorVisible(nav, { timeout: 15_000 })

    const ackNotice = page.getByRole('button', { name: '我知道了' })
    if (await ackNotice.isVisible().catch(() => false)) {
      await ackNotice.click()
    }

    await page.goto(`${stack.gatewayUrl}/#agent-sessions?tab=sync`)
    await assertLocatorVisible(page.locator('#data-platform-sessions'), { timeout: 15_000 })
    await assertLocatorVisible(page.getByRole('link', { name: '采集设置', exact: true }))
    await assertLocatorCount(page.getByRole('button', { name: '代码归因', exact: true }), 0)
    await assertLocatorCount(page.getByRole('link', { name: '代码归因', exact: true }), 0)
    await assertLocatorCount(page.locator('.da-page'), 0)

    await page.goto(`${stack.gatewayUrl}/#extension/data-platform/data-platform-settings`)
    await assertLocatorVisible(page.getByRole('switch', { name: '采集授权' }), { timeout: 15_000 })
    await assertLocatorVisible(page.getByRole('link', { name: '返回同步管理' }))
    await assertLocatorVisible(page.getByRole('heading', { name: '本机会话来源' }))
    await assertLocatorCount(page.getByRole('heading', { name: '代码归因来源' }), 0)

    checkpoint.deepEqual(pageErrors, [])
  } finally {
    await pageHandle.close()
    await stack.close()
  }
})

caseTest('S3 Client Trim B (No data-platform): real Core, Gateway, Chromium render #agent-sessions?tab=records from session-management and #extension/data-access/data-access-settings without page.agent-sessions.actions', {
  category: 'unit',
  reason: 'Real Core + Gateway + BusinessHost + headless Chromium with trimmed client bundles (account-access + session-management + data-access, omitting data-platform) verifies session-records from session-management and data-access-settings render cleanly without data-platform regions and with zero page errors.',
  timeout: 90_000,
}, async () => {
  const stack = await startTrimmedClientStack({
    prefix: 'trim-b',
    serverComponents: ['account-access-server', 'team-groups-server', 'project-management-server', 'data-platform-server', 'session-management-server', 'data-access-server'],
    clientComponents: ['account-access', 'agent-management', 'project-management', 'session-management', 'data-access'],
    objectStorageComponents: ['account-access-server', 'data-platform-server'],
    serverEnv: {
      ICODE_DATA_ACCESS_SYNC_INTERVAL_MS: '600000',
      ICODE_DATA_ACCESS_PROJECTION_ENABLED: 'false',
      ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS: '600000',
    },
    beforeServerApply: (hostUrl, callToken) => {
      process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `${hostUrl}/components/data-platform-server/call`
      process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = callToken
      process.env.ICODE_BUSINESS_CALL_TOKEN = callToken
    },
  })
  const pageHandle = await openTestPage({ viewport: { width: 1440, height: 960 } })
  const { page } = pageHandle
  page.setDefaultTimeout(15_000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  try {
    const user = await stack.host.register('trim-b-user', checkpoint)
    await configureGroupAdministrators(stack.host.url, stack.host.managementToken, [user.userId])
    await stack.host.ok('team-groups-server', { action: 'create', name: 'Trim B Team' }, user.accessToken, checkpoint)

    const loginRes = await stack.callCoreBundle('account-access', {
      action: 'login',
      username: 'trim-b-user',
      password: 'trim-b-user-password-123',
    })
    checkpoint.equal(loginRes.status, 200, JSON.stringify(loginRes.body))
    const confirmRes = await stack.callCoreBundle('account-access', {
      action: 'profile-confirm',
      displayName: 'TrimB成员',
    })
    checkpoint.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body))

    const contributions = await stack.getContributions()
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'data-access'))
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'session-management'))
    checkpoint.equal(contributions.bundles.some(bundle => bundle.id === 'data-platform'), false)
    const daBundle = contributions.bundles.find(bundle => bundle.id === 'data-access')
    checkpoint.deepEqual((daBundle?.contributions ?? []).map(item => item.id).sort(), ['data-access-page', 'data-access-settings'])
    const smBundle = contributions.bundles.find(bundle => bundle.id === 'session-management')
    checkpoint.deepEqual((smBundle?.contributions ?? []).map(item => item.id).sort(), ['project-sessions', 'session-records'])
    const allTargets = contributions.bundles.flatMap(bundle => (bundle.contributions ?? []).map(item => item.target).filter(Boolean))
    checkpoint.equal(allTargets.includes('personal.session.continue'), false)
    checkpoint.equal(allTargets.includes('page.agent-sessions.actions'), false)

    await page.goto(`${stack.gatewayUrl}/#agent-sessions?tab=records`)
    await assertLocatorVisible(page.locator('.da-page'), { timeout: 15_000 })
    await assertLocatorTextContains(page.locator('.da-page'), '当前筛选条件下暂无记录。', { timeout: 15_000 })
    await assertLocatorCount(page.getByRole('link', { name: '采集设置', exact: true }), 0)
    await assertLocatorCount(page.locator('#data-platform-sessions'), 0)
    await assertLocatorCount(page.getByRole('tab', { name: '同步管理', exact: true }), 1)

    await page.goto(`${stack.gatewayUrl}/#extension/data-access/data-access-settings`)
    await assertLocatorVisible(page.locator('.da-page').getByRole('heading', { name: '数据开放', exact: true }), { timeout: 15_000 })
    await assertLocatorTextContains(page.locator('.da-page'), 'Trim B Team', { timeout: 15_000 })

    checkpoint.deepEqual(pageErrors, [])
  } finally {
    await pageHandle.close()
    await stack.close()
  }
})

caseTest('S3 Client Trim C (No data-platform and no data-access): real Core, Gateway, Chromium render shell navigation and project workspace cleanly with zero page errors', {
  category: 'unit',
  reason: 'Real Core + Gateway + BusinessHost + headless Chromium with trimmed client bundles (account-access + team-groups + project-management + team-collaboration, omitting both data-platform and data-access) verifies shell navigation and project workspace render with zero uncaught errors.',
  timeout: 90_000,
}, async () => {
  const stack = await startTrimmedClientStack({
    prefix: 'trim-c',
    serverComponents: [
      'account-access-server',
      'team-groups-server',
      'project-management-server',
      'collaboration-workflow-server',
      'team-collaboration-server',
    ],
    clientComponents: [
      'account-access',
      'team-groups',
      'project-management',
      'agent-management',
      'collaboration-workflow',
      'team-collaboration',
    ],
    objectStorageComponents: ['account-access-server', 'team-collaboration-server'],
  })
  const pageHandle = await openTestPage({ viewport: { width: 1440, height: 960 } })
  const { page } = pageHandle
  page.setDefaultTimeout(15_000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  try {
    const user = await stack.host.register('trim-c-user', checkpoint)
    await configureGroupAdministrators(stack.host.url, stack.host.managementToken, [user.userId])
    const createdTeam = await stack.host.ok<{ id: string }>(
      'team-groups-server',
      { action: 'create', name: 'Trim C Team' },
      user.accessToken,
      checkpoint,
    )
    const projectId = randomUUID()
    const projectName = 'Trim C Workspace Project'
    await stack.host.ok(
      'project-management-server',
      {
        action: 'project.create',
        projectId,
        teamId: createdTeam.id,
        operationId: `trim-c-create-${projectId}`,
        definition: {
          name: projectName,
          description: 'Project workspace without data-platform or data-access',
          businessOwnerId: user.userId,
          visibility: 'public',
          repository: {
            repositoryId: 'primary',
            remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
            identity: 'github.com/Example-Org/Sample-Project',
          },
          resources: [],
        },
      },
      user.accessToken,
      checkpoint,
    )

    const loginRes = await stack.callCoreBundle('account-access', {
      action: 'login',
      username: 'trim-c-user',
      password: 'trim-c-user-password-123',
    })
    checkpoint.equal(loginRes.status, 200, JSON.stringify(loginRes.body))
    const confirmRes = await stack.callCoreBundle('account-access', {
      action: 'profile-confirm',
      displayName: 'TrimC成员',
    })
    checkpoint.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body))

    const contributions = await stack.getContributions()
    checkpoint.equal(contributions.bundles.some(bundle => bundle.id === 'data-platform'), false)
    checkpoint.equal(contributions.bundles.some(bundle => bundle.id === 'session-management'), false)
    checkpoint.equal(contributions.bundles.some(bundle => bundle.id === 'data-access'), false)
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'team-groups'))
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'project-management'))
    checkpoint.ok(contributions.bundles.some(bundle => bundle.id === 'team-collaboration'))

    const failedResponses: string[] = []
    page.on('response', async response => {
      if (response.status() >= 400) {
        failedResponses.push(`${response.status()} ${new URL(response.url()).pathname}: ${await response.text().catch(() => '')}`)
      }
    })

    await page.goto(`${stack.gatewayUrl}/#home`)
    const nav = page.getByRole('navigation', { name: '应用导航' })
    await assertLocatorVisible(nav, { timeout: 15_000 })
    await assertLocatorVisible(nav.getByRole('link', { name: '工作台', exact: true }))
    await assertLocatorVisible(nav.getByRole('link', { name: '项目', exact: true }))
    await assertLocatorVisible(nav.getByRole('link', { name: '会话管理', exact: true }), {
      message: 'live shell currently keeps builtin 会话管理 navigation link visible even when both data-platform and data-access are absent',
    })

    await page.goto(`${stack.gatewayUrl}/#projects?team=${encodeURIComponent(createdTeam.id)}&project=${encodeURIComponent(projectId)}`)
    await assertLocatorTextContains(page.locator('body'), projectName, {
      timeout: 15_000,
      message: `Trim C project workspace did not render project name; failedResponses=${JSON.stringify(failedResponses)}`,
    })
    await assertLocatorVisible(page.locator('[data-project-experience]'), {
      timeout: 15_000,
      message: `Trim C project workspace [data-project-experience] missing; failedResponses=${JSON.stringify(failedResponses)}`,
    })
    await assertLocatorCount(page.getByRole('tab', { name: 'Agent 会话', exact: true }), 0)

    checkpoint.deepEqual(pageErrors, [])
  } finally {
    await pageHandle.close()
    await stack.close()
  }
})
