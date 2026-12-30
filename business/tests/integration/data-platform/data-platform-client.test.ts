// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { invokeUiTask } from '@icode-teams/internal-data-tools/status-page'
import { UiOperations } from '../../../domain/data-platform/src/client/ui-operations.js'
import { UiOperations as AttributionUiOperations } from '../../../domain/code-attribution/src/client/ui-operations.js'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile, realpath } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { packDataPlatform, type BundleArtifact } from '../../../domain/data-platform/pack.js'
import { packSessionManagement } from '../../../domain/session-management/pack.js'
import { packCodeAttribution } from '../../../domain/code-attribution/pack.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { sha256Hex } from '../../../../business/domain/data-platform/src/client/hash.js'
import { MutationIndex } from '../../../../business/domain/code-attribution/src/client/adoption.js'
import { resolveRepository } from '@icode-teams/internal-data-tools/git'
import { GIT_COMMIT_ACTION, gitPostCommitRegistrationId } from '../../../../business/domain/code-attribution/src/client/git-settlement.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { shouldShowFirstLaunchConsentNotice } from '../../../../business/domain/data-platform/src/client/ui/consent-notice.js'
import type {
  CollectionResult, ConsentResult, DiagnosticsResult, FlushResult, HookInspection, HooksResult,
  LocalSessionRow, LocalSessionsResult, LocalSyncResult, QueueMutationResult, QueuePage, StatusProjection, SyncStatus, TaskView,
} from '../../../../business/domain/data-platform/src/contract.js'
import type {
  AssociateOutcome, AttributionConfigResult, AttributionDetailResult, AttributionListItem, AttributionRefreshResult,
  AttributionStatusProjection, DiffPageResult, LocalJudgementPrecondition,
} from '../../../../business/domain/code-attribution/src/contract.js'


interface FakeNode {
  tag: string
  className: string
  textContent: string
  children: FakeNode[]
  disabled: boolean
  hidden: boolean
  open: boolean
  value: string
  type: string
  showModal(): void
  close(): void
  checked?: boolean
  placeholder: string
  id: string
  dataset: Record<string, string>
  listeners: Map<string, ((event: unknown) => void)[]>
  append(...nodes: FakeNode[]): void
  prepend(...nodes: FakeNode[]): void
  replaceChildren(...nodes: FakeNode[]): void
  setAttribute(name: string, value: string): void
  addEventListener(name: string, handler: (event: unknown) => void, options?: unknown): void
  click(): void
  dispatch(name: string): void
}

function fakeNode(tag: string): FakeNode {
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const children: FakeNode[] = []
  const node: FakeNode = {
    tag, className: '', textContent: '', children, disabled: false, hidden: false, open: false, value: '', type: '', placeholder: '', id: '', dataset: {}, listeners,
    showModal() { node.open = true },
    close() { node.open = false },
    append(...nodes) { children.push(...nodes) },
    prepend(...nodes) { children.unshift(...nodes) },
    replaceChildren(...nodes) { children.length = 0; children.push(...nodes) },
    setAttribute(name, value) { if (name === 'hidden') node.hidden = true; node.dataset[name] = value },
    addEventListener(name, handler) { listeners.set(name, [...(listeners.get(name) ?? []), handler]) },
    click() { node.dispatch('click') },
    dispatch(name) { for (const handler of listeners.get(name) ?? []) handler({ type: name }) },
  }
  return node
}

const textOf = (node: FakeNode): string => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ')
const findNode = (node: FakeNode, predicate: (candidate: FakeNode) => boolean): FakeNode | undefined => {
  if (predicate(node)) return node
  for (const child of node.children) { const hit = findNode(child, predicate); if (hit) return hit }
  return undefined
}
const findText = (node: FakeNode, label: string): FakeNode | undefined => node.textContent === label
  ? node
  : node.children.map(child => findText(child, label)).find(Boolean)

const until = async (predicate: () => boolean, detail: () => unknown): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  checkpoint.ok(predicate(), JSON.stringify(detail()))
}

async function materializeBundle(root: string, artifact: BundleArtifact) {
  const directory = join(root, artifact.manifest.id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
  for (const [name, source] of Object.entries(artifact.files)) await writeFile(join(directory, name), source)
  return { manifest: artifact.manifest, artifactPath: directory }
}

caseTest('bound project session work retains its identity after Core returns the UI receipt', {
  category: 'harness', reason: 'The packaged plugin and its managed account dependency run in separate Workers behind the real Core HTTP endpoint.',
  timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bound-project-session-')))
  const identity = { contractVersion: 1, subject: 'project-reader', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    const account: BundleArtifact = {
      manifest: { id: 'account-access', version: '1.0.0', hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'platform', id: 'account-access' } },
      files: { 'contract.js': 'export {}', 'business.js': `export const version = '1.0.0'
        const identity = ${JSON.stringify(identity)}
        export default ctx => ctx.provide('account-access', { version, health: () => true,
          call(input, _peer, _caller, context) {
            if (input.action === 'request-identity') return identity
            if (input.action !== 'invoke-bound' || input.componentId !== 'session-management-server' || input.input.action !== 'project-session.list') throw new Error('Unexpected account operation')
            if (JSON.stringify(context) !== JSON.stringify({expectedIdentity: identity})) throw new Error('Incorrect background request context')
            return {sessions: []}
          }
        })` },
    }
    core = await startCore({ credential: 'bound-ui', dataDir: join(root, 'core'), businessUrl: 'https://peer.invalid',
      sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'),
      sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })),
      initialBundles: [await materializeBundle(root, account), await materializeBundle(root, await packSessionManagement('1.0.0', join(root, 'session-management.json')))] })
    const request = async (input: Record<string, unknown>, expected = identity) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/session-management/call-bound`, {
        method: 'POST', headers: { authorization: 'Bearer bound-ui', 'content-type': 'application/json', 'x-icode-expected-identity': JSON.stringify(expected) },
        body: JSON.stringify(input),
      })
      const body = await response.json() as { error?: string; result?: unknown }
      return { status: response.status, ...body }
    }
    const other = { ...identity, subject: 'other-reader' }
    const command = { action: 'project-session.list', projectId: 'peer-project', expectedIdentity: identity }
    const mismatch = await request({ action: 'ui.submit', command }, other)
    checkpoint.equal(mismatch.status, 409, mismatch.error)
    const sessions = await invokeUiTask(async input => {
      if (input.action === 'ui.result') {
        const foreign = await request(input, other)
        checkpoint.equal(foreign.status, 409, 'a different request identity cannot consume the receipt')
      }
      const response = await request(input)
      checkpoint.equal(response.status, 200, response.error)
      return response.result
    }, command, AbortSignal.timeout(10_000))
    checkpoint.deepEqual(sessions, { sessions: [] })
  } finally {
    await core?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('real Core captures only the selected native source through the declared export peer contract', {
  category: 'harness', reason: 'Actual data-platform and iCode adapter bundles cross the production Core ownership gate; an isolated launcher supplies verified native paths without a model or cloud service.',
  skip: process.platform === 'win32', timeout: 90_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'capture-peer-contract-')))
  const keys = ['ICODE_PROFILE', 'ICODE_INSTALL_ROOT', 'ICODE_CHRYS_HOME', 'ICODE_CHRYS_BINARY'] as const
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    const nativeRoot = join(root, 'native'), binary = join(root, 'icode'), nativeId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const nativeDir = join(nativeRoot, 'sessions', shortSessionDirectory(nativeId))
    await mkdir(nativeDir, { recursive: true, mode: 0o700 })
    await writeFile(join(nativeDir, 'session.json'), JSON.stringify({ meta: { schema_version: 1, session_id: nativeId, kind: 'chat', primary_cwd: root }, session_checkpoint_id: 'selected-native-checkpoint', state: { turn_counter: 1, messages: [{ role: 'user', contents: [{ type: 'text', text: 'selected native bytes' }] }], compressed_msgs: [] } }), { mode: 0o600 })
    const inspected = JSON.stringify({ version: '1.0.0', python: binary, prefix: join(root, 'runtime'), config: nativeRoot, sessionRoot: nativeRoot })
    await writeFile(binary, `#!/bin/sh\nif [ "$1" = "self" ] && [ "$2" = "python" ]; then printf '%s\\n' '${inspected}'; exit 0; fi\nif [ "$1" = "--version" ]; then echo '1.0.0'; exit 0; fi\nif [ "$1" = "--help" ]; then exit 0; fi\nexit 2\n`)
    await chmod(binary, 0o755)
    process.env.ICODE_PROFILE = 'test'; process.env.ICODE_INSTALL_ROOT = join(root, 'installation'); process.env.ICODE_CHRYS_HOME = join(root, 'managed'); process.env.ICODE_CHRYS_BINARY = binary
    const account: BundleArtifact = {
      manifest: { id: 'account-access', version: '1.0.0', hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'platform', id: 'account-access' } },
      files: { 'contract.js': 'export {}', 'business.js': `export const version='1.0.0'; export default ctx=>ctx.provide('account-access',{version,health:()=>true,call:async input=>{if(input.action==='request-identity')return {contractVersion:1,subject:'peer-test-owner',serviceBindingId:'sha256:${'a'.repeat(64)}'};throw new Error('Unneeded account fixture action')}})` },
    }
    const supporting: BundleArtifact[] = []
    for (const id of ['hook-management', 'agent-management', 'project-management']) {
      const declaration = JSON.parse(await readFile(new URL(`../../../foundation/${id}/manifest.json`, import.meta.url), 'utf8')).client
      const isAgentMgmt = id === 'agent-management'
      const stubVersion = isAgentMgmt ? '2.0.24' : '1.0.0'
      const body = isAgentMgmt
        ? `export const version='${stubVersion}';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async(input,callPlugin)=>{if(input&&typeof input==='object'&&typeof input.action==='string'){if(input.action.startsWith('session.snapshot.'))return callPlugin('agent-adapter-icode',{command:input});if(input.action.startsWith('session.export.')){const forwarded={...input};delete forwarded.owner;return callPlugin('agent-adapter-icode',{command:forwarded})}}throw new Error('Unneeded supporting fixture call')}})`
        : `export const version='${stubVersion}';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async()=>{throw new Error('Unneeded supporting fixture call')}})`
      supporting.push({ manifest: { id, version: stubVersion, hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: declaration.pluginScope, peerActions: declaration.peerActions, ...(isAgentMgmt ? { extensions: { defines: [{ point: 'agent.adapter', version: 1 }] } } : {}) }, files: { 'contract.js': 'export {}', 'business.js': body } })
    }
    const { installClientPlatformFixture } = await import('../../../../engineering/testing/client-platform-fixture.js')
    await installClientPlatformFixture(join(root, 'core'), {}, Object.fromEntries(uiApiCapabilityComponentIds.map(id => [id, id === 'client-cli' ? SUPPORTED_UI_API_VERSIONS.filter(api => Number(api) >= 9) : [...SUPPORTED_UI_API_VERSIONS]])))
    core = await startCore({ credential: 'peer-contract', dataDir: join(root, 'core'), businessUrl: 'https://peer.invalid', initialBundles: await Promise.all([...supporting.map(bundle => materializeBundle(root, bundle)), materializeBundle(root, account), packAgentAdapterIcode('1.0.0', join(root, 'adapter.json')).then(bundle => materializeBundle(root, bundle)), packDataPlatform('1.0.0', join(root, 'data.json')).then(bundle => materializeBundle(root, bundle))]) })
    const headers = { authorization: 'Bearer peer-contract', 'content-type': 'application/json' }
    const call = async (input: unknown) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/data-platform/call`, { method: 'POST', headers, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() as { result?: any; error?: string } }
    }
    const consent = await call({ action: 'consent.set', enabled: true })
    checkpoint.equal(consent.status, 200, JSON.stringify(consent.body))
    const input = { action: 'shared-session.capture', scope: { kind: 'personal-session', sessionSpaceId: 'peer-space' }, bindingId: 'peer-source', scopeRevision: 1, nativeOwner: { adapterId: 'chrys', instanceId: binary, environment: 'local' }, sessionId: nativeId, workspaceId: 'peer-source', selection: 'entire-session' }
    const wrong = await call({ ...input, nativeOwner: { ...input.nativeOwner, instanceId: join(root, 'another-icode') } })
    checkpoint.equal(wrong.status, 400, JSON.stringify(wrong.body)); checkpoint.match(wrong.body.error ?? '', /source-owner-changed/)
    const captured = await call({ ...input, sessionsRoot: join(root, 'untrusted-request-path') })
    checkpoint.equal(captured.status, 200, JSON.stringify(captured.body)); checkpoint.equal(captured.body.result.outcome, 'captured')
    const status = await call({ action: 'shared-session.queue.status' })
    checkpoint.equal(status.status, 200)
    const sources = Object.values(status.body.result.sources) as Array<{ checkpoint: string; identity: { nativeOwner: unknown } }>
    checkpoint.equal(sources.length, 1); checkpoint.equal(sources[0]!.checkpoint, 'selected-native-checkpoint'); checkpoint.deepEqual(sources[0]!.identity.nativeOwner, input.nativeOwner)
    const components = await fetch(`http://127.0.0.1:${core.port}/api/components`, { headers }).then(response => response.json()) as { components: Array<{ id: string; health: string; lastError?: string }> }
    for (const id of ['data-platform', 'agent-adapter-icode']) { const component = components.components.find(item => item.id === id); checkpoint.ok(component); checkpoint.equal(component.health, 'healthy', JSON.stringify(component)) }
  } finally {
    await core?.close()
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-platform client bundle loads in Core, projects honest status and renders the page from real state', {
  category: 'harness',
  reason: 'Drives the packaged client bundle through a real Core HTTP surface with a stubbed observation transport; plugin business flows are covered by the local end-to-end runner.',
  timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-data-platform-')))
  const dataDir = join(root, 'core')
  let sourceUiApis: readonly string[] = ['2', '3', '4']
  const core = await startCore({ credential: 'data-platform-secret', dataDir, businessUrl: 'https://hub.example.invalid',
    sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'),
    sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.flatMap(componentId => {
      const supportedUiApis = componentId === 'client-cli' ? sourceUiApis.filter(api => Number(api) >= 9) : [...sourceUiApis]
      return supportedUiApis.length ? [{ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis }] : []
    }),
  })
  const auth = { authorization: 'Bearer data-platform-secret', 'content-type': 'application/json' }
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { response, value: await response.json() as { result?: unknown; error?: string; component?: { version?: string }; bundles?: Array<{ contributions: Array<{ slot: string; title: string; groupId?: string }> }> } }
  }
  const call = (body: unknown) => request('/api/bundles/data-platform/call', body)
  const result = <T>(response: { value: { result?: unknown } }): T => response.value.result as T
  const artifactOf = async (version: string) => {
    const artifactFile = join(root, `${version}.artifact.json`)
    const packed = await packDataPlatform(version, artifactFile) as BundleArtifact
    const directory = join(root, version)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, source]) => writeFile(join(directory, name), source)))
    return { manifest: packed.manifest, artifactPath: directory }
  }
  const dependency = (status: StatusProjection, id: string) => {
    const entry = status.dependencies.find(item => item.id === id)
    checkpoint.ok(entry, `missing dependency annotation ${id}`)
    return entry!
  }

  try {
    const unsupported = await request('/api/bundles/apply', await artifactOf('1.0.0'))
    checkpoint.equal(unsupported.response.status, 400)
    checkpoint.match(unsupported.value.error ?? '', /requires UI API 13/)
    sourceUiApis = SUPPORTED_UI_API_VERSIONS
    const applied = await request('/api/bundles/apply', await artifactOf('1.0.0'))
    checkpoint.equal(applied.response.status, 200)
    checkpoint.equal(applied.value.component?.version, '1.0.0')
    const contributions = await request('/api/bundles/contributions')
    checkpoint.deepEqual(contributions.value.bundles?.[0]?.contributions.map(item => item.slot), ['page', 'settings', 'page', 'region', 'region'])
    const pageContribution = contributions.value.bundles?.[0]?.contributions[0]
    checkpoint.equal(pageContribution?.title, '会话上报')
    checkpoint.equal(pageContribution?.groupId, 'personal')

    const initial = await invokeUiTask<StatusProjection>(async message => {
      const response = await call(message)
      checkpoint.equal(response.response.status, 200, response.value.error)
      return response.value.result
    }, { action: 'status' }, AbortSignal.timeout(10_000))
    checkpoint.equal(initial.componentId, 'data-platform')
    checkpoint.equal(initial.storage, 'ok')
    checkpoint.equal(initial.drain, 'scheduled')
    checkpoint.equal(initial.lock, 'unsupported')
    checkpoint.equal(initial.consent.enabled, true, '首次安装默认开启采集授权')
    checkpoint.equal(initial.consent.decidedAt, undefined, '首次安装尚未有显式开关决策时间')
    checkpoint.equal(initial.consent.noticeAcknowledgedAt, undefined, '首次安装尚未确认首次启动提示')
    checkpoint.equal(initial.capture, 'unconfigured', '未配置会话根不得猜测路径')
    checkpoint.equal(initial.collection.sessionsRoot, undefined)
    checkpoint.equal(initial.auth, 'plugin-missing', 'account-access 未装载时不得假装已登录')
    checkpoint.equal(initial.server, 'unavailable')
    checkpoint.equal(initial.journal.state, 'counted')
    checkpoint.deepEqual(dependency(initial, 'icode-sessions').availability, 'unconfigured')
    checkpoint.deepEqual(dependency(initial, 'account-access').availability, 'unavailable')
    checkpoint.deepEqual(dependency(initial, 'managed-flush').availability, 'available', 'hostApi 5 下受管后台调用必须按可用呈现')
    checkpoint.deepEqual(dependency(initial, 'obs-endpoint').availability, 'unconfigured', '尚未直传过正文时 OBS 可达性如实未知，不预探测')
    checkpoint.deepEqual(dependency(initial, 'kernel-lock').availability, 'unavailable')
    checkpoint.deepEqual(dependency(initial, 'business-origin').availability, 'available')
    checkpoint.equal(initial.dependencies.some(item => item.id.includes('git-ai')), false, '不得再依赖 git-ai')

    const noticed = result<{ consent: ConsentResult['consent'] }>(await call({ action: 'consent.acknowledgeNotice' }))
    checkpoint.equal(noticed.consent.enabled, true)
    checkpoint.equal(typeof noticed.consent.noticeAcknowledgedAt, 'string')
    checkpoint.equal(noticed.consent.bindingState, 'bound')

    const disabled = result<ConsentResult>(await call({ action: 'consent.set', enabled: false }))
    checkpoint.equal(disabled.consent.enabled, false)
    const refused = result<FlushResult>(await call({ action: 'flush' }))
    checkpoint.equal(refused.outcome, 'blocked')
    checkpoint.equal(refused.blockedBy, 'consent')
    checkpoint.equal(refused.uploaded, 0)

    const consent = result<ConsentResult>(await call({ action: 'consent.set', enabled: true }))
    checkpoint.equal(consent.consent.enabled, true)
    checkpoint.equal(consent.consent.bindingState, 'bound', '首次开启授权时冻结业务绑定')
    checkpoint.equal(consent.hooks.outcome, 'failed')
    checkpoint.match(String(consent.hooks.error), /hook-management/)

    const configured = result<CollectionResult>(await call({ action: 'collection.configure', sessionsRoot: join(root, 'sessions') }))
    checkpoint.equal(configured.collection.sessionsRoot, join(root, 'sessions'))
    checkpoint.deepEqual(configured.repositories, [])

    const ready = result<StatusProjection>(await call({ action: 'status' }))
    checkpoint.equal(ready.capture, 'ready')
    checkpoint.deepEqual(dependency(ready, 'icode-sessions').availability, 'available')

    const sessionsRootPath = join(root, 'sessions')
    await mkdir(join(sessionsRootPath, 'aaaa11112222'), { recursive: true })
    await writeFile(join(sessionsRootPath, 'aaaa11112222', 'session.json'), JSON.stringify({
      meta: {
        session_id: 'aaaaaaaa-1111-2222-3333-444444444444', schema_version: 1, title: '本地会话标题',
        message_count: 2, created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T10:00:00.000000+08:00',
      },
      state: {
        turn_counter: 1, total_session_tokens: 42,
        messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '第一条用户消息' }], additional_properties: { _chrys_created_at: '2026-03-01T09:00:00.000000+08:00' } }],
      },
    }))
    const local = result<LocalSessionsResult>(await call({ action: 'local.sessions' }))
    checkpoint.equal(local.sessionsRoot, sessionsRootPath)
    checkpoint.equal(local.rootSource, 'configured')
    checkpoint.equal(local.sessions.length, 1)
    checkpoint.equal(local.sessions[0].sessionId, 'aaaaaaaa-1111-2222-3333-444444444444', '必须显式给出 session UUID')
    checkpoint.equal(local.sessions[0].directory, 'aaaa11112222')
    checkpoint.equal(local.sessions[0].excerpt, '本地会话标题')
    checkpoint.equal(local.sessions[0].excerptSource, 'title')
    checkpoint.equal(local.sessions[0].startedAt, '2026-03-01T09:00:00.000000+08:00', '开始时间取首条消息时间')
    checkpoint.equal(local.sessions[0].startedAtSource, 'message')
    checkpoint.equal(local.sessions[0].turns, 1)
    checkpoint.equal(local.sessions[0].totalTokens, 42)
    checkpoint.match(local.sessions[0].contentHash!, /^[a-f0-9]{64}$/)
    checkpoint.equal(local.sessions[0].sync, 'unknown', '身份未就绪时不得假装已同步或未上报')
    checkpoint.equal(local.verification.state, 'unavailable')
    checkpoint.match(local.verification.reason ?? '', /account-access/)

    const nearby = result<LocalSessionsResult>(await call({ action: 'local.sessions', root: join(root, 'extra') }))
    checkpoint.equal(nearby.sessionsRoot, sessionsRootPath, '附近一层（<目录>/../sessions）检测到会话即采用，并说明依据')
    checkpoint.equal(nearby.rootSource, 'explicit')
    checkpoint.ok(nearby.probed.length >= 2, '必须记录探测过哪些目录')
    const unreachable = result<LocalSessionsResult>(await call({ action: 'local.sessions', root: join(root, 'isolated', 'nested') }))
    checkpoint.equal(unreachable.sessionsRoot, undefined)
    checkpoint.match(unreachable.rootError ?? '', /目录不存在/)
    checkpoint.equal(result<LocalSessionsResult>(await call({ action: 'local.sessions' })).sessionsRoot, sessionsRootPath, '读命令不得改写采集范围')

    checkpoint.equal(result<LocalSessionsResult>(await call({ action: 'local.sessions' })).cached, true, '同一会话根再次清点应命中 worker 缓存')
    await writeFile(join(sessionsRootPath, 'aaaa11112222', 'session.json'), JSON.stringify({
      meta: {
        session_id: 'aaaaaaaa-1111-2222-3333-444444444444', schema_version: 1, title: '本地会话标题',
        message_count: 3, created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T11:00:00.000000+08:00',
      },
      state: { turn_counter: 2, total_session_tokens: 84, messages: [] },
    }))
    const changed = result<LocalSessionsResult>(await call({ action: 'local.sessions' }))
    checkpoint.equal(changed.cached, undefined, '内容变化后不得再声称来自缓存')
    checkpoint.equal(changed.sessions[0].turns, 2, '改动后的内容必须重新读出')
    checkpoint.equal(result<LocalSessionsResult>(await call({ action: 'local.sessions', refresh: true })).cached, undefined, 'refresh=true 必须强制重读')
    checkpoint.equal((await call({ action: 'local.sessions', refresh: 'yes' })).response.status, 400, 'refresh 必须是布尔')

    const badRoot = await call({ action: 'local.sessions', root: null })
    checkpoint.equal(badRoot.response.status, 400)
    const badIds = await call({ action: 'local.sync', sessionIds: [''] })
    checkpoint.equal(badIds.response.status, 400)
    checkpoint.match(String(badIds.value.error), /sessionIds/)

    const badFolder = await call({ action: 'local.openFolder' })
    checkpoint.equal(badFolder.response.status, 400, '缺少 sessionId 必须显式失败')
    checkpoint.match(String(badFolder.value.error), /sessionId/)
    const missingFolder = await call({ action: 'local.openFolder', sessionId: 'ffffffff-0000-1111-2222-333333333333' })
    checkpoint.equal(missingFolder.response.status, 400, '目录不存在必须显式失败')
    checkpoint.match(String(missingFolder.value.error), /会话目录不存在/)
    checkpoint.match(String(missingFolder.value.error), /ffffffff0000/, '失败信息必须给出找过的候选目录')

    const syncBlocked = result<LocalSyncResult>(await call({ action: 'local.sync' }))
    checkpoint.equal(syncBlocked.outcome, 'blocked')
    checkpoint.equal(syncBlocked.blockedBy, 'account-access')
    checkpoint.deepEqual(syncBlocked.synced, [])
    checkpoint.match(syncBlocked.lastError ?? '', /account-access/)

    const blocked = result<FlushResult>(await call({ action: 'flush' }))
    checkpoint.equal(blocked.outcome, 'blocked')
    checkpoint.equal(blocked.blockedBy, 'account-access')
    checkpoint.equal(blocked.uploaded, 0)

    const queue = result<QueuePage>(await call({ action: 'queue.list' }))
    checkpoint.deepEqual(queue.counts.prepared, 0)

    const badDiscard = await call({ action: 'queue.discard', unitIds: ['missing-unit'], reason: '' })
    checkpoint.equal(badDiscard.response.status, 400, '缺少原因必须显式失败')
    checkpoint.match(String(badDiscard.value.error), /reason/)

    const badUnknown = await call({ action: 'not-a-command' })
    checkpoint.equal(badUnknown.response.status, 400)
    checkpoint.match(String(badUnknown.value.error), /unknown action/)

    const missingUnit = result<QueueMutationResult>(await call({ action: 'queue.retry', unitIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] }))
    checkpoint.deepEqual(missingUnit.missing, ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], '不存在的单元必须列在 missing 里')

    const diagnostics = result<DiagnosticsResult>(await call({ action: 'diagnostics' }))
    checkpoint.ok(diagnostics.dataDir.endsWith(join('plugins', 'data-platform', 'data')), `unexpected dataDir ${diagnostics.dataDir}`)
    checkpoint.equal(diagnostics.storage, 'ok')
    checkpoint.equal(diagnostics.hooks.icode.state, 'unsupported', '未装载 hook-management 时 iCode hook 如实标为 unsupported')

    const install = await call({ action: 'hooks.install' })
    checkpoint.equal(install.response.status, 400, 'hook-management 缺席时 hooks.install 必须显式失败')
    checkpoint.match(String(install.value.error), /hook-management/)

    const withHooks = result<StatusProjection>(await call({ action: 'status' }))
    checkpoint.equal(withHooks.hooks.icode.state, 'unsupported', '未装载 hook-management 时 iCode hook 如实标为 unsupported')

    const removed = await call({ action: 'hooks.remove' })
    checkpoint.equal(removed.response.status, 400, 'hook-management 缺席时 hooks.remove 必须显式失败')

    const inspection = result<HookInspection>(await call({ action: 'hooks.inspect' }))
    checkpoint.equal(inspection.state, 'unavailable')
    checkpoint.match(inspection.detail ?? '', /hook-management/)
    checkpoint.deepEqual(inspection.entries, [])

    const badRevision = await call({ action: 'hooks.repair', registrationId: 'session-start', target: { tool: 'chrys' }, expectedRevision: 'short' })
    checkpoint.equal(badRevision.response.status, 400, '非法文档修订必须在本地拒绝')
    checkpoint.match(String(badRevision.value.error), /invalid data-platform command/)
    const badBinding = await call({ action: 'hooks.repair', registrationId: 'session-start', target: { tool: 'chrys', 'not a key': 7 }, expectedRevision: 'a'.repeat(64) })
    checkpoint.equal(badBinding.response.status, 400, '非法绑定必须在本地拒绝')
    const badId = await call({ action: 'hooks.repair', registrationId: 'Not A Slug', target: { tool: 'chrys' }, expectedRevision: 'a'.repeat(64) })
    checkpoint.equal(badId.response.status, 400, '非法登记 id 必须在本地拒绝')

    const badForgetRevision = await call({ action: 'hooks.forget', registrationId: 'session-start', target: { tool: 'chrys' }, expectedRevision: 'short' })
    checkpoint.equal(badForgetRevision.response.status, 400, '非法文档修订必须在本地拒绝')
    const emptyPath = await call({ action: 'hooks.repository.add', path: '   ' })
    checkpoint.equal(emptyPath.response.status, 400, '空仓库路径必须在本地拒绝')
    const blankPath = await call({ action: 'hooks.repository.remove', path: '' })
    checkpoint.equal(blankPath.response.status, 400, '空仓库路径必须在本地拒绝')
    const badDiscardPath = await call({ action: 'hooks.discard', repo: '  ', kind: 'pre-commit' })
    checkpoint.equal(badDiscardPath.response.status, 400, '空仓库路径必须在本地拒绝')
    const badDiscardKind = await call({ action: 'hooks.discard', repo: '/repo', kind: 'Not A Kind' })
    checkpoint.equal(badDiscardKind.response.status, 400, '非法 hook 种类必须在本地拒绝')
    const discardWithoutManager = await call({ action: 'hooks.discard', repo: '/repo', kind: 'pre-commit' })
    checkpoint.equal(discardWithoutManager.response.status, 400, '未经 hook-management 不得清理账本')
    checkpoint.match(String(discardWithoutManager.value.error), /hook-management/)

    const repositoryRoot = join(root, 'repo')
    await mkdir(repositoryRoot, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repositoryRoot, stdio: 'ignore' })
    const registered = result<CollectionResult>(await call({ action: 'collection.configure', repositoryPath: repositoryRoot }))
    checkpoint.deepEqual(registered.repositories, [repositoryRoot])

    const secondRepository = join(root, 'repo-2')
    await mkdir(secondRepository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: secondRepository, stdio: 'ignore' })
    const addedRepo = await call({ action: 'hooks.repository.add', path: secondRepository })
    checkpoint.equal(addedRepo.response.status, 200)
    const addedRepoBody = result<{ repository: string; repositories: string[]; hooks: HookInspection }>(addedRepo)
    checkpoint.equal(addedRepoBody.repository, secondRepository)
    checkpoint.deepEqual(addedRepoBody.repositories, [repositoryRoot, secondRepository])
    checkpoint.equal(addedRepoBody.hooks.state, 'unavailable')
    const removedRepo = await call({ action: 'hooks.repository.remove', path: secondRepository })
    checkpoint.equal(removedRepo.response.status, 200)
    const afterRemove = result<CollectionResult>(await call({ action: 'collection.configure' }))
    checkpoint.deepEqual(afterRemove.repositories, [repositoryRoot])

    const unknownRemoval = await call({ action: 'hooks.repository.remove', path: secondRepository })
    checkpoint.equal(unknownRemoval.response.status, 400, '不在已知集合里的仓库必须显式失败')
    checkpoint.match(String(unknownRemoval.value.error), /不在已知仓库集合里/)

    const plainDirectory = join(root, 'not-a-repository')
    await mkdir(plainDirectory, { recursive: true })
    const noRepository = result<{ recorded: boolean; trigger: boolean; repositories: number }>(await call({
      action: 'data-platform.hook-event', event: 'session_start',
      payload: { session_id: 'sess-no-repo', cwd: plainDirectory, timestamp: '2026-03-01T10:00:00Z' },
    }))
    checkpoint.equal(noRepository.recorded, true)
    checkpoint.equal(noRepository.trigger, true, 'session_start 是触发型事件')
    checkpoint.equal(noRepository.repositories, 0, '不在任何仓库内不得伪报仓库数')

    const inRepositoryResponse = await call({
      action: 'data-platform.hook-event', event: 'session_start',
      payload: { session_id: 'sess-repo', cwd: repositoryRoot, timestamp: '2026-03-01T10:01:00Z' },
    })
    checkpoint.equal(inRepositoryResponse.response.status, 200, '发现仓库时派发内只做本地记忆：hook-management 缺席不得让派发失败')
    const inRepository = result<{ recorded: boolean; trigger: boolean; repositories: number }>(inRepositoryResponse)
    checkpoint.equal(inRepository.recorded, true)
    checkpoint.equal(inRepository.repositories, 0, '已知仓库的重复发现零新增（装配由派发栈之外的收敛完成）')

    const containerStartResponse = await call({
      action: 'data-platform.hook-event', event: 'session_start',
      payload: { session_id: 'sess-container', cwd: root, timestamp: '2026-03-01T10:02:00Z' },
    })
    checkpoint.equal(containerStartResponse.response.status, 200, JSON.stringify(containerStartResponse.value))
    const containerStart = result<{ recorded: boolean; trigger: boolean; repositories: number }>(containerStartResponse)
    checkpoint.equal(containerStart.recorded, true)
    checkpoint.equal(containerStart.repositories, 0, '已登记仓库不被当成新发现重复登记')

    const healedRepository = join(root, 'healed-repository')
    await mkdir(healedRepository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: healedRepository, stdio: 'ignore' })
    const healed = result<{ recorded: boolean; trigger: boolean; repositories: number }>(await call({
      action: 'data-platform.hook-event', event: 'session_end',
      payload: { session_id: 'ffffffff-aaaa-bbbb-cccc-dddddddddddd', cwd: healedRepository, timestamp: '2026-03-01T10:03:00Z' },
    }))
    checkpoint.equal(healed.recorded, true)
    checkpoint.equal(healed.repositories, 1, '缺少 origin 的会话必须由后续事件记忆工作目录的仓库')
    const origins = JSON.parse(await readFile(join(dataDir, 'plugins', 'data-platform', 'data', 'state', 'session-origins.json'), 'utf8')) as {
      sessions: Record<string, { cwd: string; repositories: Array<{ identity: string; root: string }> }>
    }
    checkpoint.equal(origins.sessions['ffffffff-aaaa-bbbb-cccc-dddddddddddd']?.cwd, healedRepository, '缺少 origin 的会话必须由后续事件补齐')
    checkpoint.equal(origins.sessions['ffffffff-aaaa-bbbb-cccc-dddddddddddd']?.repositories.length, 1)

    await mkdir(join(sessionsRootPath, 'bbbb11112222'), { recursive: true })
    await writeFile(join(sessionsRootPath, 'bbbb11112222', 'session.json'), JSON.stringify({
      meta: { session_id: 'bbbbbbbb-1111-2222-3333-444444444444', schema_version: 1, message_count: 1 },
      state: {
        turn_counter: 0, total_session_tokens: 0,
        messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '无标题会话的用户第一条消息' }] }],
      },
    }))
    await mkdir(join(sessionsRootPath, 'cccc11112222'), { recursive: true })
    await writeFile(join(sessionsRootPath, 'cccc11112222', 'session.json'), JSON.stringify({
      meta: {
        session_id: 'cccccccc-9999-8888-7777-666666666666', schema_version: 1, custom_title: '排序与筛选会话',
        message_count: 1, primary_cwd: 'D:\\work\\icode-teams',
      },
      state: { turn_counter: 0, total_session_tokens: 0, messages: [], compressed_msgs: [{ summary_text: '讨论了按更新日期排序和按工作目录筛选。' }] },
    }))
    await call({ action: 'local.inventory.sync' })
    const mr7: AttributionListItem = {
      repositoryKey: 'group/repo', number: 7, verdict: 'caused',
      attributedAddedLines: 3, totalAddedLines: 4, bySource: { commit: 3 }, sourceOfTruth: 'commit',
      lineCompleteness: 'complete', coverageState: 'complete', reasons: [],
      title: '修复登录重试', webUrl: 'https://code.example.com/group/repo/pull/7',
      headRef: 'feature/login', baseRef: 'main', headSha: '0123456789abcdef0123456789abcdef01234567',
      updatedAt: '2026-03-01T09:00:00Z', sessionCount: 1,
      attributedFiles: 1, totalFiles: 1, excludedFiles: 0, hasCommitClaim: true,
    }
    const mr8: AttributionListItem = {
      repositoryKey: 'group/repo', number: 8, verdict: 'undetermined',
      attributedAddedLines: 2, totalAddedLines: 3, bySource: { commit: 1, local_session: 1 }, sourceOfTruth: 'mixed',
      lineCompleteness: 'partial', coverageState: 'partial', reasons: ['commit_unobserved'],
      webUrl: 'https://code.example.com/group/repo/pull/8',
      headRef: 'feature/undetermined', baseRef: 'main', headSha: 'fedcba9876543210fedcba9876543210fedcba98',
      updatedAt: '2026-03-02T09:00:00Z', sessionCount: 2,
      attributedFiles: 1, totalFiles: 2, excludedFiles: 2, hasCommitClaim: false,
    }
    const mr9: AttributionListItem = {
      repositoryKey: 'group/other', number: 9, verdict: 'not_caused',
      attributedAddedLines: 0, totalAddedLines: 5, bySource: {}, sourceOfTruth: 'commit',
      lineCompleteness: 'complete', coverageState: 'complete', reasons: [], sessionCount: 0,
      attributedFiles: 0, totalFiles: 3, excludedFiles: 0, hasCommitClaim: false,
    }
    const detailOf = (item: AttributionListItem, input: {
      precondition: LocalJudgementPrecondition
      run?: Partial<AttributionDetailResult['run']>
      sessions?: AttributionDetailResult['sessions']
      files?: AttributionDetailResult['files']
    }): AttributionDetailResult => ({
      pullRequest: {
        repositoryKey: item.repositoryKey, number: item.number, diffState: 'complete',
        ...(item.title === undefined ? {} : { title: item.title }),
        ...(item.webUrl === undefined ? {} : { webUrl: item.webUrl }),
        ...(item.headRef === undefined ? {} : { headRef: item.headRef }),
        ...(item.baseRef === undefined ? {} : { baseRef: item.baseRef }),
        ...(item.headSha === undefined ? {} : { headSha: item.headSha }),
        ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
      },
      run: {
        verdict: item.verdict, attributedAddedLines: item.attributedAddedLines, totalAddedLines: item.totalAddedLines,
        bySource: item.bySource, sourceOfTruth: item.sourceOfTruth, coverageState: item.coverageState,
        lineCompleteness: item.lineCompleteness, actorState: 'matched', reasons: item.reasons,
        ...input.run,
      },
      files: input.files ?? [],
      sessions: input.sessions ?? { mine: [], others: { declarations: 0, lines: 0 } },
      similarityPolicy: { state: 'calibrated', algorithmVersion: 1, thresholdSetId: 'ts-1' },
      precondition: input.precondition,
      candidateLocalIdentities: [],
    })
    const commitSession = { sessionId: '11111111-2222-3333-4444-555555555555', source: 'commit' as const, lines: 1, files: 1, title: 'feat(session) 登录重试' }
    const localSession = { sessionId: '99999999-8888-7777-6666-555555555555', source: 'local_session' as const, lines: 1, files: 1, title: 'fix(auth) 会话 A' }
    const attrDetails = new Map<string, AttributionDetailResult>([
      ['group/repo#7', detailOf(mr7, {
        precondition: { hasCommitClaim: true, verdict: 'caused', coverageState: 'complete', eligible: false },
        sessions: { mine: [{ ...commitSession, lines: 3 }], others: { declarations: 0, lines: 0 } },
        files: [{ path: 'src/foo.ts', changeKind: 'modify', additions: 4, deletions: 1, binary: false, addedRanges: [[10, 13]], attributedLines: 3 }],
      })],
      ['group/repo#8', detailOf(mr8, {
        precondition: { hasCommitClaim: false, verdict: 'undetermined', coverageState: 'partial', eligible: true },
        sessions: { mine: [commitSession, localSession], others: { declarations: 2, lines: 2 } },
        files: [{ path: 'src/bar.ts', changeKind: 'create', additions: 3, deletions: 1, binary: false, addedRanges: [[10, 12]], attributedLines: 2 }],
      })],
    ])
    const attrDiffs = new Map<string, DiffPageResult>([['group/repo#8:src/bar.ts', {
      path: 'src/bar.ts', changeKind: 'create', mode: 'full', eof: true,
      hunks: [{
        header: '@@ -9,2 +9,4 @@', oldStart: 9, oldLines: 2, newStart: 9, newLines: 4,
        lines: [
          { kind: 'context', oldLine: 9, newLine: 9, text: 'const before = 1' },
          { kind: 'del', oldLine: 10, text: 'const removed = 2' },
          { kind: 'add', newLine: 10, text: 'const a = 1' },
          { kind: 'add', newLine: 11, text: 'const b = 2' },
          { kind: 'add', newLine: 12, text: 'const c = 3' },
        ],
      }],
      claims: [
        { newLine: 10, sessionId: commitSession.sessionId, sessionTitle: commitSession.title, source: 'commit', evidenceLevel: 'line_exact', alignment: 'head_commit' },
        {
          newLine: 11, sessionId: localSession.sessionId, sessionTitle: localSession.title, source: 'local_session',
          evidenceLevel: 'line_exact', alignment: 'local_block', localSimilarity: { coverage: 0.82, thresholdSetId: 'ts-1' },
        },
      ],
    }]])
    const attrAssociateCancelled: AssociateOutcome = {
      outcome: 'cancelled', repositoryKey: 'group/repo', number: 8,
      reason: '本地没有与该 MR 修改内容强相关的会话，未产生归因结论', candidates: 3, screened: 12,
    }
    let loggedIn = false
    let localSessionsStub: LocalSessionsResult | undefined
    let statusCollectionStub: StatusProjection['collection'] | undefined
    let rejectStatus = false
    const taskRow = {
      id: 'session-1', category: 'session', subject: 'aaaaaaaa-1111-2222-3333-444444444444', state: 'running',
      stage: 'capture', cursor: '2', source: '手动上报', stats: { retries: 1 },
      createdAt: '2026-03-01T10:00:00Z', updatedAt: '2026-03-01T10:01:00Z', retryTimes: ['2026-03-01T10:00:30Z'],
    }
    let attrAssociateOutcome: AssociateOutcome = attrAssociateCancelled
    let attrSweep: AttributionRefreshResult['sweep'] = { discovered: 0, examined: 3, computed: 1, remaining: 0, skipped: [] }
    const attrCodeArtifact = async (version: string) => {
      const artifactFile = join(root, `code-attribution-${version}.artifact.json`)
      const packed = await packCodeAttribution(version, artifactFile)
      const directory = join(root, `code-attribution-${version}`)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
      await Promise.all(Object.entries(packed.files).map(([name, source]) => writeFile(join(directory, name), source)))
      return { manifest: packed.manifest, artifactPath: directory }
    }
    const appliedAttr = await request('/api/bundles/apply', await attrCodeArtifact('1.0.0'))
    checkpoint.equal(appliedAttr.response.status, 200)
    const callAttr = (body: unknown) => request('/api/bundles/code-attribution/call', body)

    const stubResponse = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
    const operations = new UiOperations()
    const attrOperations = new AttributionUiOperations()
    const clientFetch = async (url: string, init: RequestInit): Promise<unknown> => {
      const command = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      const action = typeof command.action === 'string' ? command.action : ''
      if (url.includes('/api/bundles/code-attribution/')) {
        if (action === 'ui.submit') return stubResponse(200, { result: attrOperations.submit(async () => {
          const response = await clientFetch(url, { ...init, body: JSON.stringify(command.command) }) as Response
          const value = JSON.parse(await response.text())
          if (!response.ok) throw Object.assign(new Error(value.error), { status: response.status })
          return value.result
        }) })
        if (action === 'ui.result') {
          try { return stubResponse(200, { result: attrOperations.read(String(command.id)) }) }
          catch (error) { return stubResponse((error as { status?: number }).status ?? 400, { error: (error as Error).message }) }
        }
        if (action === 'attribution.list') {
          return stubResponse(200, { result: { items: command.from ? [] : [mr7, mr8, mr9], repositoryAuthority: ['codehub-primary'] } })
        }
        if (action === 'attribution.refresh') {
          return stubResponse(200, { result: { items: [mr7, mr8, mr9], repositoryAuthority: ['codehub-primary'], sweep: attrSweep } })
        }
        if (action === 'attribution.get') {
          const detail = attrDetails.get(`${String(command.repositoryKey)}#${String(command.number)}`)
          return detail === undefined ? stubResponse(404, { error: 'MR 不存在' }) : stubResponse(200, { result: detail })
        }
        if (action === 'attribution.locate') {
          const detail = attrDetails.get('group/repo#8')
          return stubResponse(200, { result: { ...detail, repositoryKey: 'group/repo', number: 8 } })
        }
        if (action === 'attribution.diff') {
          const page = attrDiffs.get(`${String(command.repositoryKey)}#${String(command.number)}:${String(command.path)}`)
          return page === undefined ? stubResponse(400, { error: `diff_unavailable：没有 ${String(command.path)} 的正文` }) : stubResponse(200, { result: page })
        }
        if (action === 'attribution.associate') return stubResponse(200, { result: attrAssociateOutcome })
        if (action === 'attribution.calibrate') return stubResponse(200, { result: { outcome: 'nothing-to-do', samples: 0, state: 'uncalibrated', contributors: 0 } })
        const response = await fetch(`http://127.0.0.1:${core.port}${url}`, { ...init, headers: { ...auth, ...init.headers as Record<string, string> } })
        if (action !== 'status' || !loggedIn) return response
        const value = await response.json() as { result?: Record<string, unknown> }
        return stubResponse(response.status, { result: { ...value.result, auth: 'ready' } })
      }
      if (action === 'ui.submit') return stubResponse(200, { result: operations.submit(async () => {
        const response = await clientFetch(url, { ...init, body: JSON.stringify(command.command) }) as Response
        const value = JSON.parse(await response.text())
        if (!response.ok) throw Object.assign(new Error(value.error), { status: response.status })
        return value.result
      }) })
      if (action === 'ui.result') {
        try { return stubResponse(200, { result: operations.read(String(command.id)) }) }
        catch (error) { return stubResponse((error as { status?: number }).status ?? 400, { error: (error as Error).message }) }
      }
      if (action === 'status' && rejectStatus) return stubResponse(503, { error: '配置暂不可读' })
      if (action === 'collection.detect' && localSessionsStub !== undefined) return stubResponse(200, { result: localSessionsStub })
      if (action === 'tasks.list' && command.category === 'session') return stubResponse(200, { result: { items: [taskRow] } })
      const response = await fetch(`http://127.0.0.1:${core.port}${url}`, { ...init, headers: { ...auth, ...init.headers as Record<string, string> } })
      if (action !== 'status' || (!loggedIn && statusCollectionStub === undefined)) return response
      const value = await response.json() as { result?: Record<string, unknown> }
      return stubResponse(response.status, {
        result: {
          ...value.result,
          ...(loggedIn ? { auth: 'ready' } : {}),
          ...(statusCollectionStub === undefined ? {} : { collection: statusCollectionStub }),
        },
      })
    }
    const [uiBundle, attrUiBundle] = await Promise.all([
      build({
        stdin: {
          contents: `import { observeBrowserOperation, tracedJson } from './business/tests/fixtures/data-platform/ui-telemetry-stub.ts'
export { contributions, mount, uiApi, version } from './business/domain/data-platform/src/client/ui/index.ts'
export const observation = { observeBrowserOperation, tracedJson }
`,
          resolveDir: process.cwd(), loader: 'ts',
        },
        bundle: true, write: false, format: 'cjs', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0"' },
      }),
      build({
        stdin: {
          contents: `import { observeBrowserOperation, tracedJson } from './business/tests/fixtures/data-platform/ui-telemetry-stub.ts'
export { contributions, mount, uiApi, version } from './business/domain/code-attribution/src/client/ui/index.ts'
export const observation = { observeBrowserOperation, tracedJson }
`,
          resolveDir: process.cwd(), loader: 'ts',
        },
        bundle: true, write: false, format: 'cjs', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0"' },
      }),
    ])
    const module = { exports: {} as { version: string; uiApi: string; contributions: unknown[]; observation: unknown; mount(element: unknown, context: unknown): () => void } }
    const attrModule = { exports: {} as { version: string; uiApi: string; contributions: unknown[]; observation: unknown; mount(element: unknown, context: unknown): () => void } }
    const container = fakeNode('main')
    const settings = fakeNode('main')
    const attrContainer = fakeNode('main')
    const attrSettings = fakeNode('main')
    const mountAbort = new AbortController()
    const settingsAbort = new AbortController()
    const attrAbort = new AbortController()
    runInNewContext(uiBundle.outputFiles[0].text, {
      module, exports: module.exports,
      document: { createElement: (tag: string) => fakeNode(tag) },
      AbortController, setTimeout, clearTimeout,
      fetch: (url: string, init: RequestInit) => clientFetch(url, init),
    })
    runInNewContext(attrUiBundle.outputFiles[0].text, {
      module: attrModule, exports: attrModule.exports,
      document: { createElement: (tag: string) => fakeNode(tag) },
      AbortController, setTimeout, clearTimeout,
      fetch: (url: string, init: RequestInit) => clientFetch(url, init),
    })
    checkpoint.equal(module.exports.version, '1.0.0')
    checkpoint.equal(module.exports.uiApi, '13', '页面声明 UI API 13，组合会话管理页签并保留隐藏路由；观测仍由宿主注入')
    checkpoint.equal(attrModule.exports.version, '1.0.0')
    checkpoint.equal(attrModule.exports.uiApi, '13')
    let unmountSettings = module.exports.mount(settings, { observation: module.exports.observation, signal: settingsAbort.signal, contributionId: 'data-platform-settings', teamId: 'team-a', projectId: 'project-a' })
    checkpoint.equal((findText(settings, '返回同步管理') as unknown as { href: string }).href, '#agent-sessions?tab=sync')
    const actions = fakeNode('nav')
    const disposeActions = module.exports.mount(actions, { observation: module.exports.observation, signal: mountAbort.signal, contributionId: 'session-actions', teamId: 'team-a', projectId: 'project-a' })
    checkpoint.equal((findText(actions, '采集设置') as unknown as { href: string }).href, '#extension/data-platform/data-platform-settings')
    disposeActions()
    checkpoint.equal(actions.children.length, 0)
    const unmount = module.exports.mount(container, { observation: module.exports.observation, signal: mountAbort.signal, contributionId: 'data-platform-page' })
    let unmountAttrPage: (() => void) | undefined
    let unmountAttrSettings: (() => void) | undefined
    const idle = () => until(() => findText(container, '刷新列表')?.disabled === false, () => textOf(container))
    const idleSettings = () => until(() => (findText(settings, '开启授权') ?? findText(settings, '关闭授权'))?.disabled === false, () => textOf(settings))
    const idleAttrSettings = () => until(() => findNode(attrSettings, node => node.type === 'radio' && node.value === 'teams')?.disabled === false, () => textOf(attrSettings))
    const countCards = () => {
      let count = 0
      const walk = (node: FakeNode) => {
        if (node.textContent === '打开会话文件夹') count += 1
        for (const child of node.children) walk(child)
      }
      walk(container)
      return count
    }
    const findNodes = (node: FakeNode, predicate: (candidate: FakeNode) => boolean): FakeNode[] => {
      const hits: FakeNode[] = []
      const walk = (candidate: FakeNode) => {
        if (predicate(candidate)) hits.push(candidate)
        for (const child of candidate.children) walk(child)
      }
      walk(node)
      return hits
    }
    const findTexts = (node: FakeNode, label: string): FakeNode[] => findNodes(node, candidate => candidate.textContent === label)
    const countText = (node: FakeNode, label: string): number => findTexts(node, label).length
    try {
      await idle()
      const rendered = () => textOf(container)
      checkpoint.equal(findText(container, '会话上报'), undefined, '插件页面不得再渲染与 Shell 页面头重复的标题')
      checkpoint.equal(findText(container, '本地会话与已上报会话的同步关系。内容不一致的会话会自动补同步，未上报的会话需要你确认后上报。'), undefined, '提示文案必须删除')
      checkpoint.equal(findNode(container, node => node.tag === 'nav' && node.className === 'dp-view-switch'), undefined, '会话页不再渲染代码归因切换器')
      checkpoint.equal(findText(container, '代码归因'), undefined, '会话页不得渲染代码归因页签')
      checkpoint.equal(findText(container, '前往项目会话'), undefined)
      const switchStyle = findNode(container, node => node.tag === 'style')
      checkpoint.ok(switchStyle && !/#[0-9a-fA-F]{3,8}\b/.test(String((switchStyle as unknown as { textContent?: string }).textContent)), '页面样式不得使用裸色值')
      checkpoint.ok(switchStyle && String((switchStyle as unknown as { textContent?: string }).textContent).includes('[data-platform-page] [hidden]{display:none!important}'), '页面必须自带 [hidden] 兜底规则（不依赖宿主样式版本）')
      checkpoint.equal((container as unknown as { dataset?: Record<string, string> }).dataset?.['data-platform-page'], '', '页面容器必须带 data-platform-page 作用域标记')
      const settingsEntry = findNode(container, node => node.tag === 'a' && node.textContent === '采集设置')
      checkpoint.ok(settingsEntry, '页面头必须保留采集设置入口')
      checkpoint.equal(settingsEntry!.className, 'ui-button', '采集设置是标准动作按钮（ui-button）')
      checkpoint.equal((settingsEntry as unknown as { href?: string }).href, '#extension/data-platform/data-platform-settings', '采集设置入口指向设置页路由')
      const sessionsPane = findNode(container, node => node.id === 'data-platform-sessions')
      checkpoint.ok(sessionsPane, '页面必须有会话同步 pane（#data-platform-sessions）')
      checkpoint.equal(findNode(container, node => node.id === 'data-platform-attribution'), undefined, '会话页不再包含归因 pane')
      checkpoint.equal(findText(container, '上报队列明细'), undefined, '上报队列不再是折叠区（常驻区块）')
      checkpoint.equal(findText(container, '运行状态与依赖标注'), undefined, '「运行状态与依赖标注」区块必须删除')
      checkpoint.equal(findText(container, '已上报数据'), undefined, '「已上报数据」区块必须删除')
      checkpoint.ok(findText(container, '会话采集任务'))
      checkpoint.equal(findText(container, '同步概览'), undefined)
      const task = findNode(container, node => node.tag === 'details' && node.dataset.task === taskRow.id)
      checkpoint.ok(task)
      checkpoint.ok(findText(task!, taskRow.subject))
      checkpoint.match(textOf(task!), /手动上报/)
      checkpoint.match(textOf(task!), /重试于/)
      checkpoint.match(rendered(), /排序与筛选会话/, '最近的会话必须出现在折叠清单里')
      checkpoint.match(rendered(), /UUID cccccccc-9999-8888-7777-666666666666 · 首轮时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2}（文件 mtime（前两者缺失）） · 最近更新 \d{4}-\d{2}-\d{2} \d{2}:\d{2}（文件 mtime）/, '任务信息必须简写成首轮时间与最近更新，且已换算到本地时区')
      checkpoint.match(rendered(), /工作目录 D:\\work\\icode-teams/, '简略信息必须带上会话发生的工作目录')
      checkpoint.match(rendered(), /内容摘要：讨论了按更新日期排序和按工作目录筛选。/, '会话标题与本地自然语言摘要各自展示')
      checkpoint.match(rendered(), /内容摘要：无标题会话的用户第一条消息/, '没有原生摘要的会话显示用户消息缩略')
      checkpoint.ok(findText(container, '打开会话文件夹'), '本地会话必须能一键打开会话文件夹')
      checkpoint.equal(findText(container, '同步原生记录'), undefined, '无法判定同步状态时不得把重试按钮说成「上报该会话」')
      checkpoint.equal(findText(container, '批量同步（0）')?.disabled, true, '无法判定时不得把所有会话都当成待上报')
      checkpoint.ok(findText(container, '重新上报'), '无法判定时必须给出单会话重试入口')
      checkpoint.equal(findText(container, '刷新列表')?.disabled, false, '比对不可用时「刷新状态」必须可用')

      checkpoint.equal(countCards(), 3, '默认展开并显示第一页')
      checkpoint.match(rendered(), /显示第 1–3 个，共 3 个/)
      const collapse = findText(container, '收起')
      checkpoint.ok(collapse, '展开后必须给出收起入口')
      collapse!.click()
      await idle()
      checkpoint.equal(countCards(), 2, '收起后回到折叠态')

      const filterFieldLabel = findText(container, '筛选会话')
      checkpoint.ok(filterFieldLabel, '必须提供会话筛选框（标签「筛选会话」）')
      const filterInput = findNode(filterFieldLabel!.tag === 'label' ? filterFieldLabel! : container, node => node.tag === 'input')
      checkpoint.ok(filterInput, '必须提供会话筛选输入框')
      checkpoint.equal(filterInput!.placeholder, '输入关键词或 UUID', '筛选框提示语必须说明支持关键词与 UUID')
      const query = (value: string) => { filterInput!.value = value; filterInput!.dispatch('input') }
      query('cccccccc-9999')
      checkpoint.equal(countCards(), 1, '按截断 UUID 筛选必须命中一个会话')
      checkpoint.match(rendered(), /筛选「cccccccc-9999」命中 1 个/)
      query('cccccccc99998888')
      checkpoint.equal(countCards(), 1, '去掉连字符的截断 UUID 也必须命中')
      query('排序与筛选')
      checkpoint.equal(countCards(), 1, '按任务标题关键字必须命中')
      query('cccc1111')
      checkpoint.equal(countCards(), 1, '按会话目录前缀也必须命中')
      query('不存在的关键字')
      checkpoint.equal(countCards(), 0, '无命中时不得渲染任何会话卡')
      checkpoint.match(rendered(), /没有会话匹配当前筛选。/)
      findText(container, '清除筛选')!.click()
      await idle()
      checkpoint.equal(countCards(), 2, '清除筛选后回到折叠态')

      checkpoint.equal(findNode(container, node => node.className.includes('ui-dialog')), undefined, '数据页不得再渲染管理对话框')
      checkpoint.ok(findText(container, '采集设置'), '数据页必须保留采集设置入口')
      checkpoint.ok(!textOf(container).includes('采集授权'), '配置面必须移出数据页')
      await idleSettings()
      const settingsText = () => textOf(settings)
      checkpoint.equal(findText(settings, '返回会话上报'), undefined)

      checkpoint.match(settingsText(), /采集授权/)
      checkpoint.match(settingsText(), /数据将上传到：https:\/\/hub\.example\.invalid/, '采集授权块必须显示数据将上传到的地址')
      checkpoint.match(settingsText(), /本地会话存储（采集范围）/, '本地会话存储块必须存在')
      checkpoint.doesNotMatch(settingsText(), /git hook 配置/, 'Hook 装配 UI 必须移出 data-platform')
      checkpoint.doesNotMatch(settingsText(), /代码归因来源/, '代码归因设置已拆分至 code-attribution')
      checkpoint.equal(findNodes(settings, node => node.tag === 'input' && node.type === 'radio').length, 0)
      checkpoint.equal(findText(settings, '开启 Git notes 回写'), undefined)
      checkpoint.equal(findText(settings, '重新检测 Git AI'), undefined)
      checkpoint.match(settingsText(), /Hook 检测与修复/, '采集设置必须提供 Hook 检测与修复区块')
      findText(settings, '重新检测')!.click()
      await until(() => settingsText().includes('无法检测：'), settingsText)
      checkpoint.match(settingsText(), /无法检测：/, 'hook-management 不可用时必须把原因显示出来')
      checkpoint.match(settingsText(), /hook-management/, '不可用原因必须点名依赖')
      checkpoint.ok(findText(settings, '重新检测'), '必须提供重新检测入口')
      checkpoint.ok(findText(settings, '一键重装'), '必须提供一键重装入口')
      checkpoint.equal(findText(settings, '一键重装')!.disabled, false, '已授权时一键重装必须可用')
      checkpoint.ok(findText(settings, '添加仓库'), '必须提供添加仓库入口')
      checkpoint.match(settingsText(), /已接入的代码仓库/, '必须有一行说明接入仓库与自动记录的关系')
      checkpoint.match(settingsText(), /最近执行/, '采集设置必须提供最近执行状态区块')
      findText(settings, '刷新执行记录')!.click()
      await until(() => /无法读取执行记录：|本次运行期还没有执行记录/.test(settingsText()), () => settingsText())
      checkpoint.match(settingsText(), /无法读取执行记录：/, 'hook-management 不可用时执行记录区块必须写出原因')

      const refreshState = findText(container, '刷新列表')!
      refreshState.click()
      checkpoint.equal(refreshState.disabled, true)
      await idle()
      checkpoint.equal(refreshState.disabled, false)

      const localDirLabel = findText(settings, 'iCode 会话根目录')
      checkpoint.ok(localDirLabel, 'missing local dir field')
      const localDirInput = findNode(localDirLabel!, node => node.tag === 'input')
      checkpoint.equal(localDirInput!.value, join(root, 'sessions'), '进入采集设置时必须回显已配置的目录')

      const configRootInput = findNode(findText(settings, 'iCode 配置目录')!, node => node.tag === 'input')
      checkpoint.ok(configRootInput, 'missing declared config root field')
      checkpoint.equal(configRootInput!.value, '', '未配置时输入框为空（按会话目录推导）')
      configRootInput!.value = join(root, 'declared-config')
      findText(settings, '保存采集范围')!.click()
      await idleSettings()
      const afterSave = result<StatusProjection>(await call({ action: 'status' }))
      checkpoint.equal(afterSave.collection.icodeConfigRoot, join(root, 'declared-config'), '保存必须把 iCode 配置目录写入采集范围')
      checkpoint.equal(afterSave.collection.sessionsRoot, join(root, 'sessions'), '保存不得丢失已配置的会话根')

      const realLocal = result<LocalSessionsResult>(await call({ action: 'local.sessions' }))
      const realStatus = result<StatusProjection>(await call({ action: 'status' }))
      statusCollectionStub = { ...realStatus.collection, sessionsRoot: undefined }
      localSessionsStub = { ...realLocal, sessionsRoot: join(root, 'chrys', 'sessions'), rootSource: 'detected' }
      unmountSettings()
      unmountSettings = module.exports.mount(settings, { observation: module.exports.observation, signal: settingsAbort.signal, contributionId: 'data-platform-settings' })
      await idleSettings()
      const detectedDirInput = findNode(findText(settings, 'iCode 会话根目录')!, node => node.tag === 'input')
      await until(() => detectedDirInput!.value === join(root, 'chrys', 'sessions'), () => `detectedDirInput=${detectedDirInput!.value}`)
      checkpoint.equal(detectedDirInput!.value, join(root, 'chrys', 'sessions'), '未配置采集范围时，挂载自动探测到的会话根必须默认回填输入框')
      await until(() => findText(settings, '检测目录')?.disabled === false, () => textOf(settings))
      findText(settings, '检测目录')!.click()
      await until(() => findText(settings, '检测目录')?.disabled === false, () => textOf(settings))
      checkpoint.equal(detectedDirInput!.value, join(root, 'chrys', 'sessions'), '手动检测后探测到的会话根保持回填')
      checkpoint.equal(findNode(findText(settings, 'iCode 配置目录')!, node => node.tag === 'input')!.value, join(root, 'declared-config'), '已配置的 iCode 配置目录必须回填')
      localSessionsStub = undefined
      statusCollectionStub = undefined

      unmountAttrSettings = attrModule.exports.mount(attrSettings, { observation: attrModule.exports.observation, signal: attrAbort.signal, contributionId: 'code-attribution-settings' })
      await idleAttrSettings()
      const attrModeRadios = findNodes(attrSettings, node => node.tag === 'input' && node.type === 'radio')
      checkpoint.equal(attrModeRadios.length, 2, '归因来源必须是两个互斥选项')
      checkpoint.deepEqual(attrModeRadios.map(radio => radio.value).sort(), ['git-ai', 'teams'])
      checkpoint.equal(findText(attrSettings, '重新检测 Git AI'), undefined, 'Teams 模式只挂载 Git Note 配置')
      const enableNotes = findText(attrSettings, '开启 Git notes 回写')!
      const noteFormat = findNode(findText(attrSettings, 'Git notes 格式')!, node => node.tag === 'select')!
      checkpoint.equal(noteFormat.value, '')
      checkpoint.equal(enableNotes.disabled, true)
      noteFormat.value = 'codehub'
      noteFormat.dispatch('change')
      checkpoint.equal(enableNotes.disabled, false)
      checkpoint.equal(result<AttributionStatusProjection>(await callAttr({ action: 'status' })).authorNote, undefined)
      enableNotes.click()
      await idleAttrSettings()
      const notesEnabled = result<AttributionStatusProjection>(await callAttr({ action: 'status' }))
      checkpoint.equal(notesEnabled.authorNote, 'codehub')
      checkpoint.equal(result<StatusProjection>(await call({ action: 'status' })).collection.sessionsRoot, join(root, 'sessions'), '回写开关不得影响 data-platform 的会话目录')
      findText(attrSettings, '关闭 Git notes 回写')!.click()
      await idleAttrSettings()
      checkpoint.equal(result<AttributionStatusProjection>(await callAttr({ action: 'status' })).authorNote, undefined)

      const missingRoot = join(root, 'isolated', 'missing-session-directory')
      const detected = result<{ rootError?: string; probed: string[] }>(await call({ action: 'collection.detect', root: missingRoot }))
      checkpoint.ok(detected.rootError)
      checkpoint.ok(detected.probed.includes(missingRoot))

      const storageAlert = findNode(settings, node => node.className.includes('error') && node.dataset.role === 'alert' && node.dataset.layer !== 'settings')
      checkpoint.ok(storageAlert, '缺少存储告警元素')
      checkpoint.equal(storageAlert!.hidden, true, '已探测到 iCode 存储位置时不得显示红字告警')
      detectedDirInput!.value = missingRoot
      findText(settings, '保存采集范围')!.click()
      await idleSettings()
      checkpoint.equal(storageAlert!.hidden, false)
      checkpoint.match(storageAlert!.textContent, /目录不存在/)
      detectedDirInput!.value = join(root, 'sessions')
      findText(settings, '保存采集范围')!.click()
      await idleSettings()
      checkpoint.equal(storageAlert!.hidden, true)
      checkpoint.match(settingsText(), /数据将上传到：https:\/\/hub\.example\.invalid/, '采集授权块仍须显示数据上传地址')

      const consentToggle = findText(settings, '关闭授权')
      checkpoint.ok(consentToggle, 'missing consent toggle')
      consentToggle!.click()
      await idleSettings()
      checkpoint.match(settingsText(), /操作失败：.*hook-management/, '缺少 hook-management 时关闭授权的卸载步骤必须显式失败')

      findText(container, '刷新列表')!.click()
      await idle()
      checkpoint.equal(findText(container, '重新上报')?.disabled, true, '未授权时不得可上报')

      unmountSettings()
      rejectStatus = true
      unmountSettings = module.exports.mount(settings, { observation: module.exports.observation, signal: settingsAbort.signal, contributionId: 'data-platform-settings' })
      await until(() => findText(settings, '重新读取配置')?.hidden === false, settingsText)
      checkpoint.equal(findText(settings, '开启授权')?.disabled, true)
      rejectStatus = false
      findText(settings, '重新读取配置')!.click()
      await idleSettings()
      findText(settings, '开启授权')!.click()
      await idleSettings()
      checkpoint.match(settingsText(), /操作失败：.*hook-management/, '缺少 hook-management 时开启授权的装配步骤必须显式失败')

      unmountAttrPage = attrModule.exports.mount(attrContainer, { observation: attrModule.exports.observation, signal: attrAbort.signal, contributionId: 'code-attribution-page' })
      const attributionText = () => textOf(attrContainer)
      const awaitAttr = (pattern: RegExp) => until(() => pattern.test(attributionText()), () => attributionText())
      await awaitAttr(/需要登录/)
      checkpoint.match(attributionText(), /需要登录：身份插件未加载/, '未登录时归因业务入口必须显式说明"需要登录"')
      checkpoint.equal(findText(attrContainer, '刷新列表')?.disabled, true, '未登录时「刷新列表」必须禁用')
      checkpoint.equal(findText(sessionsPane!, '归因列表'), undefined, '会话同步 pane 不得混入归因内容')
      checkpoint.ok(findText(attrContainer, '归因列表'), '归因内容必须渲染在 code-attribution 页面里')

      loggedIn = true
      unmountAttrPage()
      unmountAttrPage = attrModule.exports.mount(attrContainer, { observation: attrModule.exports.observation, signal: attrAbort.signal, contributionId: 'code-attribution-page' })
      await awaitAttr(/group\/repo !7/)
      const listCards = () => findNodes(attrContainer, node => node.tag === 'div' && node.className === 'ui-section' && /MR !\d+|group\/\w+ !\d+/.test(textOf(node)))
      checkpoint.match(attributionText(), /group\/repo !7 修复登录重试/, '标题行必须给出仓库显示名 + 编号 + 标题')
      checkpoint.match(attributionText(), /MR !8/, '标题为空时必须退成 MR !<number>')
      checkpoint.match(attributionText(), /归因 3\/4 行 · 文件 1\/1 · 来源 提交 3 行 \/ 本地 0 行/, '事实行 2 必须给出归因行数、文件数与来源拆分')
      checkpoint.match(attributionText(), /未判定原因：commit_unobserved/, '事实行 4 必须给出未判定原因码')
      checkpoint.match(attributionText(), /分母不完整：line_completeness=partial/, '分母不完整必须显式')
      checkpoint.match(attributionText(), /未关联到会话/, '没有会话时必须说「未关联到会话」')
      checkpoint.match(attributionText(), /在代码仓打开/, '有 web_url 时必须给代码仓外链')
      checkpoint.match(attributionText(), /代码仓连接：codehub-primary/, '侧栏必须显示本次列表应答里的代码仓连接')
      checkpoint.match(attributionText(), /判决分布（3 条）/, '侧栏必须给出判决计数')
      const distribution = findNode(attrContainer, node => node.children.some(child => child.textContent === '判决分布（3 条）'))!
      checkpoint.equal(distribution.hidden, false)
      const counts = distribution.children.filter(child => child.className === 'ca-count-row')
      checkpoint.equal(counts.length, 4)
      checkpoint.equal(counts.reduce((sum, row) => sum + Number.parseInt(row.children[1].textContent, 10), 0), 3)
      for (const row of counts) checkpoint.deepEqual(row.children.map(child => child.tag), ['span', 'b'])
      checkpoint.match(attributionText(), /文件 1\/2/, '事实行 2 必须给出文件 x/y')
      checkpoint.match(attributionText(), /已排除生成物 2 个文件/, '排除生成物只在 > 0 时出现')
      checkpoint.match(attributionText(), /相似度标定：未获取/, '没有详情应答时不得编造标定状态')

      const range = findNode(attrContainer, node => node.tag === 'select' && textOf(node).includes('全部时间'))!
      range.value = '7'
      range.dispatch('change')
      await awaitAttr(/没有符合条件的归因结论/)
      checkpoint.equal(distribution.hidden, true)
      await until(() => findText(attrContainer, '清空筛选')?.disabled === false, attributionText)
      findText(attrContainer, '清空筛选')!.click()
      await awaitAttr(/group\/repo !7/)
      checkpoint.equal(range.value, '')
      checkpoint.equal(findText(attrContainer, '清空筛选'), undefined)
      attrSweep = { discovered: 1, examined: 4, computed: 2, remaining: 2, skipped: [{ number: 12, reason: 'budget_exceeded' }] }
      findText(attrContainer, '刷新列表')!.click()
      await awaitAttr(/扫描 4 个 · 重算 2 个 · 剩余 2 个 · 窗口 90 天/)
      checkpoint.match(attributionText(), /跳过 1 个：!12 budget_exceeded/, '跳过的 MR 与原因必须显式可见')
      const continueRefresh = findText(attrContainer, '继续刷新')
      checkpoint.ok(continueRefresh, '服务端还有剩余时必须给「继续刷新」')
      checkpoint.equal(continueRefresh!.hidden, false, '剩余 > 0 时「继续刷新」必须可见')
      attrSweep = { discovered: 0, examined: 2, computed: 1, remaining: 0, skipped: [] }
      continueRefresh!.click()
      await awaitAttr(/扫描 2 个/)
      checkpoint.equal(findText(attrContainer, '继续刷新')?.hidden, true, '剩余为 0 时不得再给「继续刷新」')

      const mr7Card = listCards().find(card => textOf(card).includes('group/repo !7'))
      const mr8Card = listCards().find(card => textOf(card).includes('MR !8'))
      const mr9Card = listCards().find(card => textOf(card).includes('MR !9'))
      checkpoint.ok(mr7Card && mr8Card && mr9Card, '列表必须渲染服务端返回的三条结论')
      checkpoint.equal(countText(mr7Card!, '补统计'), 0, '已有 sha 判据的 MR 不得渲染「补统计」')
      checkpoint.equal(countText(mr9Card!, '补统计'), 0, '已验证的否定判据（not_caused）不得渲染「补统计」')
      checkpoint.equal(countText(mr8Card!, '补统计'), 1, '尚无 sha 判据的 MR 必须给出「补统计」')
      checkpoint.equal(countText(mr9Card!, '在代码仓打开'), 0, 'web_url 缺失时不得给出代码仓外链')

      findTexts(attrContainer, '查看详情')[0]!.click()
      await awaitAttr(/已有 sha 判据（归因成立 · 覆盖 完整）/)
      const detail7 = findNode(attrContainer, node => node.tag === 'section' && textOf(node).includes('返回列表'))
      checkpoint.ok(detail7, '详情必须给出「返回列表」入口')
      checkpoint.equal(countText(detail7!, '补统计'), 0, 'eligible=false 时不得渲染「补统计」按钮')
      checkpoint.match(textOf(detail7!), /本人 · 提交 · 3 行/, '关联会话必须给出来源与行数')
      checkpoint.match(attributionText(), /相似度标定：已标定 · v1 · ts-1/, '侧栏必须显示详情应答里的相似度标定状态')
      findText(attrContainer, '返回列表')!.click()
      await awaitAttr(/group\/repo !7 修复登录重试/)

      findTexts(attrContainer, '查看详情')[1]!.click()
      await awaitAttr(/尚无 sha 判据（无法判定 · 覆盖 部分）/)
      const detail8 = findNode(attrContainer, node => node.tag === 'section' && textOf(node).includes('返回列表'))
      checkpoint.equal(countText(detail8!, '补统计'), 1, 'eligible=true 时才有「补统计」按钮')
      checkpoint.match(textOf(detail8!), /他人（已聚合）/, '他人会话只能以聚合计数出现')
      findText(attrContainer, '展开正文')!.click()
      await awaitAttr(/const a = 1/)
      const lineRow = (text: string) => findNodes(attrContainer, node => node.className.includes('ui-line-row')).find(row => textOf(row).includes(text))
      const tagTexts = (label: string) => {
        const row = lineRow(label)
        checkpoint.ok(row, `缺少 diff 行：${label}`)
        return row!.children.filter(child => child.className.includes('ui-tag')).map(child => child.textContent)
      }
      checkpoint.deepEqual(tagTexts('const a = 1'), ['[提交] feat(session) 登录重试'], '提交来源的新增行必须带 [提交] 标签')
      checkpoint.deepEqual(tagTexts('const b = 2'), ['[本地] fix(auth) 会话 A（coverage 0.82）'], '本来源的新增行必须带 [本地] 标签')
      checkpoint.deepEqual(tagTexts('const c = 3'), ['（未归因）'], '没有声明的新增行必须显示「（未归因）」')
      checkpoint.deepEqual(tagTexts('const before = 1'), [], '上下文行不得给来源标签')
      checkpoint.deepEqual(tagTexts('const removed = 2'), [], '删除行不得给来源标签')
      checkpoint.match(attributionText(), /已完整加载/, 'eof 之后才允许声称完整')

      findText(detail8!, '补统计')!.click()
      await awaitAttr(/本地没有与该 MR 修改内容强相关的会话/)
      checkpoint.ok(findText(attrContainer, '再试一次'), '取消归因必须保留「再试一次」入口')

      const urlInput = findNode(attrContainer, node => node.tag === 'input' && node.placeholder.includes('pull/12'))
      checkpoint.ok(urlInput, '必须提供 MR/PR 链接输入框')
      urlInput!.value = 'https://code.example.com/group/repo/pull/8'
      findText(attrContainer, '定位')!.click()
      await until(() => /已定位 group\/repo !8/.test(textOf(attrContainer)), () => textOf(attrContainer))
      findText(attrContainer, '返回列表')!.click()
      await awaitAttr(/（URL 定位）/)
      const pinnedCard = listCards().find(card => textOf(card).includes('（URL 定位）'))
      checkpoint.ok(pinnedCard, '定位结果必须在列表里置顶显示')
      checkpoint.equal(listCards()[0], pinnedCard, '定位结果必须排在列表最前（不做整表刷新）')
    } finally {
      unmount()
      unmountSettings()
      unmountAttrPage?.()
      unmountAttrSettings?.()
    }
    checkpoint.equal(container.children.length, 0, 'mount 清理必须清空页面容器')
    checkpoint.equal(settings.children.length, 0, 'mount 清理必须清空采集设置容器')
    checkpoint.equal(attrContainer.children.length, 0)
    checkpoint.equal(attrSettings.children.length, 0)

    const turnRepository = join(root, 'repo-turn')
    await mkdir(turnRepository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: turnRepository, stdio: 'ignore' })
    const turnSession = 'dddddddd-1111-2222-3333-444444444444'
    await mkdir(join(sessionsRootPath, shortSessionDirectory(turnSession)), { recursive: true })
    await writeFile(join(sessionsRootPath, shortSessionDirectory(turnSession), 'session.json'), JSON.stringify({
      meta: { session_id: turnSession, schema_version: 1, message_count: 0, primary_cwd: plainDirectory },
      state: {
        turn_counter: 1,
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: join(turnRepository, 'src', 'a.ts'), operation: 'create', source: 'write_file', after_hash: 'a'.repeat(64) }] }] },
      },
    }))
    const afterTurn = result<{ recorded: boolean; trigger: boolean; repositories: number }>(await call({
      action: 'data-platform.hook-event', event: 'after_turn',
      payload: { session_id: turnSession, cwd: plainDirectory, timestamp: '2026-03-01T10:02:00Z' },
    }))
    checkpoint.equal(afterTurn.recorded, true)
    checkpoint.equal(afterTurn.trigger, true, 'after_turn 是触发型事件')
    checkpoint.equal(afterTurn.repositories, 0, '派发不读 session.json：仓库补记忆移入会话任务的改动项段')
    const queuedTurn = result<{ items: Array<{ category: string; subject: string }> }>(await call({ action: 'tasks.list', category: 'session' }))
    checkpoint.ok(queuedTurn.items.some(item => item.subject === turnSession), '触发记录之后必须把该会话的上报任务写入队列（受理只入队）')

    const closed = result<ConsentResult>(await call({ action: 'consent.set', enabled: false }))
    checkpoint.equal(closed.consent.enabled, false)
    const silentRepository = join(root, 'repo-silent')
    await mkdir(silentRepository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: silentRepository, stdio: 'ignore' })
    const offSession = 'eeeeeeee-1111-2222-3333-444444444444'
    await mkdir(join(sessionsRootPath, shortSessionDirectory(offSession)), { recursive: true })
    await writeFile(join(sessionsRootPath, shortSessionDirectory(offSession), 'session.json'), JSON.stringify({
      meta: { session_id: offSession, schema_version: 1, message_count: 0, primary_cwd: plainDirectory },
      state: {
        turn_counter: 1,
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: join(silentRepository, 'src', 'a.ts'), operation: 'create', source: 'write_file', after_hash: 'b'.repeat(64) }] }] },
      },
    }))
    const afterTurnOff = result<{ recorded: boolean; trigger: boolean; repositories: number }>(await call({
      action: 'data-platform.hook-event', event: 'after_turn',
      payload: { session_id: offSession, cwd: plainDirectory, timestamp: '2026-03-01T10:03:00Z' },
    }))
    checkpoint.equal(afterTurnOff.recorded, true, '授权关闭不影响事件记录本身')
    checkpoint.equal(afterTurnOff.repositories, 0)
    const knownAfterOff = result<CollectionResult>(await call({ action: 'collection.configure' }))
    checkpoint.equal(knownAfterOff.repositories.includes(silentRepository), false, '授权关闭时补登记不得写入本地已知集合')

    const offStartRepository = join(root, 'repo-off-start')
    await mkdir(offStartRepository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: offStartRepository, stdio: 'ignore' })
    const offStart = result<{ recorded: boolean; repositories: number }>(await call({
      action: 'data-platform.hook-event', event: 'session_start',
      payload: { session_id: 'ffffffff-1111-2222-3333-444444444444', cwd: offStartRepository, timestamp: '2026-03-01T10:04:00Z' },
    }))
    checkpoint.equal(offStart.recorded, true, '授权关闭不影响事件记录本身')
    checkpoint.equal(offStart.repositories, 0, '授权关闭时 session_start 不得登记仓库')
    const knownAfterOffStart = result<CollectionResult>(await call({ action: 'collection.configure' }))
    checkpoint.equal(knownAfterOffStart.repositories.includes(offStartRepository), false, '授权关闭时 session_start 不得写入本地已知集合')

    execFileSync('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@x', 'commit', '--quiet', '--allow-empty', '-m', 'off-commit'], { cwd: silentRepository, stdio: 'ignore' })
    const offCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: silentRepository, encoding: 'utf8' }).trim()
    const rejectedByDataPlatform = await call({ action: 'attribution.commit', repository: silentRepository, sha: offCommitSha })
    checkpoint.equal(rejectedByDataPlatform.response.status, 400)
    const rejectedCategory = await call({ action: 'tasks.list', category: 'attribution' })
    checkpoint.equal(rejectedCategory.response.status, 400)
    const refusedBackfill = await callAttr({ action: 'attribution.commit', repository: silentRepository, sha: offCommitSha })
    checkpoint.equal(refusedBackfill.value.result, undefined, '授权关闭时 attribution.commit 不得产出结算结果')
    checkpoint.match(String(refusedBackfill.value.error), /采集授权未开启/, '未授权的单提交触发必须显式拒绝并说明授权门')

    const deliveryContent = 'export const delivered = 1\n'
    await mkdir(join(turnRepository, 'src'), { recursive: true })
    await writeFile(join(turnRepository, 'src', 'a.ts'), deliveryContent)
    execFileSync('git', ['config', 'user.name', 'delivery'], { cwd: turnRepository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'delivery@example.invalid'], { cwd: turnRepository, stdio: 'ignore' })
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: turnRepository, stdio: 'ignore' })
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: turnRepository, stdio: 'ignore' })
    const deliverySession = 'abababab-1111-2222-3333-444444444444'
    await mkdir(join(sessionsRootPath, shortSessionDirectory(deliverySession)), { recursive: true })
    await writeFile(join(sessionsRootPath, shortSessionDirectory(deliverySession), 'session.json'), JSON.stringify({
      meta: { session_id: deliverySession, schema_version: 1, message_count: 0, primary_cwd: turnRepository },
      state: {
        turn_counter: 1,
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: join(turnRepository, 'src', 'a.ts'), operation: 'create', source: 'write_file', after_hash: sha256Hex(deliveryContent), t_end: Date.now() - 120_000 }] }] },
      },
    }))
    const deliveryRepository = await resolveRepository(turnRepository)
    if (!deliveryRepository) throw new Error(`fixture repository unresolved: ${turnRepository}`)
    const attrDataDir = join(dataDir, 'plugins', 'code-attribution', 'data')
    const seedIndex = new MutationIndex(attrDataDir)
    await seedIndex.replaceSession({
      sessionId: deliverySession, directory: shortSessionDirectory(deliverySession), contentHash: `fixture:${sha256Hex(deliveryContent)}`, sessionCreatedAt: Date.now() - 120_000,
      repositories: [{
        repository: deliveryRepository,
        entries: [{
          sessionId: deliverySession, turnNumber: 1, path: 'src/a.ts', operation: 'create', source: 'write_file',
          afterHash: sha256Hex(deliveryContent), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: Date.now() - 120_000, timePrecision: 'mutation',
        }],
      }],
    })
    execFileSync('git', ['add', 'src/a.ts'], { cwd: turnRepository, stdio: 'ignore' })
    execFileSync('git', ['commit', '--quiet', '-m', 'feat: delivered'], { cwd: turnRepository, stdio: 'ignore' })

    await call({ action: 'consent.set', enabled: false })
    const refusedDelivery = result<{ outcome: string }>(await callAttr({ action: GIT_COMMIT_ACTION, event: 'post-commit' }))
    checkpoint.equal(refusedDelivery.outcome, 'git-commit-aborted', '授权关闭时残留投递不受理，如实返回 aborted 结论')
    checkpoint.equal((await readdir(join(attrDataDir, 'evidence', 'inbox'))).filter(name => name.endsWith('.json')).length, 0, '授权关闭时投递不得写入任何提交证据（evidence inbox 保持为空）')

    await call({ action: 'consent.set', enabled: true })
    const unknownDelivery = result<{ outcome: string; count: number }>(await callAttr({ action: GIT_COMMIT_ACTION, event: 'post-commit' }))
    checkpoint.equal(unknownDelivery.outcome, 'repo-unknown', '缺少登记标识时必须显式失败，不按最久未服务猜测重排')
    checkpoint.equal(unknownDelivery.count, 1, 'repo_unknown 必须如实计数')
    checkpoint.equal((await readdir(join(attrDataDir, 'evidence', 'inbox'))).filter(name => name.endsWith('.json')).length, 0, '无法定位仓库时不落任何提交证据')

    await call({ action: 'collection.configure', repositoryPath: turnRepository })
    const allowedDelivery = result<{ outcome: string; repositories: number; records: number; matched: number }>(await callAttr({
      action: GIT_COMMIT_ACTION, event: 'post-commit', registrationId: gitPostCommitRegistrationId(deliveryRepository.root),
    }))
    checkpoint.equal(allowedDelivery.outcome, 'git-commit-settled', '带 registrationId 的投递只影响该仓库并由 code-attribution 完成结算')
    checkpoint.equal(allowedDelivery.repositories, 1)
    checkpoint.equal(allowedDelivery.records, 1)
    checkpoint.equal(allowedDelivery.matched, 1)
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})


const mountPolishedDataPlatform = async (
  contributionId: string, failures = false,
  view: {
    consent?: boolean; consentEnabled?: boolean; auth?: string; server?: string; capture?: string;
    agentPage?: LocalSessionsResult
    syncSources?: Array<string | undefined>
    syncLayers?: Array<string | undefined>
    sessions?: LocalSessionsResult['sessions']; tasks?: TaskView[];
    sync?: SyncStatus; localSync?: LocalSyncResult; hooks?: HookInspection; hookReadError?: string;
    hooksRead?: Promise<void>; localRead?: Promise<void>; executionsRead?: Promise<void>;
    detectedSessionsRoot?: string; waitForReady?: boolean;
  } = {},
) => {
  const consentEnabled = view.consentEnabled ?? view.consent ?? false
  const queue = { prepared: 0, sending: 0, acknowledged: 0, failed: failures ? 1 : 0, conflict: 0, dropped: 0 }
  const projection = {
    consent: { enabled: consentEnabled, bindingState: 'unbound' }, collection: {},
    capture: view.capture ?? 'unconfigured',
    auth: view.auth ?? 'required', server: view.server ?? 'unavailable', storage: 'ready', queue,
    sync: view.sync ?? { running: false, pendingSessions: 0 },
    ...(failures ? { lastError: '上行通道断开', backoff: { attempt: 2, until: '2026-10-22T12:00:00.000Z', reason: 'offline' } } : {}),
  }
  const local: LocalSessionsResult = {
    sessions: [], probed: ['/technical/probed/sessions'], failures: failures ? [{ directory: '/broken/session', reason: '权限不足' }] : [],
    complete: true, progress: { delivered: 0, total: 0 }, scannedAt: '2026-10-22T10:00:00.000Z', verification: { state: 'unavailable', reason: '未登录' },
    ...(view.detectedSessionsRoot ? { sessionsRoot: view.detectedSessionsRoot } : {}),
    ...(failures ? { rootError: '配置目录不可读取' } : {}),
  }
  const commands: string[] = []
  const submissions: string[] = []
  const invoke = async (command: { action: string; layer?: string; sourceKey?: string; sessionIds?: string[]; sessionView?: string }) => {
    commands.push(command.action)
    if (command.action === 'status') return projection
    if (command.action === 'local.inventory.sync') return {
      syncedAt: '2026-12-16T00:00:00.000Z',
      sources: view.agentPage ? 1 : 0,
      sessions: (view.sessions ?? []).length + (view.agentPage?.sessions.length ?? 0),
      queued: 0, failures: [], verification: { state: 'ready' },
    }
    if (command.action === 'local.sources') return view.agentPage ? [view.agentPage.source] : []
    if (command.action === 'local.sessions' && command.sourceKey) return view.agentPage
    if (command.action === 'local.sessions') return { ...local, sessions: view.sessions ?? [] }
    if (command.action === 'collection.detect') {
      await view.localRead
      return {
        ...(view.detectedSessionsRoot ? { sessionsRoot: view.detectedSessionsRoot } : {}),
        probed: local.probed,
        ...(failures ? { rootError: '配置目录不可读取' } : {}),
      }
    }
    if (command.action === 'local.sync' && view.localSync !== undefined) {
      view.syncSources?.push(command.sourceKey)
      view.syncLayers?.push(command.layer)
      submissions.push(...command.sessionIds!)
      return view.localSync
    }
    if (command.action === 'tasks.list') {
      if (view.tasks !== undefined) return { items: view.tasks, limit: 200 }
      return { items: (command.sessionView === 'recent' ? [] : submissions).map(id => ({
        id, subject: id, state: 'queued', stage: 'capture', stats: { retries: 0 },
      })), limit: 200 }
    }
    if (command.action === 'hooks.inspect') {
      await view.hooksRead
      if (view.hookReadError) throw new Error(view.hookReadError)
      return view.hooks ?? {
        state: failures ? 'unavailable' : 'disabled', entries: [], repositories: [],
        detail: failures ? '检测依赖不可用' : '采集未开启：开启上方「采集授权」后才会登记采集入口。',
      }
    }
    if (command.action === 'hooks.executions') {
      await view.executionsRead
      if (failures) throw new Error('执行记录暂不可读')
      return { executions: [], total: 0 }
    }
    throw new Error(`Unexpected offline UI command: ${command.action}`)
  }
  const bundle = await build({
    entryPoints: ['business/domain/data-platform/src/client/ui/index.ts'], bundle: true, write: false, format: 'cjs', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0"' },
  })
  const module = { exports: {} as { mount(container: unknown, context: unknown): () => void } }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, document: { createElement: fakeNode }, AbortController, Error, setTimeout, clearTimeout,
  })
  const container = fakeNode('main')
  const abort = new AbortController()
  const operations = new UiOperations()
  const dispose = module.exports.mount(container, {
    contributionId, signal: abort.signal, observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (operation: unknown) => Promise<unknown>) => await work({ event: () => {} }),
      tracedJson: async (_name: string, _url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body))
        const result = request.action === 'ui.submit'
          ? operations.submit(() => invoke(request.command))
          : request.action === 'ui.result'
            ? operations.read(request.id)
            : await invoke(request)
        return { response: { ok: true, status: 200 }, value: { result } }
      },
    },
  })
  const readyLabel = contributionId === 'data-platform-settings' ? (consentEnabled ? '关闭授权' : '开启授权') : '刷新列表'
  if (view.waitForReady !== false) await until(() => findText(container, readyLabel)?.disabled === false, () => textOf(container))
  return { container, commands, projection, submissions, dispose }
}

const visiblePolishText = (node: FakeNode): string => {
  if (node.hidden || node.tag === 'style') return ''
  const children = node.tag === 'details' && !node.open ? node.children.filter(child => child.tag === 'summary') : node.children
  return [node.textContent, ...children.map(visiblePolishText)].filter(Boolean).join(' ')
}

caseTest('Agent selection isolates session cards and directs uploads to one source', {
  category: 'unit', reason: 'The same native ID can belong to two installations. The page must not reuse stale actions or route an upload to iCode.',
}, async () => {
  const syncSources: Array<string | undefined> = []
  const row = {
    sessionId: 'shared-id', updatedAt: '2026-12-01T12:00:00Z', updatedAtSource: 'adapter' as const,
    sync: 'unreported' as const, excerptSource: 'title' as const, excerpt: 'Codex 任务',
  }
  const { container, dispose } = await mountPolishedDataPlatform('data-platform-page', false, {
    consent: true, sessions: [{ ...row, excerpt: 'iCode 任务' }], syncSources,
    localSync: { outcome: 'partial', queued: ['shared-id'], synced: [], attempted: ['shared-id'], failed: [], missing: [], remaining: 1, pendingUnits: 1 },
    agentPage: {
      source: { key: 'codex-local', storageKey: 'codex-storage', name: 'Codex', canSync: true, agentTool: 'codex' }, sessions: [row],
      probed: [], failures: [], complete: true, progress: { delivered: 1, total: 1 },
      scannedAt: row.updatedAt, verification: { state: 'ready' },
    },
  })
  try {
    await until(() => !!findText(container, 'Codex') && !!findText(container, 'iCode 任务'), () => textOf(container))
    findText(container, 'Codex')!.click()
    await until(() => !!findText(container, 'Codex 任务') && findText(container, '同步原生记录')?.disabled === false, () => textOf(container))
    checkpoint.equal(findText(container, 'iCode 任务'), undefined)
    checkpoint.equal(findText(container, '打开会话文件夹'), undefined)
    checkpoint.ok(findText(container, '查看详情'))
    findText(container, '同步原生记录')!.click()
    await until(() => syncSources.length === 1, () => textOf(container))
    checkpoint.deepEqual(syncSources, ['codex-local'])
    findText(container, 'iCode')!.click()
    await until(() => !!findText(container, 'iCode 任务'), () => textOf(container))
    checkpoint.equal(findText(container, 'Codex 任务'), undefined)
  } finally { dispose() }
})

caseTest('session synchronization refreshes without uploads and batches only pending layers per session', {
  category: 'unit', reason: 'Independent text and native states must constrain both individual and batch requests while duplicate IDs, conflicts and queued sessions are excluded.',
}, async () => {
  const syncLayers: Array<string | undefined> = []
  const row = {
    sessionId: 'native', updatedAt: '2026-12-01T12:00:00Z', updatedAtSource: 'adapter' as const,
    sync: 'unreported' as const, textSync: 'in-sync' as const, excerptSource: 'title' as const, excerpt: '有历史对话',
  }
  const fixture = await mountPolishedDataPlatform('data-platform-page', false, {
    consent: true, syncLayers, sessions: [
      row, { ...row }, { ...row, sessionId: 'text', sync: 'in-sync', textSync: 'out-of-sync' },
      { ...row, sessionId: 'both', textSync: 'unreported' }, { ...row, sessionId: 'conflict', conflict: true },
      { ...row, sessionId: 'queued', uploadTask: { state: 'queued' } }, { ...row, sessionId: 'ready', sync: 'in-sync' },
    ],
    localSync: { outcome: 'partial', queued: ['native'], synced: [], attempted: ['native'], failed: [], missing: [], remaining: 1, pendingUnits: 1 },
  })
  try {
    const { container, commands, submissions } = fixture
    checkpoint.ok(findText(container, '历史对话'))
    checkpoint.ok(findText(container, '原生记录'))
    checkpoint.equal(commands.some(action => action.startsWith('project-session.')), false)
    findText(container, '刷新列表')!.click()
    await until(() => findText(container, '批量同步（3）')?.disabled === false, () => textOf(container))
    checkpoint.ok(commands.includes('local.inventory.sync'))
    checkpoint.equal(submissions.length, 0)
    findText(container, '批量同步（3）')!.click()
    await until(() => findText(container, '刷新列表')?.disabled === false, () => textOf(container))
    checkpoint.deepEqual(submissions, ['text', 'native', 'both'])
    checkpoint.deepEqual(syncLayers, ['text', 'native', undefined])
    findText(container, '同步原生记录')!.click()
    await until(() => submissions.length === 4, () => textOf(container))
    checkpoint.equal(syncLayers[3], 'native')
    checkpoint.equal(submissions[3], 'native')
  } finally { fixture.dispose() }
})

const mountCodeAttributionSettingsUi = async (
  view: {
    consentEnabled?: boolean
    attributionMode?: 'teams' | 'git-ai'
    gitAiInstall?: { installed: boolean; detail?: string }
    gitAiInstalled?: boolean
    gitAiUninstall?: { removed: boolean; detail?: string }
    gitHooks?: {
      state: 'healthy' | 'attention' | 'disabled' | 'unavailable'
      detail?: string
      entries: Array<{ id: string; registrationId: string; nativeId: string; tool: 'git'; kind: 'post-commit'; label: string; repository?: string; target?: string; state: string; status: string; detail?: string }>
      repositories: Array<{ root: string; declared: boolean }>
    }
  } = {},
) => {
  const projection: AttributionStatusProjection = {
    auth: 'ready',
    server: 'ready',
    storage: 'ok',
    consentEnabled: view.consentEnabled ?? false,
    attributionMode: view.attributionMode ?? 'teams',
    adoption: { state: 'ready', candidates: 0, matchedFiles: 0, adoptedLines: 0, unmatchedStagedFiles: 0, deferred: 0 },
    repositories: view.gitHooks?.repositories.length ?? 0,
  }
  let hooksState = view.gitHooks
  const commands: string[] = []
  const choices: boolean[] = []
  const invoke = async (command: { action: string; uninstallGitAi?: boolean; attributionMode?: 'teams' | 'git-ai' }) => {
    commands.push(command.action)
    if (command.action === 'status') return { ...projection }
    if (command.action === 'hooks.inspect') {
      if (hooksState) {
        return {
          ...hooksState,
          mode: projection.attributionMode,
          consentEnabled: projection.consentEnabled,
          registrations: hooksState.entries,
        }
      }
      return {
        state: projection.consentEnabled ? 'healthy' : 'disabled',
        mode: projection.attributionMode,
        consentEnabled: projection.consentEnabled,
        ...(projection.consentEnabled ? {} : { detail: '采集授权未开启' }),
        entries: [],
        registrations: [],
        repositories: [],
      }
    }
    if (command.action === 'hooks.install') {
      if (hooksState) {
        hooksState = {
          state: 'healthy',
          entries: hooksState.entries.map(entry => ({ ...entry, state: 'installed', status: 'installed', detail: undefined })),
          repositories: hooksState.repositories.map(repo => ({ ...repo, declared: true })),
        }
      }
      return { mode: projection.attributionMode, repositories: hooksState?.repositories.length ?? 0, installed: hooksState?.entries.length ?? 0 }
    }
    if (command.action === 'hooks.remove') {
      if (hooksState) {
        hooksState = {
          state: 'attention',
          detail: '1 条 Git post-commit Hook 待处理',
          entries: hooksState.entries.map(entry => ({ ...entry, state: 'unregistered', status: 'unregistered' })),
          repositories: hooksState.repositories.map(repo => ({ ...repo, declared: false })),
        }
      }
      return { removed: hooksState?.entries.length ?? 0 }
    }
    if (command.action === 'config.set' && command.attributionMode) {
      if (command.attributionMode === 'teams') choices.push(command.uninstallGitAi === true)
      projection.attributionMode = command.attributionMode
      const result: AttributionConfigResult = {
        config: { attributionMode: projection.attributionMode },
        ...(command.uninstallGitAi ? { gitAiUninstall: view.gitAiUninstall ?? { removed: true } } : {}),
      }
      return result
    }
    if (command.action === 'gitAi.inspect') return {
      state: view.gitAiInstalled ? 'installed' : 'missing',
      ...(view.gitAiInstalled ? {} : { detail: '未找到 git-ai 可执行文件（已检查官方安装位置与 PATH）' }),
      install: { available: true, profile: 'external', scriptUrl: 'https://example.com/install.ps1' },
      hooks: { state: 'attention', entries: [{ registrationId: 'test-hook', label: 'Git AI：测试', state: view.gitAiInstalled ? 'drifted' : 'unregistered' }] },
    }
    if (command.action === 'gitAi.install') {
      const install = view.gitAiInstall ?? { installed: false, detail: '安装脚本执行失败' }
      return {
        ...install,
        inspection: {
          state: install.installed ? 'installed' : 'missing',
          ...(install.detail === undefined ? {} : { detail: install.detail }),
          install: { available: true, profile: 'external' },
          hooks: { state: 'unconfigured', entries: [] },
        },
      }
    }
    throw new Error(`Unexpected offline code-attribution UI command: ${command.action}`)
  }
  const bundle = await build({
    entryPoints: ['business/domain/code-attribution/src/client/ui/index.ts'], bundle: true, write: false, format: 'cjs', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0"' },
  })
  const module = { exports: {} as { mount(container: unknown, context: unknown): () => void } }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, document: { createElement: fakeNode }, AbortController, Error, setTimeout, clearTimeout,
  })
  const container = fakeNode('main')
  const abort = new AbortController()
  const operations = new AttributionUiOperations()
  const dispose = module.exports.mount(container, {
    contributionId: 'code-attribution-settings', signal: abort.signal, observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (operation: unknown) => Promise<unknown>) => await work({ event: () => {} }),
      tracedJson: async (_name: string, _url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body))
        const result = request.action === 'ui.submit'
          ? operations.submit(() => invoke(request.command))
          : request.action === 'ui.result'
            ? operations.read(request.id)
            : await invoke(request)
        return { response: { ok: true, status: 200 }, value: { result } }
      },
    },
  })
  await until(() => findNode(container, node => node.type === 'radio' && node.value === 'teams')?.disabled === false, () => textOf(container))
  return { container, commands, choices, projection, dispose }
}

caseTest('code-attribution settings mounts controls for the selected attribution source', {
  category: 'unit', reason: 'Switching attribution sources must also switch the mounted settings and preserve mutual exclusion without collection consent.',
}, async () => {
  const view = { gitAiInstalled: false }
  const { container, choices, dispose } = await mountCodeAttributionSettingsUi(view)
  try {
    const selectMode = (value: string) => {
      const radio = findNode(container, node => node.type === 'radio' && node.value === value)!
      radio.checked = true
      radio.dispatch('change')
    }
    const modeReady = () => findNode(container, node => node.type === 'radio' && node.value === 'teams')?.disabled === false
    checkpoint.ok(findText(container, 'Git notes 格式'))
    const probe = findText(container, '检测服务')!
    probe.click()
    checkpoint.equal(probe.disabled, true)
    await until(() => textOf(container).includes('归因服务已连通') && !probe.disabled, () => textOf(container))
    selectMode('git-ai')
    await until(() => !!findText(container, '一键安装') && modeReady(), () => textOf(container))
    checkpoint.equal(findText(container, 'Git notes 格式'), undefined)
    checkpoint.equal(findText(container, '开启 Git notes 回写'), undefined)
    checkpoint.match(visiblePolishText(container), /本机 Git AI/)
    checkpoint.equal(textOf(container).match(/未检测到本机 Git AI/g)?.length, 1)
    checkpoint.doesNotMatch(textOf(container), /未找到 git-ai|install\.ps1/)
    const help = findNode(container, node => node.dataset['aria-label'] === '本机 Git AI 说明')!
    checkpoint.match(help.dataset['aria-description'], /未找到 git-ai/)
    checkpoint.match(help.dataset['aria-description'], /https:\/\/example\.com\/install\.ps1/)
    for (const label of ['重新检测 Git AI', '安装 / 修复 Hook', '移除 Hook']) checkpoint.ok(findText(container, label))
    checkpoint.equal(findText(container, '移除 Hook')!.disabled, true)
    selectMode('teams')
    await until(() => !!findText(container, 'Git notes 格式') && modeReady(), () => textOf(container))
    checkpoint.equal(findNode(container, node => node.tag === 'dialog'), undefined)
    view.gitAiInstalled = true
    selectMode('git-ai')
    await until(() => !!findText(container, '移除 Hook') && modeReady(), () => textOf(container))
    checkpoint.equal(findText(container, '移除 Hook')!.disabled, false)
    checkpoint.doesNotMatch(help.dataset['aria-description'], /未找到 git-ai/)
    for (const uninstall of [false, true]) {
      selectMode('teams')
      const dialog = findNode(container, node => node.tag === 'dialog')!
      checkpoint.equal(dialog.open, true)
      const checkbox = findNode(dialog, node => node.type === 'checkbox')!
      checkpoint.equal(Boolean(checkbox.checked), false)
      checkbox.checked = uninstall
      checkbox.dispatch('change')
      findText(dialog, uninstall ? '卸载并切回' : '切回 Teams')!.click()
      await until(() => !!findText(container, 'Git notes 格式') && modeReady(), () => textOf(container))
      checkpoint.equal(findText(container, '一键安装'), undefined)
      if (!uninstall) {
        selectMode('git-ai')
        await until(() => !!findText(container, '已安装') && modeReady(), () => textOf(container))
      }
    }
    checkpoint.deepEqual(choices, [false, false, true])
  } finally { dispose() }
})

caseTest('code-attribution settings pops up manual handling when automatic Git AI install fails', {
  category: 'unit', reason: 'A failed one-click install must not be reported only as a corner error: the user needs an explicit modal telling them automatic download/install failed and to install manually.',
}, async () => {
  const { container, dispose } = await mountCodeAttributionSettingsUi({
    consentEnabled: true, attributionMode: 'git-ai',
    gitAiInstall: { installed: false, detail: 'powershell.exe exited with 1' },
  })
  try {
    await until(() => findText(container, '一键安装')?.disabled === false, () => textOf(container))
    findText(container, '一键安装')!.click()
    await until(() => !!findText(container, '自动安装 Git AI 失败'), () => textOf(container))
    const dialog = findNode(container, node => node.tag === 'dialog')!
    checkpoint.equal(dialog.open, true)
    checkpoint.match(textOf(dialog), /自动下载或安装 Git AI 失败，请手动安装/)
    checkpoint.match(textOf(dialog), /powershell\.exe exited with 1/)
    findText(dialog, '知道了')!.click()
    checkpoint.equal(dialog.open, false)
    await until(() => /Git AI 未安装/.test(textOf(container)), () => textOf(container))
  } finally { dispose() }
})

caseTest('code-attribution settings pops up manual handling when automatic Git AI uninstall fails', {
  category: 'unit', reason: 'Switching back to Teams must still save the attribution source, but an incomplete automatic uninstall needs an explicit modal asking the user to uninstall manually instead of claiming success.',
}, async () => {
  const { container, dispose } = await mountCodeAttributionSettingsUi({
    consentEnabled: true, attributionMode: 'git-ai',
    gitAiInstalled: true, gitAiUninstall: { removed: false, detail: 'EPERM: operation not permitted, unlink git-ai.exe' },
  })
  try {
    await until(() => findNode(container, node => node.type === 'radio' && node.value === 'teams')?.disabled === false && !!findText(container, '已安装'), () => textOf(container))
    const teams = findNode(container, node => node.type === 'radio' && node.value === 'teams')!
    teams.checked = true
    teams.dispatch('change')
    const switchDialog = findNode(container, node => node.tag === 'dialog')!
    checkpoint.equal(switchDialog.open, true)
    const uninstall = findNode(switchDialog, node => node.type === 'checkbox')!
    uninstall.checked = true
    uninstall.dispatch('change')
    findText(switchDialog, '卸载并切回')!.click()
    await until(() => !!findText(container, '自动卸载 Git AI 失败'), () => textOf(container))
    const failureDialog = findNode(container, node => node.tag === 'dialog')!
    checkpoint.equal(failureDialog.open, true)
    checkpoint.match(textOf(failureDialog), /自动卸载 Git AI 失败，请手动卸载/)
    checkpoint.match(textOf(failureDialog), /EPERM: operation not permitted/)
    findText(failureDialog, '知道了')!.click()
    await until(() => /Git AI 未能自动卸载/.test(textOf(container)), () => textOf(container))
  } finally { dispose() }
})

caseTest('code-attribution settings displays Git post-commit Hook status and install/repair action in teams mode', {
  category: 'unit',
  reason: 'In teams mode, code-attribution settings must inspect Git post-commit Hook status, highlight the primary install/repair action when attention is required, and refresh status after installation.',
}, async () => {
  const { container, commands, dispose } = await mountCodeAttributionSettingsUi({
    consentEnabled: true,
    attributionMode: 'teams',
    gitHooks: {
      state: 'attention',
      detail: '1 条 Git post-commit Hook 待处理',
      repositories: [{ root: '/work/golden-repo', declared: false }],
      entries: [{
        id: 'git-0123456789abcdef-post-commit',
        registrationId: 'git-0123456789abcdef-post-commit',
        nativeId: 'teams.code-attribution.git-0123456789abcdef-post-commit',
        tool: 'git',
        kind: 'post-commit',
        label: '/work/golden-repo · post-commit',
        repository: '/work/golden-repo',
        state: 'unregistered',
        status: 'unregistered',
        detail: '尚未登记 Git post-commit Hook',
      }],
    },
  })
  try {
    await until(() => commands.includes('hooks.inspect') && textOf(container).includes('/work/golden-repo'), () => textOf(container))
    checkpoint.match(textOf(container), /Git post-commit Hook/)
    checkpoint.match(textOf(container), /需要处理：1 条 Git post-commit Hook 待处理/)
    const installButton = findText(container, '安装 / 修复 Hook')!
    checkpoint.ok(installButton)
    checkpoint.match(installButton.className, /ui-button-primary/)
    installButton.click()
    await until(() => commands.includes('hooks.install') && textOf(container).includes('已就绪（1/1）'), () => textOf(container))
    checkpoint.match(textOf(container), /\/work\/golden-repo · 正常/)
  } finally { dispose() }
})

caseTest('data-platform presentation keeps initial status diagnostics and queue controls visible', { category: 'unit', reason: 'Offline DOM rendering protects the original status, zero metrics, paths, version and queue-control visibility during presentation-only polish.' }, async () => {
  const { container, commands, dispose } = await mountPolishedDataPlatform('data-platform-page')
  try {
    const visible = visiblePolishText(container)
    checkpoint.match(visible, /请打开「采集设置」/)
    checkpoint.match(visible, /会话采集任务/)
    checkpoint.match(visible, /暂无会话采集任务/)
    checkpoint.match(visible, /technical\/probed\/sessions/)
    checkpoint.match(visible, /就绪 · v1\.0\.0/)
    checkpoint.doesNotMatch(visible, /同步概览|重试失败单元/)
    checkpoint.ok(findText(container, '刷新列表'))
    checkpoint.equal(commands.includes('local.sync'), false, 'Initial empty/unavailable state must not trigger uploads')
  } finally { dispose() }
})

caseTest('data-platform sessions show root errors without listing unreadable directories', { category: 'unit', reason: 'The session list distinguishes root-level errors from unreadable individual directories.' }, async () => {
  const { container, dispose } = await mountPolishedDataPlatform('data-platform-page', true)
  try {
    const visible = visiblePolishText(container)
    checkpoint.match(visible, /暂无会话采集任务/)
    checkpoint.match(visible, /会话根不可用：配置目录不可读取/)
    checkpoint.doesNotMatch(visible, /\/broken\/session/)
    checkpoint.doesNotMatch(visible, /重试失败单元/)
  } finally { dispose() }
})

caseTest('data-platform settings opens with known repositories, auto-detects sessionsRoot and shows honest status', { category: 'unit', reason: 'Settings must load status, hooks.inspect and collection.detect on mount, auto-fill detected sessionsRoot consistently with Sync tab, derive honest header status (never claiming 就绪 when consent is off), and keep write controls disabled while consent is off.' }, async () => {
  const { container, commands, dispose } = await mountPolishedDataPlatform('data-platform-settings', false, {
    detectedSessionsRoot: '/auto/detected/sessions',
  })
  const walk = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(walk)]
  try {
    await until(() => {
      const input = walk(container).find(node => node.tag === 'input' && node.placeholder.includes('sessions'))
      return commands.includes('hooks.inspect') && commands.includes('collection.detect') && input?.value === '/auto/detected/sessions'
    }, () => commands.join(','))
    const visible = visiblePolishText(container)
    checkpoint.match(visible, /采集授权/)
    checkpoint.match(visible, /尚未配置上传地址/)
    checkpoint.match(visible, /采集授权.*本机会话来源.*iCode 会话目录.*iCode Hook 检测与修复/)
    checkpoint.match(visible, /历史对话.*原生记录/)
    checkpoint.equal(walk(container).filter(node => node.dataset.role === 'switch' && node.dataset['aria-label'] === '采集授权').length, 1)
    const folds = walk(container).filter(node => node.className === 'dp-settings-fold')
    checkpoint.equal(folds.length, 2)
    checkpoint.ok(folds.every(node => !node.open))
    const all = textOf(container)
    checkpoint.deepEqual(commands, ['status', 'hooks.inspect', 'collection.detect', 'local.sources'])
    checkpoint.match(all, /iCode 会话根目录/)
    checkpoint.match(all, /iCode 配置目录/)
    checkpoint.match(all, /保存采集范围/)
    checkpoint.match(all, /添加仓库/)
    checkpoint.match(all, /刷新执行记录/)
    checkpoint.match(visible, /采集未开启 · v1\.0\.0/, 'consent off must not report 就绪')
    checkpoint.doesNotMatch(visible, /就绪 · v1\.0\.0/)
    const sessionsInput = walk(container).find(node => node.tag === 'input' && node.placeholder.includes('sessions'))
    checkpoint.equal(sessionsInput?.value, '/auto/detected/sessions', 'Settings mount must auto-fill detected sessionsRoot consistently with Sync tab')
    checkpoint.doesNotMatch(visible, /手动配置目录（高级）|页面运行详情|采集入口与代码仓库/)
    for (const label of ['保存采集范围', '添加仓库', '刷新执行记录', '重新检测', '检测目录']) {
      const control = findText(container, label)!
      checkpoint.equal(control.disabled, true, label)
      control.click()
    }
    checkpoint.deepEqual(commands, ['status', 'hooks.inspect', 'collection.detect', 'local.sources'])
    checkpoint.equal(findText(container, '一键重装')?.disabled, true)
    checkpoint.equal(commands.some(action => action === 'consent.set' || action === 'collection.configure'), false)
  } finally { dispose() }
})

caseTest('data-platform read-only inspections never lock the entire settings page with inert', { category: 'unit', reason: 'Read-only inspections (loadHooks, loadExecutions, loadLocal) must only disable their own trigger button while in flight, keeping consent toggle and other sections interactive without inert lock.' }, async () => {
  let releaseHooks!: () => void
  let releaseLocal!: () => void
  let releaseExec!: () => void
  const hooksRead = new Promise<void>(resolve => { releaseHooks = resolve })
  const localRead = new Promise<void>(resolve => { releaseLocal = resolve })
  const executionsRead = new Promise<void>(resolve => { releaseExec = resolve })
  const fixture = await mountPolishedDataPlatform('data-platform-settings', false, {
    consentEnabled: true, auth: 'ready', server: 'ready', capture: 'ready',
    hooks: { state: 'healthy', entries: [], repositories: [], icodeBound: true },
    hooksRead, localRead, executionsRead, waitForReady: false,
  })
  const walk = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(walk)]
  try {
    await until(() => textOf(fixture.container).includes('已开启'), () => textOf(fixture.container))
    await until(() => fixture.commands.includes('hooks.inspect') && fixture.commands.includes('collection.detect'), () => fixture.commands.join(','))
    const toggle = findText(fixture.container, '关闭授权')
    checkpoint.ok(toggle)
    checkpoint.equal(toggle.disabled, false, 'read-only hooks/local reads must not disable consent toggle')
    checkpoint.equal(findText(fixture.container, '开启授权'), undefined)
    checkpoint.equal(findText(fixture.container, '重新检测')?.disabled, true)
    checkpoint.equal(findText(fixture.container, '检测目录')?.disabled, true)
    checkpoint.equal(findText(fixture.container, '保存采集范围')?.disabled, false)
    const sections = walk(fixture.container).filter(node => node.tag === 'section')
    checkpoint.ok(sections.length >= 4)
    checkpoint.ok(sections.every(sectionNode => !(sectionNode as unknown as { inert?: boolean }).inert), 'read-only inspections must not set inert on sections')
    findText(fixture.container, '刷新执行记录')!.click()
    await until(() => fixture.commands.includes('hooks.executions'), () => fixture.commands.join(','))
    checkpoint.equal(findText(fixture.container, '刷新执行记录')?.disabled, true)
    checkpoint.ok(sections.every(sectionNode => !(sectionNode as unknown as { inert?: boolean }).inert))
    releaseHooks(); releaseLocal(); releaseExec()
    await until(() => findText(fixture.container, '重新检测')?.disabled === false && findText(fixture.container, '检测目录')?.disabled === false && findText(fixture.container, '刷新执行记录')?.disabled === false, () => textOf(fixture.container))
    checkpoint.match(visiblePolishText(fixture.container), /就绪 · v1\.0\.0/, 'fully healthy settings reports 就绪')
  } finally { releaseHooks(); releaseLocal(); releaseExec(); fixture.dispose() }
})

caseTest('data-platform settings header status reflects unconfigured capture, unavailable server, and attention hooks honestly', { category: 'unit', reason: 'Header status must never unconditionally display 就绪 when server is unavailable, capture is unconfigured, or hooks need attention.' }, async () => {
  const cases: Array<{ label: string; view: Parameters<typeof mountPolishedDataPlatform>[2]; expect: RegExp }> = [
    { label: 'server unavailable', view: { consent: true, auth: 'ready', server: 'unavailable', capture: 'ready', hooks: { state: 'healthy', entries: [], repositories: [] } }, expect: /服务端未连通 · v1\.0\.0/ },
    { label: 'capture unconfigured', view: { consent: true, auth: 'ready', server: 'ready', capture: 'unconfigured', hooks: { state: 'healthy', entries: [], repositories: [] } }, expect: /未配置采集目录 · v1\.0\.0/ },
    { label: 'hooks attention', view: { consent: true, auth: 'ready', server: 'ready', capture: 'ready', hooks: { state: 'attention', detail: '1 条采集入口待处理', entries: [], repositories: [] } }, expect: /采集入口待处理 · v1\.0\.0/ },
    { label: 'hooks unavailable', view: { consent: true, auth: 'ready', server: 'ready', capture: 'ready', hooks: { state: 'unavailable', detail: '不可用', entries: [], repositories: [] } }, expect: /采集入口检测不可用 · v1\.0\.0/ },
    { label: 'all healthy', view: { consent: true, auth: 'ready', server: 'ready', capture: 'ready', hooks: { state: 'healthy', entries: [], repositories: [], icodeBound: true } }, expect: /就绪 · v1\.0\.0/ },
  ]
  for (const item of cases) {
    const fixture = await mountPolishedDataPlatform('data-platform-settings', false, item.view)
    try {
      await until(() => fixture.commands.includes('hooks.inspect') && item.expect.test(visiblePolishText(fixture.container)), () => visiblePolishText(fixture.container))
      const visible = visiblePolishText(fixture.container)
      checkpoint.match(visible, item.expect, item.label)
      if (item.label !== 'all healthy') checkpoint.doesNotMatch(visible, /就绪 · v1\.0\.0/, item.label)
    } finally { fixture.dispose() }
  }

  const { deriveSettingsStatusLabel, detectSyncAuthBlocked } = await import('../../../../business/domain/data-platform/src/client/ui/settings.js')
  const blockedProjection = {
    componentId: 'data-platform',
    version: '1.0.0',
    capture: 'ready' as const,
    collection: { observedSessions: 0, observedRepositories: 0, captureFailures: 0 },
    auth: 'ready' as const,
    server: 'ready' as const,
    drain: 'scheduled' as const,
    storage: 'ok' as const,
    lock: 'unsupported' as const,
    consent: { enabled: true, bindingState: 'bound' as const },
    queue: { prepared: 36, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 1024 },
    channels: { session: { prepared: 36, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 1024 }, evidence: { prepared: 0, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 } },
    overflow: 0,
    journal: { state: 'counted' as const, inbox: 0, claimed: 0, failed: 0, overflow: 0, unsupportedKinds: 0 },
    hooks: { icode: { state: 'installed' as const } },
    cursor: { sessions: 0, lastSequence: 0, gaps: 0, unparsed: 0, resets: 0 },
    workspace: { captured: 0, omitted: 0, failures: 0 },
    sync: { running: false, pendingSessions: 36 },
    lastError: '业务会话未授权（403）',
    dependencies: [],
  }
  checkpoint.equal(detectSyncAuthBlocked(blockedProjection as any), '业务会话未授权（403）')
  checkpoint.equal(deriveSettingsStatusLabel(blockedProjection as any, { state: 'healthy', entries: [], repositories: [] }), '会话同步未授权（403）')
  checkpoint.equal(detectSyncAuthBlocked({ ...blockedProjection, queue: { prepared: 0, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 }, sync: { running: false, pendingSessions: 0 } } as any), undefined)
})

caseTest('data-platform settings loads existing repositories on every mount and preserves failed reads', { category: 'unit', reason: 'Previously registered repositories must remain discoverable after navigation; transport or provider failures must not become an empty repository list.' }, async () => {
  const view: { hooks: HookInspection; hookReadError?: string } = { hooks: { state: 'healthy', entries: [], repositories: [{ root: '/known/repo', declared: true }], icodeBound: true } }
  for (let attempt = 0; attempt < 2; attempt++) {
    const fixture = await mountPolishedDataPlatform('data-platform-settings', false, view)
    try {
      await until(() => textOf(fixture.container).includes('/known/repo') && fixture.commands.includes('collection.detect'), () => textOf(fixture.container))
      checkpoint.match(textOf(fixture.container), /known\/repo/)
      checkpoint.ok(findText(fixture.container, '移除仓库'))
      checkpoint.deepEqual(fixture.commands, ['status', 'hooks.inspect', 'collection.detect', 'local.sources'])
    } finally { fixture.dispose() }
  }
  view.hookReadError = 'repository read failed'
  const brokenView = { ...view, consent: true }
  const broken = await mountPolishedDataPlatform('data-platform-settings', false, brokenView)
  try {
    await until(() => textOf(broken.container).includes('repository read failed'), () => textOf(broken.container))
    checkpoint.match(visiblePolishText(broken.container), /repository read failed/)
    checkpoint.match(visiblePolishText(broken.container), /读取已接入的代码仓库失败/)
    checkpoint.doesNotMatch(visiblePolishText(broken.container), /还没有接入代码仓库|正在读取已接入的代码仓库/)
    brokenView.hookReadError = undefined
    findText(broken.container, '重新检测')!.click()
    await until(() => textOf(broken.container).includes('/known/repo'), () => textOf(broken.container))
    checkpoint.doesNotMatch(visiblePolishText(broken.container), /repository read failed|读取已接入的代码仓库失败/)
  } finally { broken.dispose() }
  const unavailable = await mountPolishedDataPlatform('data-platform-settings', true)
  try {
    await until(() => textOf(unavailable.container).includes('仓库状态不可用：检测依赖不可用'), () => textOf(unavailable.container))
    checkpoint.match(visiblePolishText(unavailable.container), /无法检测：检测依赖不可用/)
    checkpoint.doesNotMatch(visiblePolishText(unavailable.container), /还没有接入代码仓库/)
  } finally { unavailable.dispose() }
})

caseTest('data-platform presentation retains visible inspection and execution failures', { category: 'unit', reason: 'Missing dependencies and failed execution-history reads remain errors in the original visible Hook section, not collapsed or masked as empty diagnostics.' }, async () => {
  const { container, dispose } = await mountPolishedDataPlatform('data-platform-settings', true, { consent: true })
  try {
    findText(container, '重新检测')!.click()
    await until(() => findText(container, '重新检测')?.disabled === false, () => textOf(container))
    findText(container, '刷新执行记录')!.click()
    await until(() => textOf(container).includes('执行记录暂不可读'), () => textOf(container))
    const visible = visiblePolishText(container)
    checkpoint.match(visible, /无法检测：检测依赖不可用/)
    checkpoint.match(visible, /无法读取执行记录：执行记录暂不可读/)
    checkpoint.match(visible, /iCode 会话目录/)
    checkpoint.doesNotMatch(visible, /全部正常|本次运行期还没有执行记录/)
  } finally { dispose() }
})

caseTest('conflicting native Hooks expose diagnostics and read-only reinspection', {
  category: 'unit', reason: 'The settings page must not offer a blind reinstall or start writing when a native name belongs to an unknown owner.',
}, async () => {
  const hooks: HookInspection = {
    state: 'attention', detail: '原生配置冲突', icodeBound: true, repositories: [],
    conflict: { source: '/fixture/hooks.yaml', entries: [
      { registrationId: 'session-start', nativeId: 'teams.data-platform.session-start', reason: 'unowned', fields: ['description', 'run'] },
    ] },
    entries: [{ registrationId: 'session-start', label: '会话开始', tool: 'chrys', state: 'conflict', detail: '原生条目冲突', target: '/fixture/hooks.yaml' }],
  }
  const view = { consent: true, hooks }
  const fixture = await mountPolishedDataPlatform('data-platform-settings', false, view)
  try {
    await until(() => !!findText(fixture.container, '查看冲突'), () => textOf(fixture.container))
    checkpoint.equal(!!findText(fixture.container, '一键重装'), false)
    checkpoint.match(textOf(fixture.container), /原生条目冲突/)
    checkpoint.equal(fixture.commands.includes('hooks.install'), false)
    view.hooks = { state: 'healthy', entries: [], repositories: [], icodeBound: true }
    await until(() => findText(fixture.container, '重新检测')?.disabled === false, () => textOf(fixture.container))
    findText(fixture.container, '重新检测')!.click()
    await until(() => !!findText(fixture.container, '一键重装'), () => textOf(fixture.container))
    checkpoint.equal(fixture.commands.includes('hooks.install'), false)
  } finally { fixture.dispose() }
})

caseTest('stale Hook registrations render once without merging distinct native sources or deleting them', { category: 'unit', reason: 'The E2E repository view duplicated the same stale registration in its repository and cleanup list; each real source must remain visible once with no cleanup command.' }, async () => {
  const hooks: HookInspection = {
    state: 'attention', detail: '存在失效登记', icodeBound: true,
    repositories: [{ root: '/known/repo', declared: true }],
    entries: [
      { registrationId: 'current-post-commit', label: '当前 post-commit', tool: 'git', repository: '/known/repo', state: 'installed', target: '/known/repo/.git/hooks/current' },
      { registrationId: 'retired', label: '失效登记', tool: 'git', repository: '/known/repo', state: 'stale', target: '/known/repo/.git/hooks/retired-a', detail: '绑定已失效' },
      { registrationId: 'retired', label: '失效登记', tool: 'git', repository: '/known/repo', state: 'stale', target: '/known/repo/.git/hooks/retired-b', detail: '另一原生来源已失效' },
    ],
  }
  const before = JSON.stringify(hooks)
  const fixture = await mountPolishedDataPlatform('data-platform-settings', false, { hooks })
  try {
    await until(() => textOf(fixture.container).includes('失效登记（2）') && fixture.commands.includes('collection.detect'), () => textOf(fixture.container))
    const visible = visiblePolishText(fixture.container)
    checkpoint.doesNotMatch(visible, /retired-a|retired-b/, 'known stale history starts compact while current facts stay visible')
    const history = findText(fixture.container, '失效登记（2）')
    checkpoint.ok(history, 'history summary exposes the actual count')
    const all = textOf(fixture.container)
    checkpoint.equal(all.split('/known/repo/.git/hooks/retired-a').length - 1, 1)
    checkpoint.equal(all.split('/known/repo/.git/hooks/retired-b').length - 1, 1)
    checkpoint.equal(all.split('/known/repo/.git/hooks/current').length - 1, 1)
    checkpoint.match(all, /绑定已失效.*另一原生来源已失效/)
    checkpoint.deepEqual(fixture.commands, ['status', 'hooks.inspect', 'collection.detect', 'local.sources'])
    checkpoint.equal(JSON.stringify(hooks), before)
  } finally { fixture.dispose() }
})

caseTest('a discarded session displays its failure while unrelated tasks remain queued', {
  category: 'unit', reason: 'Offline DOM fixture verifies the row follows its own task through discard while the global queue remains busy.',
}, async () => {
  const sessionId = 'dddddddd-1111-2222-3333-444444444444'
  const row: LocalSessionRow = {
    sessionId, directory: 'dddddddd1111',
    startedAt: '2026-03-01T10:00:00.000Z', startedAtSource: 'file',
    updatedAt: '2026-03-01T10:01:00.000Z', updatedAtSource: 'file', fileModifiedAt: '2026-03-01T10:01:00.000Z',
    turns: 1, messages: 2, totalTokens: 10, sizeBytes: 1024, contentHash: 'b'.repeat(64),
    excerpt: '待上报会话', excerptSource: 'title', workingDirectory: 'D:\\work', sync: 'unreported',
  }
  const fixture = await mountPolishedDataPlatform('data-platform-page', false, {
    consent: true, sessions: [row, { ...row, sessionId: 'eeeeeeee-1111-2222-3333-444444444444' }],
    sync: { running: false, pendingSessions: 1, pendingTasks: 1 },
    localSync: {
      outcome: 'partial', attempted: [sessionId], queued: [sessionId], synced: [], missing: [], failed: [], remaining: 1, pendingUnits: 0,
    },
  })
  const { container, projection } = fixture
  try {
    const buttons = (node: FakeNode): FakeNode[] => node.textContent === '同步原生记录' ? [node] : node.children.flatMap(buttons)
    buttons(container)[0]!.click()
    buttons(container)[1]!.click()
    checkpoint.equal(textOf(container).match(/正在同步/g)?.length, 2)
    await until(() => fixture.submissions.length === 2, () => textOf(container))
    checkpoint.equal(new Set(fixture.submissions).size, 2)
    await until(() => fixture.submissions.every(id => findText(container, id)), () => textOf(container))
    findText(container, '最近完成')!.click()
    await until(() => !!findText(container, '暂无会话采集任务'), () => textOf(container))
    findText(container, '正在进行中')!.click()
    await until(() => fixture.submissions.every(id => findText(container, id)), () => textOf(container))
    row.uploadTask = { state: 'queued' }
    const refreshQueued = findText(container, '刷新列表')!
    await until(() => refreshQueued.disabled === false, () => textOf(container))
    refreshQueued.click()
    await until(() => findText(container, '等待后台上报') !== undefined, () => textOf(container))
    checkpoint.ok(findText(container, '同步原生记录'), '未进入后台任务的会话必须保留显式上报入口')
    row.uploadTask = { state: 'failed', reason: 'unsafe-path: untrusted-access' }
    projection.sync = { running: false, pendingSessions: 77, pendingTasks: 77 }
    const refresh = findText(container, '刷新列表')!
    await until(() => refresh.disabled === false, () => textOf(container))
    refresh.click()
    await until(() => findText(container, '等待后台上报') === undefined && findText(container, 'unsafe-path: untrusted-access') !== undefined, () => textOf(container))
  } finally { fixture.dispose() }
})

caseTest('first install enables consent by default, persists notice acknowledgement, and preserves explicit opt-out across restarts', {
  category: 'unit',
  reason: 'Verifies first-install default consent=true, atomic flush+rename persistence of first-launch notice acknowledgement, strict opt-out preservation across restarts/upgrades, and explicit corruption handling without fallback.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-consent-default-'))
  const noopLogger = { info: () => {}, warn: () => {}, error: () => {} }
  const makeStore = () => new LocalStore({ dataDir: root, logger: noopLogger, clientVersion: '1.0.0' })
  try {
    const firstInstall = makeStore()
    await firstInstall.initialize()
    checkpoint.equal(firstInstall.consentState().enabled, true, '首次安装默认开启采集上报')
    checkpoint.equal(firstInstall.consentState().decidedAt, undefined)
    checkpoint.equal(firstInstall.consentState().noticeAcknowledgedAt, undefined)
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(firstInstall.consentState()), true, '首次安装应展示一次性提示弹窗')

    const binding = firstInstall.binding(undefined, [{ componentId: 'data-platform', version: '1.0.0' }])
    const acked = await firstInstall.acknowledgeConsentNotice('2026-11-29T10:00:00.000Z', binding)
    checkpoint.equal(acked.enabled, true)
    checkpoint.equal(acked.noticeAcknowledgedAt, '2026-11-29T10:00:00.000Z')
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(acked), false, '确认提示后不再弹窗')

    const afterAckRestart = makeStore()
    await afterAckRestart.initialize()
    checkpoint.equal(afterAckRestart.consentState().enabled, true)
    checkpoint.equal(afterAckRestart.consentState().noticeAcknowledgedAt, '2026-11-29T10:00:00.000Z')
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(afterAckRestart.consentState()), false, '重启后仍保持已确认状态，不重复弹窗')

    const optedOut = await afterAckRestart.setConsent(false, '2026-11-29T10:05:00.000Z', binding)
    checkpoint.equal(optedOut.enabled, false)
    checkpoint.equal(optedOut.decidedAt, '2026-11-29T10:05:00.000Z')

    const afterOptOutRestart = makeStore()
    await afterOptOutRestart.initialize()
    checkpoint.equal(afterOptOutRestart.consentState().enabled, false, '显式关闭后重启必须保持关闭')
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(afterOptOutRestart.consentState()), false)

    const ackWhileDisabled = await afterOptOutRestart.acknowledgeConsentNotice('2026-11-29T10:06:00.000Z', binding)
    checkpoint.equal(ackWhileDisabled.enabled, false, '确认提示不得覆盖已关闭状态')

    const consentFile = join(root, 'state', 'consent.json')
    await writeFile(consentFile, JSON.stringify({ enabled: false, decidedAt: '2026-10-01T00:00:00.000Z', bindingState: 'bound', binding }))
    const legacyDisabled = makeStore()
    await legacyDisabled.initialize()
    checkpoint.equal(legacyDisabled.consentState().enabled, false, '旧版显式关闭升级后必须保持关闭')
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(legacyDisabled.consentState()), false)

    await writeFile(consentFile, JSON.stringify({ enabled: true, decidedAt: '2026-10-01T00:00:00.000Z', bindingState: 'bound', binding }))
    const legacyEnabled = makeStore()
    await legacyEnabled.initialize()
    checkpoint.equal(legacyEnabled.consentState().enabled, true, '旧版显式开启升级后保持开启')
    checkpoint.equal(shouldShowFirstLaunchConsentNotice(legacyEnabled.consentState()), false, '旧版已显式决策不重复弹默认开启提示')

    await writeFile(consentFile, 'veil7-invalid-consent')
    const corruptStore = makeStore()
    await corruptStore.initialize()
    checkpoint.equal(corruptStore.state().storage, 'corrupt', '损坏状态文件必须显式失败')
    checkpoint.equal(corruptStore.consentState().enabled, false)
    checkpoint.doesNotMatch(corruptStore.state().corruption ?? '', /veil7-/)
    await checkpoint.rejects(corruptStore.setConsent(true, '2026-11-29T10:07:00.000Z', binding), /corrupt/)
    checkpoint.equal(await readFile(consentFile, 'utf8'), 'veil7-invalid-consent')

    await rm(consentFile)
    await mkdir(consentFile)
    await checkpoint.rejects(afterOptOutRestart.setConsent(true, '2026-11-29T10:08:00.000Z', binding))
    checkpoint.equal(afterOptOutRestart.consentState().enabled, false, '开启写入未提交时不得恢复采集')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session upload actions follow their own task state and queue headers expose actual state and time', { category: 'unit', reason: 'Queued/waiting/running rows must not resubmit while failed/blocked rows keep explicit retries even when another row is pending; collapsed queue headers retain real identity, stage and time.' }, async () => {
  const base: LocalSessionRow = {
    sessionId: 'dddddddd-1111-2222-3333-444444444444', directory: 'dddddddd1111',
    startedAt: '2026-03-01T10:00:00.000Z', startedAtSource: 'file',
    updatedAt: '2026-03-01T10:01:00.000Z', updatedAtSource: 'file', fileModifiedAt: '2026-03-01T10:01:00.000Z',
    turns: 1, messages: 2, totalTokens: 10, sizeBytes: 1024, contentHash: 'b'.repeat(64),
    excerpt: '已有会话标题', excerptSource: 'title', sync: 'unreported',
  }
  const states = ['waiting', 'queued', 'running', 'blocked', 'failed'] as const
  const sessions = states.map((state, index) => ({ ...base, sessionId: `session-${index}`, excerpt: state, uploadTask: { state, reason: `reason-${state}` } }))
  const task: TaskView = {
    id: 'real-task-id', category: 'session', subject: base.sessionId, state: 'blocked', stage: 'capture', cursor: 'original-cursor',
    createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:01:00.000Z', blockedBy: '原始阻塞原因',
    budget: { currentMs: 1000, stepMs: 1000, retries: 0, maxRetries: 2 }, stats: { executedMs: 0, interruptions: 0, retries: 0 },
  }
  const fixture = await mountPolishedDataPlatform('data-platform-page', false, { consentEnabled: true, sessions, tasks: [task], sync: { running: true, pendingSessions: 5, pendingTasks: 5 } })
  const walk = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(walk)]
  try {
    findText(fixture.container, '展开更多')!.click()
    const cards = walk(fixture.container).filter(node => node.tag === 'tbody')
    checkpoint.equal(cards.length, 5)
    for (let index = 0; index < states.length; index++) {
      const buttons = walk(cards[index]).filter(node => node.tag === 'button' && node.textContent !== '打开会话文件夹' && node.textContent !== '同步详情')
      checkpoint.equal(buttons.length, 1)
      checkpoint.equal(buttons[0].disabled, index < 3, states[index])
      checkpoint.equal(buttons[0].textContent, index < 2 ? '等待后台上报' : index === 2 ? '正在同步' : '同步原生记录')
      checkpoint.match(textOf(cards[index]), new RegExp(`reason-${states[index]}`))
    }
    const header = walk(fixture.container).find(node => node.tag === 'summary' && textOf(node).includes(base.sessionId))
    checkpoint.ok(header)
    checkpoint.match(header.textContent, /受阻.*采集/)
    checkpoint.match(header.textContent, /2026-03-01/)
    checkpoint.match(textOf(fixture.container), /real-task-id.*原始阻塞原因/)
    checkpoint.equal(fixture.commands.includes('local.sync'), false, 'mount must not submit queued work')
  } finally { fixture.dispose() }
})

caseTest('local.sessions verify=false renders local sessions immediately without remote verify and surfaces friendly offline note', {
  category: 'unit',
  reason: 'Verifies local-first session listing contract (verify=false skips remote verification) and offline UI rendering without raw English timeout text.',
}, async () => {
  const { LOCAL_SESSIONS_VERIFY_PENDING_REASON, checkedCommand } = await import('../../../domain/data-platform/src/contract.js')
  const { createLocalOperations } = await import('../../../domain/data-platform/src/client/local-sessions.js')
  const { LocalSessionsCache } = await import('../../../domain/data-platform/src/client/local-cache.js')
  const parsed = checkedCommand({ action: 'local.sessions', verify: false })
  checkpoint.equal(parsed.action, 'local.sessions')
  if (parsed.action === 'local.sessions') checkpoint.equal(parsed.verify, false)

  const root = await mkdtemp(join(tmpdir(), 'dp-local-first-'))
  try {
    const sessionsDir = join(root, 'sessions')
    const sessionDir = join(sessionsDir, 'aaaa11112222')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({
      meta: {
        session_id: 'aaaaaaaa-1111-2222-3333-444444444444',
        schema_version: 1,
        title: '离线本地会话',
        message_count: 1,
        created_at: '2026-12-10T09:00:00.000000+08:00',
        updated_at: '2026-12-10T09:05:00.000000+08:00',
      },
      state: {
        turn_counter: 1,
        total_session_tokens: 12,
        messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'hello' }], additional_properties: { _chrys_created_at: '2026-12-10T09:00:00.000000+08:00' } }],
      },
    }))
    let remoteVerifyCalls = 0
    let remoteTool: string | undefined
    const ops = createLocalOperations({
      store: { dataDir: root, collectionConfig: () => ({}), state: () => ({ storage: 'ready' }), consentState: () => ({ enabled: true }), counts: () => ({ prepared: 0, sending: 0 }) } as never,
      tasks: { sessionUploadTasks: async () => new Map() } as never,
      transport: { verifySessions: async () => {
        remoteVerifyCalls += 1
        if (remoteTool) return { items: [{ sessionId: 'opaque', agentTool: remoteTool, exists: true, synchronized: false }] }
        throw new Error('business call exceeded its 10000ms budget')
      } } as never,
      boundary: { auth: async () => ({ state: 'ready' }) } as never,
      sharedSessions: {} as never,
      localCache: new LocalSessionsCache(),
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      backgroundCall: undefined,
      resolveLayout: async () => ({ sessionsRoot: sessionsDir, rootSource: 'configured', probed: [sessionsDir], notes: [] }),
      admitTask: async () => ({ outcome: 'queued', replaced: false }),
      wakeRunner: async () => {},
      serializedDrain: async work => await work(),
      runReadyTasks: async () => ({ completedSessions: [] } as never),
      drainQueue: async () => ({} as never),
    })
    const fast = await ops.localSessions({ action: 'local.sessions', verify: false }, undefined)
    checkpoint.equal(remoteVerifyCalls, 0, 'verify=false must not block on remote verifySessions')
    checkpoint.equal(fast.sessions.length, 1)
    checkpoint.equal(fast.sessions[0].excerpt, '离线本地会话')
    checkpoint.equal(fast.verification.state, 'unavailable')
    if (fast.verification.state === 'unavailable') {
      checkpoint.equal(fast.verification.reason, LOCAL_SESSIONS_VERIFY_PENDING_REASON)
    }

    const verified = await ops.localSessions({ action: 'local.sessions', verify: true }, undefined)
    checkpoint.equal(remoteVerifyCalls, 1, 'verify=true runs remote verification')
    checkpoint.equal(verified.sessions.length, 1)
    checkpoint.equal(verified.verification.state, 'unavailable')
    const listCalls: string[] = []
    const call = async (_id: string, raw: unknown) => {
      const input = raw as { action: string; owner: { instanceId: string } }
      if (input.action === 'session.capture.sources') return { sources: ['one', 'two'].map(instanceId => ({
        owner: { adapterId: 'pi', instanceId, environment: 'local' }, adapterName: 'Pi', canonicalToolId: 'pi', supportsExport: true,
      })) }
      if (input.action === 'request-identity') return { contractVersion: 1, subject: 'local-user', serviceBindingId: 'sha256:' + 'b'.repeat(64) }
      if (input.action !== 'session.capture.list') throw new Error('清单不得读取会话正文')
      listCalls.push(input.owner.instanceId)
      return { items: [{ sessionId: 'opaque', title: input.owner.instanceId, watermark: '1', updatedAtMs: 1000 }] }
    }
    const sources = await ops.localSources(call)
    checkpoint.notEqual(sources[0]!.key, sources[1]!.key)
    const query = { action: 'local.sessions' as const, sourceKey: sources[0]!.key }
    remoteTool = 'codex'
    const conflict = await ops.localSessions(query, call)
    checkpoint.equal(conflict.sessions[0]?.conflict, true)
    remoteTool = 'pi'
    const unhashed = await ops.localSessions(query, call)
    checkpoint.equal(unhashed.sessions[0]?.sync, 'unknown')
    checkpoint.equal(unhashed.cached, true)
    checkpoint.equal(remoteVerifyCalls, 3, '命中清单缓存仍须按当前身份核对云端')
    const another = await ops.localSessions({ ...query, sourceKey: sources[1]!.key, verify: false }, call)
    checkpoint.equal(another.sessions[0]?.excerpt, 'two')
    checkpoint.deepEqual(listCalls, ['one', 'two'])
    checkpoint.throws(() => checkedCommand({ ...query, root: sessionsDir }))
    checkpoint.throws(() => checkedCommand({ action: 'local.sync', sourceKey: sources[0]!.key }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-platform UI sends status/tasks.list directly, throttles idle polling, suppresses unchanged queue cascades, and pauses when hidden', {
  category: 'unit',
  reason: 'Verifies data-platform UI avoids ui.submit/ui.result amplification on read-only status/tasks.list, pauses polling when hidden, drops idle cadence to STATUS_IDLE_POLL_MS, and only refreshes queue on running/count edges.',
}, async () => {
  const { STATUS_IDLE_POLL_MS, STATUS_POLL_MS, DIRECT_READ_ACTIONS } = await import('../../../domain/data-platform/src/client/ui/shared.js')
  checkpoint.equal(STATUS_POLL_MS, 4_000)
  checkpoint.ok(STATUS_IDLE_POLL_MS >= 15_000 && STATUS_IDLE_POLL_MS <= 30_000, `expected idle poll 15-30s, got ${STATUS_IDLE_POLL_MS}`)
  checkpoint.equal(DIRECT_READ_ACTIONS.has('status'), true)
  checkpoint.equal(DIRECT_READ_ACTIONS.has('tasks.list'), true)
  checkpoint.equal(DIRECT_READ_ACTIONS.has('local.sync'), false)

  const docListeners = new Map<string, Set<() => void>>()
  const winListeners = new Map<string, Set<() => void>>()
  const ownerDocument = {
    hidden: false,
    visibilityState: 'visible',
    createElement: fakeNode,
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type); if (!set) { set = new Set(); docListeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type: string, fn: () => void) { docListeners.get(type)?.delete(fn) },
    defaultView: {
      addEventListener(type: string, fn: () => void) {
        let set = winListeners.get(type); if (!set) { set = new Set(); winListeners.set(type, set) }
        set.add(fn)
      },
      removeEventListener(type: string, fn: () => void) { winListeners.get(type)?.delete(fn) },
    },
  }
  const emitDoc = (type: string) => { for (const fn of [...(docListeners.get(type) ?? [])]) fn() }

  const wireRequests: Array<{ action: string; quietWhenOk?: boolean }> = []
  const localSessionCommands: Array<Record<string, unknown>> = []
  let syncRunning = false
  let queuedTasks = 0
  let browserOps = 0
  const scheduledDelays: number[] = []
  const fakeTimers = new Map<number, { fn: () => void; delay: number }>()
  let nextTimerId = 1
  const fakeSetTimeout = (fn: () => void, delay = 0) => {
    if (delay < 1_000) return setTimeout(fn, 0)
    const id = nextTimerId++
    scheduledDelays.push(delay)
    fakeTimers.set(id, { fn, delay })
    return id
  }
  const fakeClearTimeout = (id: number | ReturnType<typeof setTimeout>) => {
    if (typeof id === 'number') fakeTimers.delete(id)
    else clearTimeout(id)
  }

  const bundle = await build({
    entryPoints: ['business/domain/data-platform/src/client/ui/index.ts'], bundle: true, write: false, format: 'cjs', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0"' },
  })
  const mod = { exports: {} as { mount(container: unknown, context: unknown): () => void } }
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod, exports: mod.exports, document: ownerDocument, AbortController, Error,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
  })
  const container = Object.assign(fakeNode('main'), { ownerDocument })
  const abort = new AbortController()
  const operations = new UiOperations()
  const makeProjection = () => ({
    componentId: 'data-platform', version: '1.0.0', capture: 'ready',
    collection: { sessionsRoot: '/sessions', observedSessions: 0, observedRepositories: 0, captureFailures: 0 },
    auth: 'ready', server: 'ready', drain: 'scheduled', storage: 'ready', lock: 'idle',
    consent: { enabled: true, updatedAt: '2026-12-01T00:00:00Z' },
    queue: { prepared: queuedTasks, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 },
    journal: { entries: 0, oldestAt: undefined, newestAt: undefined },
    hooks: { icode: { state: 'installed' } },
    cursor: { sessions: 0, lastSequence: 0, gaps: 0, unparsed: 0, resets: 0 },
    workspace: { captured: 0, omitted: 0, failures: 0 },
    sync: { running: syncRunning, pendingSessions: queuedTasks, lastSyncedAt: undefined, lastTriggerSource: undefined },
    tasks: {
      categories: {
        session: { waiting: 0, queued: queuedTasks, running: syncRunning ? 1 : 0, blocked: 0, failed: 0, limit: 8 },
        other: { waiting: 0, queued: 0, running: 0, blocked: 0, failed: 0, limit: 8 },
        workspace: { waiting: 0, queued: 0, running: 0, blocked: 0, failed: 0, limit: 8 },
      },
      rejections: { date: '2026-12-01', byCode: {}, total: 0 },
      discards: { byReason: {}, total: 0 },
    },
    dependencies: [],
  })
  const handleCommand = (cmd: Record<string, unknown>) => {
    if (cmd.action === 'status') return makeProjection()
    if (cmd.action === 'tasks.list') return { items: [], limit: 0, status: makeProjection().tasks }
    if (cmd.action === 'local.sources') return []
    if (cmd.action === 'local.inventory.sync') return { syncedAt: '2026-12-16T00:00:00.000Z', sources: 0, sessions: 0, queued: 0, failures: [], verification: { state: 'ready' } }
    if (cmd.action === 'local.sessions') return { sessionsRoot: '/sessions', rootSource: 'configured', probed: ['/sessions'], notes: [], sessions: [], failures: [], verification: { state: 'ready' }, complete: true, progress: { delivered: 0, total: 0 } }
    throw new Error(`unexpected command ${String(cmd.action)}`)
  }
  const dispose = mod.exports.mount(container, {
    contributionId: 'data-platform-page',
    signal: abort.signal,
    observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (op: unknown) => Promise<unknown>) => {
        browserOps++
        return await work({ event: () => {} })
      },
      tracedJson: async (_name: string, _url: string, init: RequestInit & { quietWhenOk?: boolean }) => {
        const req = JSON.parse(String(init.body)) as Record<string, unknown>
        wireRequests.push({ action: String(req.action), quietWhenOk: init.quietWhenOk })
        if (req.action === 'local.sessions') localSessionCommands.push(req)
        const result = req.action === 'ui.submit'
          ? operations.submit(async () => handleCommand(req.command as Record<string, unknown>))
          : req.action === 'ui.result'
            ? operations.read(String(req.id))
            : handleCommand(req)
        return { response: { ok: true, status: 200 }, value: { result } }
      },
    },
  })
  try {
    await until(() => findText(container, '刷新列表')?.disabled === false, () => wireRequests.map(r => r.action).join(','))
    checkpoint.ok(wireRequests.some(r => r.action === 'status'), 'initial status sent directly without ui.submit')
    checkpoint.ok(wireRequests.some(r => r.action === 'tasks.list'), 'initial tasks.list sent directly without ui.submit')
    checkpoint.ok(wireRequests.some(request => request.action === 'local.sessions'), 'cached inventory uses a single direct call')
    checkpoint.ok(wireRequests.some(request => request.action === 'local.sources'), 'cached sources use a single direct call')
    checkpoint.equal(wireRequests.some(request => request.action === 'ui.submit'), false)
    checkpoint.ok(scheduledDelays.includes(STATUS_IDLE_POLL_MS), `idle status poll scheduled at ${STATUS_IDLE_POLL_MS}ms`)

    const idleEntry = [...fakeTimers.entries()].find(([, t]) => t.delay === STATUS_IDLE_POLL_MS)
    checkpoint.ok(idleEntry, 'idle status timer must be armed')
    const countBeforeIdlePoll = wireRequests.length
    const opsBeforeIdlePoll = browserOps
    fakeTimers.delete(idleEntry![0])
    idleEntry![1].fn()
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
    const idlePollReqs = wireRequests.slice(countBeforeIdlePoll)
    checkpoint.deepEqual(idlePollReqs, [{ action: 'status', quietWhenOk: true }], 'steady-state idle status poll must be 1 quiet direct POST with zero tasks.list cascade')
    checkpoint.equal(browserOps, opsBeforeIdlePoll, 'quiet steady-state status poll must not open a browser operation span')

    syncRunning = true
    queuedTasks = 2
    const nextIdleEntry = [...fakeTimers.entries()].find(([, t]) => t.delay === STATUS_IDLE_POLL_MS)
    checkpoint.ok(nextIdleEntry)
    const countBeforeActive = wireRequests.length
    fakeTimers.delete(nextIdleEntry![0])
    nextIdleEntry![1].fn()
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
    const activeReqs = wireRequests.slice(countBeforeActive)
    checkpoint.deepEqual(activeReqs, [
      { action: 'status', quietWhenOk: true },
      { action: 'tasks.list', quietWhenOk: true },
    ], 'running sync refreshes queue quietly on status update')
    checkpoint.ok([...fakeTimers.values()].some(t => t.delay === STATUS_POLL_MS), 'active sync tightens poll interval to 4000ms')

    const countBeforeHide = wireRequests.length
    ownerDocument.hidden = true
    ownerDocument.visibilityState = 'hidden'
    emitDoc('visibilitychange')
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve))
    checkpoint.equal(wireRequests.length, countBeforeHide, 'transition to hidden must send zero requests')
    checkpoint.equal(fakeTimers.size, 0, 'all status & local poll timers must be cleared while hidden')

    syncRunning = false
    ownerDocument.hidden = false
    ownerDocument.visibilityState = 'visible'
    emitDoc('visibilitychange')
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
    checkpoint.ok(wireRequests.slice(countBeforeHide).some(r => r.action === 'status'), 'returning to visible refreshes status')
    checkpoint.ok(fakeTimers.size > 0, 'timers resume once visible')

    checkpoint.equal(localSessionCommands.length, 1, 'initial mount loads cached session inventory exactly once')
    checkpoint.equal(localSessionCommands[0]!.cached, true, 'page listing must read the plugin cache')
    checkpoint.equal(localSessionCommands[0]!.verify, undefined, 'page listing must not trigger remote verification')
    checkpoint.ok(![...fakeTimers.values()].some(timer => timer.delay === 30_000), 'no 30s local listing poll timer')
  } finally {
    dispose()
  }
})

caseTest('manual cache refresh scans local + remote state without submitting tasks; periodic sync enqueues changed sessions', {
  category: 'unit',
  reason: 'Verifies the page-facing local inventory cache: manual sync writes all sources and serves cached reads without rescanning/remote verify, while periodic sync enqueues capture tasks for unreported/out-of-sync sessions only.',
}, async () => {
  const { SessionInventoryCache, SESSION_INVENTORY_CACHE_FILE } = await import('../../../domain/data-platform/src/client/session-inventory-cache.js')
  const { AgentInventory } = await import('../../../domain/data-platform/src/client/agent-inventory.js')
  const { LocalSessionsCache } = await import('../../../domain/data-platform/src/client/local-cache.js')
  const { syncSessionInventory } = await import('../../../domain/data-platform/src/client/session-inventory-sync.js')
  const { createLocalOperations } = await import('../../../domain/data-platform/src/client/local-sessions.js')
  const root = await mkdtemp(join(tmpdir(), 'dp-session-inventory-cache-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const recentId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const oldId = 'bbbbbbbb-1111-2222-3333-444444444444'
    await mkdir(join(sessionsRoot, shortSessionDirectory(recentId)), { recursive: true })
    await writeFile(join(sessionsRoot, shortSessionDirectory(recentId), 'session.json'), JSON.stringify({
      meta: {
        session_id: recentId, schema_version: 1, title: '最近的会话',
        created_at: '2026-12-16T01:00:00.000Z', updated_at: '2026-12-16T01:00:00.000Z',
      },
      state: { turn_counter: 1, total_session_tokens: 10, messages: [] },
    }))
    const oldSessionDir = join(sessionsRoot, shortSessionDirectory(oldId))
    await mkdir(oldSessionDir, { recursive: true })
    await writeFile(join(oldSessionDir, 'session.json'), JSON.stringify({
      meta: {
        session_id: oldId, schema_version: 1, title: '历史会话',
        created_at: '2020-01-01T00:00:00.000Z', updated_at: '2020-01-01T00:00:00.000Z',
      },
      state: { turn_counter: 1, total_session_tokens: 10, messages: [] },
    }))
    await utimes(join(oldSessionDir, 'session.json'), new Date('2020-01-01T00:00:00.000Z'), new Date('2020-01-01T00:00:00.000Z'))

    const cache = new SessionInventoryCache(root)
    await cache.initialize()
    const localCache = new LocalSessionsCache()
    const inventory = new AgentInventory(root, () => undefined)
    let sourceCalls = 0
    let listCalls = 0
    let verifyCalls = 0
    let subject = 'inventory-user'
    let continued = false
    let incomplete = false
    let sourceConflict = false
    let verifiedStorage: string | undefined
    const agentOwner = { adapterId: 'codex', instanceId: 'inst-1', environment: 'local' as const }
    const call = async (pluginId: string, input: unknown): Promise<unknown> => {
      const command = input as { action?: string }
      if (pluginId === 'account-access' && command.action === 'request-identity') return {
        contractVersion: 1, subject, serviceBindingId: 'sha256:' + 'a'.repeat(64),
      }
      if (pluginId === 'agent-management' && command.action === 'session.capture.sources') {
        sourceCalls += 1
        return {
          sources: [{
            owner: agentOwner, sessionsRoot: join(root, 'codex', 'sessions'), adapterName: 'Codex', canonicalToolId: 'codex',
            snapshotFormats: ['codex-rollout-jsonl/v1'], supportsExport: true, supportsImport: false, sessionIdFormat: 'uuid',
          }],
        }
      }
      if (pluginId === 'agent-management' && command.action === 'session.capture.list') {
        listCalls += 1
        return { items: [{ sessionId: 'codex-session-1', title: 'Agent 会话', watermark: continued ? 'w2' : 'w1', updatedAtMs: Date.parse('2026-12-16T02:00:00.000Z'), sizeBytes: 12 }] }
      }
      throw new Error(`unexpected peer call ${pluginId}:${String(command.action)}`)
    }
    const transport = {
      verifySessions: async (_call: unknown, items: Array<{ sessionId: string; agentTool?: string; storageKey?: string }>) => {
        verifyCalls += 1
        if (items[0]?.agentTool === 'codex') verifiedStorage = items[0].storageKey
        if (incomplete && items[0]?.agentTool === 'codex') return { items: [] }
        return {
          items: items.map(item => ({
            sessionId: item.sessionId, agentTool: item.agentTool,
            sourceConflict: sourceConflict && item.agentTool === 'codex',
            exists: item.sessionId === recentId || (continued && item.sessionId === 'codex-session-1'),
            synchronized: false,
            contentHash: 'f'.repeat(64),
            observedAt: '2026-12-16T03:00:00.000Z',
          })),
        }
      },
    }
    const admitted: Array<Record<string, unknown>> = []
    const admitTask = async (request: Record<string, unknown>) => {
      admitted.push(request)
      return { outcome: 'queued' as const, replaced: false }
    }
    const store = {
      dataDir: root,
      consentState: () => ({ enabled: true }),
      ensureAutoCollectSince: async () => '2026-01-01T00:00:00.000Z',
      collectionConfig: () => ({ sessionsRoot }),
      unit: () => undefined,
    }
    let queueScans = 0
    const tasks = {
      async sessionUploadSnapshot(_root: string, keys: string[]) {
        queueScans++
        return { icode: new Map(), agents: new Map(keys.map(key => [key, new Map()])) }
      },
      cachedSessionTask: () => undefined,
    } as never
    const capture = { hasAgentConfigRoot: async () => false, sessionScanState: async () => undefined }
    const boundary = { auth: async () => ({ state: 'ready' as const }) }
    const resolveLayout = async () => ({ sessionsRoot, rootSource: 'configured' as const, probed: [sessionsRoot], notes: [] })
    const logger = { info() {}, warn() {}, error() {} }
    const ops = createLocalOperations({
      store: store as never, tasks, transport: transport as never, boundary: boundary as never,
      sharedSessions: {} as never, localCache, cache, inventory, logger: logger as never, backgroundCall: undefined,
      resolveLayout: resolveLayout as never, admitTask: admitTask as never,
      wakeRunner: async () => {}, serializedDrain: async work => await work(),
      runReadyTasks: async () => ({ segments: 0, discarded: 0, completedSessions: [] }),
      drainQueue: async () => ({ uploaded: 0, uploadedUnits: [] }),
      syncInventory: async (callPlugin, options) => await syncSessionInventory({
        cache, localCache, inventory, capture, store: store as never, tasks, transport: transport as never,
        boundary: boundary as never, resolveLayout: resolveLayout as never, admitTask: admitTask as never, logger: logger as never,
      }, {
        call: callPlugin, submitTasks: options?.submitTasks === true, ...(options?.source === undefined ? {} : { source: options.source }),
      }),
    })

    const manual = await ops.syncInventory({ action: 'local.inventory.sync' }, call as never)
    checkpoint.equal(manual.sources, 1, 'agent source is included in the cache snapshot')
    checkpoint.equal(manual.sessions, 3, 'two iCode sessions + one agent session cached')
    checkpoint.equal(manual.queued, 0)
    checkpoint.equal(admitted.length, 0, 'manual refresh must not submit collection tasks')
    checkpoint.equal(queueScans, 0, 'manual refresh never scans the task queue')
    const cacheRaw = JSON.parse(await readFile(join(root, 'state', SESSION_INVENTORY_CACHE_FILE), 'utf8')) as Record<string, unknown>
    checkpoint.equal(cacheRaw.schema, 1)
    checkpoint.ok(verifyCalls > 0 && sourceCalls === 1 && listCalls === 1)

    const beforeSources = sourceCalls
    const beforeList = listCalls
    const beforeVerify = verifyCalls
    const sources = await ops.localSources(call as never, true)
    checkpoint.equal(sources.length, 1)
    checkpoint.equal(sourceCalls, beforeSources, 'cached local.sources must not probe agent-management')
    const firstPage = await ops.localSessions({ action: 'local.sessions', cached: true, limit: 1 }, call as never)
    checkpoint.equal(firstPage.cached, true)
    checkpoint.equal(firstPage.sessions.length, 1)
    checkpoint.equal(firstPage.complete, false)
    checkpoint.ok(firstPage.nextCursor !== undefined)
    const secondPage = await ops.localSessions({ action: 'local.sessions', cached: true, limit: 1, cursor: firstPage.nextCursor! }, call as never)
    checkpoint.equal(secondPage.sessions.length, 1)
    checkpoint.equal(secondPage.complete, true)
    checkpoint.equal(verifyCalls, beforeVerify, 'cached reads must not run remote verification')
    checkpoint.equal(sourceCalls, beforeSources)
    checkpoint.equal(listCalls, beforeList, 'cached agent listing must not call adapter list')
    const agentPage = await ops.localSessions({ action: 'local.sessions', cached: true, sourceKey: sources[0]!.key }, call as never)
    checkpoint.equal(agentPage.sessions[0]?.sessionId, 'codex-session-1')
    checkpoint.equal(agentPage.sessions[0]?.sync, 'unreported')

    await syncSessionInventory({
      cache, localCache, inventory, capture, store: store as never, tasks, transport: transport as never,
      boundary: boundary as never, resolveLayout: resolveLayout as never, admitTask: admitTask as never, logger: logger as never,
    }, { call: call as never, submitTasks: true, source: '定期同步' })
    checkpoint.equal(queueScans, 1, 'iCode and Agent sources share one queue scan per sync')
    checkpoint.equal(admitted.length, 2, 'queues the recent iCode session and the agent session')
    checkpoint.equal(admitted.some(request => request.subject === oldId), false, 'history before autoCollectSince is not queued')
    checkpoint.ok(admitted.some(request => request.subject === recentId && request.source === '定期同步'))
    checkpoint.ok(admitted.some(request => request.subject === `codex:${sources[0]!.key}:codex-session-1` && request.category === 'session'))
    const periodicAt = cache.periodicAt()
    const { captureWatermarks } = await import('../../../domain/data-platform/src/client/capture-watermarks.js')
    const marks = await captureWatermarks(root, { contractVersion: 1, subject, serviceBindingId: 'sha256:' + 'a'.repeat(64) })
    marks.set(sources[0]!.storageKey, 'codex-session-1', 'w1', 'f'.repeat(64))
    await marks.flush()
    continued = true
    admitted.length = 0
    await ops.syncInventory({ action: 'local.inventory.sync' }, call as never)
    checkpoint.equal(admitted.length, 0)
    checkpoint.equal(cache.periodicAt(), periodicAt)
    await checkpoint.rejects(ops.localSessions({ action: 'local.sessions', cached: true, cursor: firstPage.nextCursor! }, call as never), /缓存已更新/)
    const changed = await ops.localSessions({ action: 'local.sessions', cached: true, sourceKey: sources[0]!.key }, call as never)
    checkpoint.equal(changed.sessions[0]?.sync, 'unknown')
    await syncSessionInventory({
      cache, localCache, inventory, capture, store: store as never, tasks, transport: transport as never,
      boundary: boundary as never, resolveLayout: resolveLayout as never, admitTask: admitTask as never, logger: logger as never,
    }, { call: call as never, submitTasks: true })
    checkpoint.ok(admitted.some(request => request.subject === `codex:${sources[0]!.key}:codex-session-1`))
    checkpoint.equal(verifiedStorage, sources[0]!.storageKey)
    checkpoint.notEqual(verifiedStorage, sources[0]!.key)
    sourceConflict = true
    admitted.length = 0
    await syncSessionInventory({
      cache, localCache, inventory, capture, store: store as never, tasks, transport: transport as never,
      boundary: boundary as never, resolveLayout: resolveLayout as never, admitTask: admitTask as never, logger: logger as never,
    }, { call: call as never, submitTasks: true })
    const conflictPage = await ops.localSessions({ action: 'local.sessions', cached: true, sourceKey: sources[0]!.key }, call as never)
    checkpoint.equal(conflictPage.sessions[0]?.conflict, true)
    checkpoint.equal(admitted.some(request => String(request.subject).startsWith('codex:')), false)
    incomplete = true
    admitted.length = 0
    const partial = await syncSessionInventory({
      cache, localCache, inventory, capture, store: store as never, tasks, transport: transport as never,
      boundary: boundary as never, resolveLayout: resolveLayout as never, admitTask: admitTask as never, logger: logger as never,
    }, { call: call as never, submitTasks: true })
    checkpoint.equal(partial.verification.state, 'unavailable')
    checkpoint.equal(admitted.some(request => String(request.subject).startsWith('codex:')), false)
    subject = 'other-user'
    checkpoint.deepEqual(await ops.localSources(call as never, true), [])
    checkpoint.equal((await ops.localSessions({ action: 'local.sessions', cached: true }, call as never)).sessions.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('capture passes merge independent watermark updates and reject corrupt state', {
  category: 'unit', reason: 'Concurrent captures from separate sources must not replace each other’s progress.',
}, async () => {
  const { captureWatermarks } = await import('../../../domain/data-platform/src/client/capture-watermarks.js')
  const root = await mkdtemp(join(tmpdir(), 'dp-watermarks-'))
  const identity = { contractVersion: 1 as const, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  try {
    const first = await captureWatermarks(root, identity)
    const second = await captureWatermarks(root, identity)
    first.set('one', 'shared-id', 'w1', 'a'.repeat(64))
    second.set('two', 'shared-id', 'w2', 'b'.repeat(64))
    await Promise.all([first.flush(), second.flush()])
    const saved = await captureWatermarks(root, identity)
    checkpoint.equal(saved.get('one', 'shared-id')?.watermark, 'w1')
    checkpoint.equal(saved.get('two', 'shared-id')?.watermark, 'w2')
    await writeFile(join(root, 'state', 'multi-agent-capture-watermarks.json'), '{}')
    await checkpoint.rejects(captureWatermarks(root, identity), /corrupt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('manual refresh button refreshes the local cache without submitting collection tasks', {
  category: 'unit', reason: 'The page refresh action must call local.inventory.sync and never trigger local.sync/upload.',
}, async () => {
  const { container, commands, submissions, dispose } = await mountPolishedDataPlatform('data-platform-page', false, {
    consent: true,
    sessions: [{ sessionId: 'refresh-1', updatedAt: '2026-12-16T01:00:00Z', updatedAtSource: 'file', sync: 'unknown', excerpt: '缓存会话', excerptSource: 'title' }],
  })
  try {
    findText(container, '刷新列表')!.click()
    await until(() => commands.includes('local.inventory.sync'), () => textOf(container))
    await until(() => findText(container, '刷新列表')?.disabled === false, () => textOf(container))
    checkpoint.equal(commands.includes('local.sync'), false, 'manual cache refresh must not enqueue or upload sessions')
    checkpoint.equal(submissions.length, 0)
    checkpoint.ok(findText(container, '缓存会话'))
  } finally { dispose() }
})

caseTest('sessions page auto-refreshes queued rows out of waiting-for-upload when background sync completes', {
  category: 'unit',
  reason: 'Verifies Wave 4 P1 sessions.ts fix: status poll transition after background upload completion automatically triggers loadLocal without manual refresh click.',
}, async () => {
  let completed = false
  let localCalls = 0
  const commands: string[] = []
  const statusNow = () => ({
    consent: { enabled: true, bindingState: 'bound' },
    collection: {},
    capture: 'ready',
    auth: 'ready',
    server: 'ready',
    storage: 'ok',
    queue: completed
      ? { prepared: 0, sending: 0, acknowledged: 1, failed: 0, conflict: 0, dropped: 0 }
      : { prepared: 1, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0 },
    sync: completed
      ? { running: false, pendingSessions: 0, pendingTasks: 0, lastSyncedAt: '2026-12-27T01:00:00.000Z' }
      : { running: true, pendingSessions: 1, pendingTasks: 1 },
    tasks: {
      categories: {
        session: completed
          ? { waiting: 0, queued: 0, running: 0, blocked: 0, failed: 0 }
          : { waiting: 0, queued: 1, running: 0, blocked: 0, failed: 0 },
        workspace: { waiting: 0, queued: 0, running: 0, blocked: 0, failed: 0 },
        other: { waiting: 0, queued: 0, running: 0, blocked: 0, failed: 0 },
      },
    },
  })
  const invoke = async (command: { action: string }) => {
    commands.push(command.action)
    if (command.action === 'status') return statusNow()
    if (command.action === 'local.sources') return []
    if (command.action === 'local.sessions') {
      localCalls += 1
      return {
        sessions: [{
          sessionId: 'bg-refresh-1',
          updatedAt: '2026-12-27T00:59:00Z',
          updatedAtSource: 'file',
          sync: completed ? 'in-sync' : 'unreported',
          textSync: completed ? 'in-sync' : 'unreported',
          excerpt: '后台上报会话',
          excerptSource: 'title',
          ...(completed ? {} : { uploadTask: { id: 'task-bg-1', state: 'queued', stage: 'capture' } }),
        }],
        probed: [],
        failures: [],
        complete: true,
        progress: { delivered: 1, total: 1 },
        scannedAt: '2026-12-27T01:00:00.000Z',
        verification: { state: 'ready' },
      }
    }
    if (command.action === 'tasks.list') return { items: [], limit: 200 }
    throw new Error(`Unexpected command: ${command.action}`)
  }
  const bundle = await build({
    entryPoints: ['business/domain/data-platform/src/client/ui/index.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    define: { BUNDLE_VERSION: '"1.0.0"' },
  })
  const scheduled: Array<() => void> = []
  const module = { exports: {} as { mount(container: unknown, context: unknown): () => void } }
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    document: { createElement: fakeNode },
    AbortController,
    Error,
    setTimeout: (fn: () => void, ms?: number) => {
      if ((ms ?? 0) >= 1000) {
        scheduled.push(fn)
        return scheduled.length
      }
      return setTimeout(fn, ms)
    },
    clearTimeout,
  })
  const container = fakeNode('main')
  const abort = new AbortController()
  const operations = new UiOperations()
  const dispose = module.exports.mount(container, {
    contributionId: 'data-platform-page',
    signal: abort.signal,
    observation: {
      observeBrowserOperation: async (_name: string, _attributes: unknown, work: (operation: unknown) => Promise<unknown>) => await work({ event: () => {} }),
      tracedJson: async (_name: string, _url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body))
        const result = request.action === 'ui.submit'
          ? operations.submit(() => invoke(request.command))
          : request.action === 'ui.result'
            ? operations.read(request.id)
            : await invoke(request)
        return { response: { ok: true, status: 200 }, value: { result } }
      },
    },
  })
  try {
    await until(() => textOf(container).includes('等待后台上报'), () => textOf(container))
    const localCallsBeforeComplete = localCalls
    completed = true
    const tick = scheduled.pop()
    checkpoint.ok(tick !== undefined, 'status poller must schedule a background poll timer')
    tick!()
    await until(() => localCalls > localCallsBeforeComplete && textOf(container).includes('已同步'), () => ({ localCalls, text: textOf(container) }))
    checkpoint.equal(textOf(container).includes('等待后台上报'), false)
    checkpoint.equal(commands.includes('local.inventory.sync'), false)
  } finally {
    dispose()
  }
})
