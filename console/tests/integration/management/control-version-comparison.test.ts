// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script } from 'node:vm'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { adminHtml } from '../../../src/ui/admin.js'
import { buildControlBrowserAssets } from '../../../../engineering/release/build/browser.js'
import { createVersionsApi } from '../../../src/ui/data/versions.js'
import { createPageLease } from '../../../src/ui/shell/page-lifecycle.js'
import {
  checkedVersionBranch, maxVersionNodes, toggleVersionNode, versionChangedFiles, versionCodeCell, versionCollectEnabled,
  versionCollectionView, versionDeviceCells, versionDevices, versionDiffRows, versionErrors, versionInstallationCell,
  versionPurposes, versionReleaseCell, versionReleaseIdentity, versionSideComponents,
} from '../../../src/ui/pages/versions/model.js'
import type {
  ComparedClient, ComparedRelease, SourceComponentComparison, VersionComparisonSnapshot,
} from '../../../../engineering/release/contracts/version-comparison.js'

const shellScript = await readFile(new URL('../../../src/ui/shell-script.js', import.meta.url), 'utf8')

const collectedAt = '2026-10-13T08:51:00.000Z'
const ready = { status: 'ready' as const, collectedAt }
const release: ComparedRelease = { version: '1.0.0-test.42', sha256: 'a'.repeat(64), source: { ref: 'refs/heads/main', commit: 'b'.repeat(40) } }

function comparison(overrides: Partial<SourceComponentComparison> = {}): SourceComponentComparison {
  return {
    componentId: 'client-core', baseline: { version: release.version, commit: release.source!.commit, sha256: release.sha256 },
    inputSha256: 'd'.repeat(64), baselineInputSha256: 'e'.repeat(64), status: 'changed',
    changedFiles: ['framework/client/core/src/runtime.ts'], ...overrides,
  }
}

function snapshot(): VersionComparisonSnapshot {
  const node = (id: string, version: string, health: 'healthy' | 'offline' = 'healthy'): ComparedClient => ({
    id, hostname: 'device-' + id, platform: 'linux', health, lastSeenAt: collectedAt,
    components: [{ componentId: 'client-core', version, identity: 'version-map', commit: release.source!.commit, health: 'healthy' }],
  })
  const nodes = [node('one', '1.0.0-test.42'), node('two', 'development'), node('unselected', 'fleet-only-version')]
  nodes[1]!.components[0]!.identity = 'development'
  return {
    schemaVersion: 2, collection: { status: 'unconfigured' }, collectedAt, branch: 'main', currentEnvironment: 'test', currentPurpose: 'dev', selectedNodeIds: [],
    catalog: { ...ready, revision: 'catalog-42' }, source: { ...ready, snapshot: { schemaVersion: 1, collectedAt, branch: 'main', commit: 'c'.repeat(40), components: [] } },
    components: [
      { componentId: 'client-core', name: 'Client Core', role: 'client', latest: release, comparison: comparison() },
      { componentId: 'business-host', name: 'Business Host', role: 'server', latest: release },
      { componentId: 'control-host', name: 'Control Host', role: 'server', latest: release },
      { componentId: 'control-cli', name: 'Control CLI', role: 'tool', latest: release },
    ],
    environments: {
      dev: { ...ready, server: { ...ready, components: [{ componentId: 'control-host', version: release.version, commit: release.source!.commit, identity: 'artifact-map', health: 'healthy' }] }, clients: { ...ready, available: nodes.map(({ components: _components, ...summary }) => summary), selected: nodes.slice(0, 2), missingNodeIds: [] } },
      main: { status: 'unconfigured', collectedAt, server: { status: 'unconfigured', collectedAt, components: [] }, clients: { status: 'unconfigured', collectedAt, available: [], selected: [], missingNodeIds: [] } },
      prod: { status: 'unconfigured', collectedAt, message: '正式环境未配置', server: { status: 'unconfigured', collectedAt, message: '正式环境未配置', components: [] }, clients: { status: 'unconfigured', collectedAt, available: [], selected: [], missingNodeIds: [] } },
    },
  }
}

caseTest('Control version comparison ships one React host and no legacy page script', {
  category: 'unit', reason: 'E1 §3.4/§7: the version comparison page has one React renderer; the legacy markup, script and its request path must leave the shell.',
}, async () => {
  assert.match(adminHtml, /<section id="page-versions" class="console-page hidden"[^>]*>[\s\S]*?<div id="control-versions-root"><\/div><\/section>/)
  assert.match(shellScript, /window\.__controlVersionsPage=/)
  assert.match(shellScript, /setVersionsPageActive\(/)
  for (const legacy of ['id="versions-branch-form"', 'id="versions-content"', 'id="versions-collect"', 'id="versions-collection"',
    'id="versions-errors"', 'id="versions-times"', 'data-versions-side', 'versionComparisonPage', 'versionComparisonConsole', '/api/version-comparison']) {
    assert.ok(!`${adminHtml}\n${shellScript}`.includes(legacy), `legacy version comparison surface still shipped: ${legacy}`)
  }
  assert.doesNotThrow(() => new Script(shellScript))
  assert.match(adminHtml, /data-page="versions"/)
  const built = await buildControlBrowserAssets()
  const javascript = built.files.get('app.js')!.toString()
  assert.match(javascript, /control-versions-root/)
  assert.match(javascript, /__controlVersionsPage/)
  assert.match(javascript, /Control versions page host is missing/)
  assert.match(javascript, /\/api\/version-comparison\?/)
  assert.match(javascript, /\/api\/version-comparison\/collect/)
  assert.match(javascript, /control-versions-devices/)
  assert.match(javascript, /control-versions-tool/)
  assert.match(built.files.get('style.css')!.toString(), /\.control-versions-devices\{/)
})

caseTest('Control version adapters send the branch and repeated node ids through the session bridge', {
  category: 'unit', reason: 'E1 §3.4: the page reads the existing version comparison contract with the exact branch, repeated nodeId and collect body instead of a raw fetch.',
}, async () => {
  const signal = new AbortController().signal
  const calls: Array<{ path: string; init?: RequestInit }> = []
  const data = snapshot()
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push({ path, ...(init ? { init } : {}) })
    if (path === '/api/version-comparison/collect') return { status: 'running', branch: 'feature/x', intervalMs: 300_000 } as T
    return { ...data, branch: new URL(path, 'http://control.test').searchParams.get('branch') } as T
  }
  const api = createVersionsApi({ request })
  assert.deepEqual(await api.snapshot('feature/x', ['one', 'two'], signal), { ...data, branch: 'feature/x' })
  assert.deepEqual(await api.snapshot('main', [], signal), data)
  assert.deepEqual(await api.collect('feature/x', signal), { status: 'running', branch: 'feature/x', intervalMs: 300_000 })
  assert.deepEqual(calls.map(call => call.path), [
    '/api/version-comparison?branch=feature%2Fx&nodeId=one&nodeId=two',
    '/api/version-comparison?branch=main',
    '/api/version-comparison/collect',
  ])
  assert.equal(calls[2]!.init!.method, 'POST')
  assert.equal(calls[2]!.init!.body, '{"branch":"feature/x"}')
  assert.ok(calls.every(call => call.init?.signal === signal), 'every version request forwards the page abort signal')
  const capped = Array.from({ length: maxVersionNodes }, (_, index) => `device-${index}`)
  await api.snapshot('main', capped, signal)
  assert.deepEqual(new URL(calls[3]!.path, 'http://control.test').searchParams.getAll('nodeId'), capped)
})

caseTest('Control version adapters reject malformed responses and a branch identity mismatch', {
  category: 'unit', reason: 'E1: a successful but invalid response or a snapshot for another branch must fail instead of rendering invented version facts.',
}, async () => {
  const apiWith = (value: unknown) => createVersionsApi({ request: async <T>() => value as T })
  const valid = snapshot()
  assert.deepEqual(await apiWith(valid).snapshot('main', []), valid)
  await assert.rejects(() => apiWith({ ...valid, branch: 'feature/x' }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, schemaVersion: 1 }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, components: {} }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, components: [{ ...valid.components[0], role: 'job' }] }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, collection: { status: 'done' } }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, catalog: { status: 'unknown', collectedAt } }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ ...valid, source: { ...ready, snapshot: { schemaVersion: 2 } } }).snapshot('main', []), /invalid version comparison/)
  const { main: _main, ...withoutMain } = valid.environments
  await assert.rejects(() => apiWith({ ...valid, environments: withoutMain }).snapshot('main', []), /invalid version comparison/)
  const brokenDev = { ...valid.environments.dev, server: { ...valid.environments.dev.server, components: [{ componentId: 'control-host', identity: 'guessed' }] } }
  await assert.rejects(() => apiWith({ ...valid, environments: { ...valid.environments, dev: brokenDev } }).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith(null).snapshot('main', []), /invalid version comparison/)
  await assert.rejects(() => apiWith({ status: 'finished' }).collect('main'), /invalid version collection/)
  await assert.rejects(() => apiWith({ status: 'running', intervalMs: 'soon' }).collect('main'), /invalid version collection/)
  const stale = createVersionsApi({ request: async <T>() => ({ ...valid, branch: 'other' }) as T })
  await assert.rejects(() => stale.snapshot('main', []), /invalid version comparison/)
})

caseTest('version adapters surface session loss and release the page lease instead of reporting success', {
  category: 'unit', reason: 'E1 §5.1/§4.1: logged-out and aborted reads must fail, leaving the page without a fabricated snapshot.',
}, async () => {
  const loggedOut = createVersionsApi({ request: async () => { throw new Error('登录已过期') } })
  await assert.rejects(() => loggedOut.snapshot('main', []), /登录已过期/)
  const lease = createPageLease()
  const api = createVersionsApi({
    request: <T>(_path: string, init?: RequestInit) => new Promise<T>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  })
  const reading = api.snapshot('main', ['one'], lease.signal())
  lease.dispose()
  await assert.rejects(reading, /aborted/)
})

caseTest('version release identity never equates the same version number with the same artifact', {
  category: 'unit', reason: 'E1 §3.4: the same version string with another digest stays a different artifact identity.',
}, () => {
  const first = versionReleaseIdentity(release)
  const second = versionReleaseIdentity({ ...release, sha256: 'f'.repeat(64) })
  assert.deepEqual(first.slice(0, 2), ['版本 1.0.0-test.42', `SHA-256 ${'a'.repeat(64)}`])
  assert.notDeepEqual(first, second)
  assert.match(second[1]!, /f{64}/)
  assert.match(versionReleaseCell({ componentId: 'x', name: 'X', role: 'server', latest: release }, 'ready').notes.join(' '), /构建 bbbbbbbb/)
  assert.equal(versionReleaseCell({ componentId: 'x', name: 'X', role: 'server' }, 'ready').label, '暂无制品')
  assert.equal(versionReleaseCell({ componentId: 'x', name: 'X', role: 'server' }, 'ready', true).label, '暂无正式发布')
  assert.deepEqual(versionReleaseCell({ componentId: 'x', name: 'X', role: 'server' }, 'error'), { label: '制品来源不可用', notes: [], tone: 'danger' })
  assert.deepEqual(versionReleaseIdentity(undefined), ['未取得制品'])
})

caseTest('version code changes require a collected source snapshot and never treat missing input as equal', {
  category: 'unit', reason: 'E1 §3.4: only a complete build-input comparison can be called equal; uncollected or failed sources stay unknown.',
}, () => {
  const data = snapshot(), component = data.components[0]!
  assert.deepEqual(versionCodeCell(component, data.source), { label: '构建输入有变化', notes: ['1 个文件变化'], tone: 'warning' })
  assert.equal(versionCodeCell(component, { status: 'unconfigured', collectedAt }).label, '无法比较')
  assert.equal(versionCodeCell(component, { status: 'error', collectedAt, message: '快照校验失败' }).notes[0], '快照校验失败')
  const uncollected = { ...component, comparison: undefined }
  assert.equal(versionCodeCell(uncollected, data.source).label, '无法比较')
  assert.notEqual(versionCodeCell(uncollected, data.source).label, '构建输入一致')
  const same = { ...component, comparison: comparison({ status: 'same', changedFiles: [], inputSha256: 'e'.repeat(64) }) }
  assert.deepEqual(versionCodeCell(same, data.source), { label: '构建输入一致', notes: ['完整构建输入没有变化'], tone: 'success' })
  const unresolved = { ...component, comparison: comparison({ changedFiles: [] }) }
  assert.match(versionCodeCell(unresolved, data.source).notes[0]!, /未定位到文件差异/)
  assert.deepEqual(versionChangedFiles(unresolved, data.source), { files: [], note: '构建输入摘要有变化，未定位到文件差异' })
  assert.deepEqual(versionChangedFiles(component, { status: 'error', collectedAt, message: 'x' }), { files: [], note: '尚未取得完整构建输入比较' })
  assert.deepEqual(versionChangedFiles(component, data.source).files, ['framework/client/core/src/runtime.ts'])
})

caseTest('version installation cells keep unconfigured, unknown, development and offline reports honest', {
  category: 'unit', reason: 'E1 §3.4/§4.1: an unconfigured environment is not success, an offline node keeps its last report, and an unavailable commit stays unknown.',
}, () => {
  const data = snapshot()
  const unconfigured = versionInstallationCell(data.environments.prod.server, 'control-host')
  assert.deepEqual(unconfigured, { label: '未配置', notes: ['正式环境未配置'], tone: 'default' })
  const failed = versionInstallationCell({ status: 'error', collectedAt, message: '远端 Control 不可达', components: [] }, 'control-host')
  assert.deepEqual(failed, { label: '查询失败', notes: ['远端 Control 不可达'], tone: 'danger' })
  assert.equal(versionInstallationCell(data.environments.dev.server, 'client-core').label, '未上报')
  const mapped = versionInstallationCell(data.environments.dev.server, 'control-host')
  assert.deepEqual(mapped, { label: '1.0.0-test.42', notes: ['制品身份映射 bbbbbbbb', '健康'], tone: 'success' })
  assert.match(versionInstallationCell(data.environments.dev.server, 'control-host', { full: true }).notes[0]!, new RegExp(`^制品身份映射 ${'b'.repeat(40)}$`))
  const server = { status: 'ready' as const, collectedAt, components: [
    { componentId: 'client-core', version: 'development', identity: 'development' as const, health: 'healthy' as const },
    { componentId: 'control-host', version: '2.0.0', identity: 'unknown' as const, health: 'critical' as const },
    { componentId: 'business-host', identity: 'unreported' as const },
  ] }
  assert.deepEqual(versionInstallationCell(server, 'client-core'), { label: 'development', notes: ['开发版本 · commit 无法确定', '健康'], tone: 'success' })
  assert.deepEqual(versionInstallationCell(server, 'control-host'), { label: '2.0.0', notes: ['commit 未知', '异常'], tone: 'danger' })
  assert.deepEqual(versionInstallationCell(server, 'business-host'), { label: '版本未知', notes: ['未上报版本身份'], tone: 'default' })
  const offline = versionInstallationCell(data.environments.dev.server, 'control-host', { offline: true })
  assert.ok(offline.notes.includes('离线 · 仅代表最后上报'))
  assert.ok(!offline.notes.includes('健康'))
  assert.equal(offline.tone, 'default')
  const offlineHealth = versionInstallationCell({ ...server, components: [{ componentId: 'control-host', version: '2.0.0', identity: 'version-map', health: 'offline' }] }, 'control-host')
  assert.ok(offlineHealth.notes.includes('离线 · 仅代表最后上报'))
  assert.ok(!offlineHealth.notes.includes('健康'))
})

caseTest('version device cells follow the instance purpose and keep missing devices visible', {
  category: 'unit', reason: 'E1 §3.4: device identity comes from the current purpose environment, selected devices stay separate from fleet selection, and a missing device is not dropped.',
}, () => {
  const data = snapshot()
  assert.deepEqual(versionDevices(data).selected.map(node => node.id), ['one', 'two'])
  data.currentPurpose = 'main'
  data.environments.main = { ...data.environments.dev, clients: { ...data.environments.dev.clients, selected: [data.environments.dev.clients.selected[1]!] } }
  const mainDevices = versionDevices(data)
  assert.deepEqual(mainDevices.selected.map(node => node.id), ['two'])
  data.environments.main = { ...data.environments.main, clients: { ...data.environments.main.clients, missingNodeIds: ['gone'] } }
  const cells = versionDeviceCells(data, 'client-core')
  assert.deepEqual(cells.map(cell => [cell.id, cell.missing]), [['two', false], ['gone', true]])
  assert.equal(cells[1]!.cell.label, '设备不在当前实例名单中')
  assert.ok(cells[0]!.cell.notes.includes('开发版本 · commit 无法确定'))
  const offlineData = snapshot()
  offlineData.environments.dev = {
    ...offlineData.environments.dev,
    clients: { ...offlineData.environments.dev.clients, selected: [{ ...offlineData.environments.dev.clients.selected[0]!, health: 'offline' }] },
  }
  const offline = versionDeviceCells(offlineData, 'client-core')
  assert.ok(offline[0]!.cell.notes.includes('离线 · 仅代表最后上报'))
  const unavailable = versionDeviceCells({ ...data, currentPurpose: 'prod' }, 'client-core')
  assert.deepEqual(unavailable.map(cell => cell.cell.label), ['未配置'])
})

caseTest('version difference filter hides only known identical comparisons and keeps counts honest', {
  category: 'unit', reason: 'E1 §3.4: a filter that hides unknown or uncollected components would claim equality that the data does not prove.',
}, () => {
  const data = snapshot()
  const same = { ...data.components[0]!, componentId: 'same', comparison: comparison({ componentId: 'same', status: 'same', changedFiles: [], inputSha256: 'e'.repeat(64) }) }
  const unknown = { ...data.components[0]!, componentId: 'unknown', comparison: undefined }
  const rows = [data.components[0]!, same, unknown]
  assert.deepEqual(versionDiffRows(rows, false).map(item => item.componentId), ['client-core', 'same', 'unknown'])
  assert.deepEqual(versionDiffRows(rows, true).map(item => item.componentId), ['client-core', 'unknown'])
  assert.equal(versionDiffRows(rows, true).length, 2)
  assert.equal(versionDiffRows([same], true).length, 0)
})

caseTest('version rows split client, server and tool ownership without mixing sides', {
  category: 'unit', reason: 'E1 §6.1: client and server keep separate rows and management tools stay on their own panel instead of joining a side.',
}, () => {
  const data = snapshot()
  const client = versionSideComponents(data, 'client')
  assert.deepEqual(client.rows.map(component => component.componentId), ['client-core'])
  assert.deepEqual(client.tools.map(component => component.componentId), ['control-cli'])
  const server = versionSideComponents(data, 'server')
  assert.deepEqual(server.rows.map(component => component.componentId), ['business-host', 'control-host'])
  assert.deepEqual(server.tools.map(component => component.componentId), ['control-cli'])
  assert.ok(server.rows.every(component => component.role === 'server'))
})

caseTest('version collection view blocks unconfigured and running work and only polls a configured collector', {
  category: 'unit', reason: 'E1 §3.4/§4.1: collection is a cost; accepted work is not completion and an unconfigured collector never polls.',
}, () => {
  assert.deepEqual(versionCollectionView(undefined), { label: '正在读取采集配置…', detail: '', disabled: true, pollMs: 0 })
  assert.deepEqual(versionCollectionView({ status: 'unconfigured' }), { label: '尚未配置自动采集', detail: '', disabled: true, pollMs: 0 })
  const idle = versionCollectionView({ status: 'idle', automaticBranch: 'main', intervalMs: 300_000 })
  assert.equal(idle.disabled, false)
  assert.equal(idle.pollMs, 0)
  assert.match(idle.label, /等待采集/)
  assert.match(idle.detail, /自动分支 main · 每 5 分钟/)
  const running = versionCollectionView({ status: 'running', branch: 'feature/view', automaticBranch: 'main', intervalMs: 300_000 })
  assert.deepEqual([running.label, running.disabled, running.pollMs], ['正在采集 feature/view', true, 2_000])
  const succeeded = versionCollectionView({ status: 'succeeded', branch: 'main', automaticBranch: 'main', intervalMs: 60_000, finishedAt: collectedAt })
  assert.deepEqual([succeeded.label, succeeded.disabled, succeeded.pollMs], ['采集完成 main', false, 0])
  const failed = versionCollectionView({ status: 'failed', branch: 'main', message: '源码采集服务请求失败（HTTP 500）' })
  assert.equal(failed.label, '采集失败 main')
  assert.match(failed.detail, /HTTP 500/)
  assert.equal(versionCollectEnabled(undefined, false), false)
  assert.equal(versionCollectEnabled({ status: 'unconfigured' }, false), false)
  assert.equal(versionCollectEnabled({ status: 'running' }, false), false)
  assert.equal(versionCollectEnabled({ status: 'idle' }, false), true)
  assert.equal(versionCollectEnabled({ status: 'idle' }, true), false, 'a duplicate click is blocked while the submit is in flight')
  assert.equal(versionCollectEnabled({ status: 'succeeded' }, true), false)
})

caseTest('version errors separate failed reads from unconfigured environments and failed collection', {
  category: 'unit', reason: 'E1 §4.1: a failed read must be visible while an unconfigured environment stays unconfigured, not reported as an error or success.',
}, () => {
  const data = snapshot()
  data.source = { status: 'error', collectedAt, message: '构建输入快照校验失败' }
  data.collection = { status: 'failed', message: '源码采集服务请求失败（HTTP 500）' }
  assert.deepEqual(versionErrors(data, 'client'), ['构建输入快照校验失败', '源码采集服务请求失败（HTTP 500）'])
  data.environments.dev = { ...data.environments.dev, clients: { ...data.environments.dev.clients, status: 'error', message: '客户端名单读取失败' } }
  assert.deepEqual(versionErrors(data, 'client'), ['构建输入快照校验失败', '客户端名单读取失败', '源码采集服务请求失败（HTTP 500）'])
  assert.ok(!versionErrors(data, 'server').some(message => message.includes('正式环境未配置')),
    'an unconfigured production environment is not an error')
  data.environments.prod = { ...data.environments.prod, server: { ...data.environments.prod.server, status: 'error', message: 'prod Control 不可达' } }
  assert.deepEqual(versionErrors(data, 'server'), ['构建输入快照校验失败', 'prod Control 不可达', '源码采集服务请求失败（HTTP 500）'])
  assert.ok(!versionErrors(data, 'client').some(message => message.includes('prod Control 不可达')))
  assert.deepEqual(versionPurposes, ['dev', 'main', 'prod'])
})

caseTest('version branch input and device selection only submit trimmed, bounded facts', {
  category: 'unit', reason: 'E1 §3.4: the branch form validates on submit, and the picker refuses to silently drop the 101st device.',
}, () => {
  assert.deepEqual(checkedVersionBranch('  '), { branch: '', error: '请输入分支名称' })
  assert.deepEqual(checkedVersionBranch(' feature/view '), { branch: 'feature/view', error: '' })
  assert.match(checkedVersionBranch('a'.repeat(201)).error, /最多 200 个字符/)
  assert.deepEqual(checkedVersionBranch('a'.repeat(200)), { branch: 'a'.repeat(200), error: '' })
  const ninetyNine = Array.from({ length: maxVersionNodes - 1 }, (_, index) => `device-${index}`)
  assert.deepEqual(toggleVersionNode(ninetyNine, 'last'), { nodeIds: [...ninetyNine, 'last'], error: '' })
  const full = Array.from({ length: maxVersionNodes }, (_, index) => `device-${index}`)
  assert.deepEqual(toggleVersionNode(full, 'overflow'), { nodeIds: full, error: '最多选择100台设备' })
  assert.deepEqual(toggleVersionNode(full, 'device-3'), { nodeIds: full.filter(id => id !== 'device-3'), error: '' })
})
