// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { assertTraceOperation } from '../../../testing/trace.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'
import { applyVersionRefresh, checkedVersionDeclarations, runVersionRefresh, scanComponentVersions, versionRefreshBody } from '../../../release/refresh-component-versions.js'
import { evaluateVersionRefreshVerification, loadComponentTiers } from '../../../testing/project-testing/impact.js'

const versionsPath = 'engineering/release/versions.json'
const ids = ['client-core', 'control-host', 'data-access-server']
const initial = { schemaVersion: 1 as const, deliveryVersion: '1.0.0', components: Object.fromEntries(ids.map(id => [id, '1.0.0'])) }

async function fixture() {
  const repository = await mkdtemp(join(tmpdir(), 'icode-version-refresh-test-'))
  const git = (args: string[], input?: string) => execFileSync('git', ['-C', repository, ...args], { input, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
    stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git(['init', '-q', '-b', 'main'])
  const change = async (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      const target = join(repository, path)
      if (content === null) await rm(target)
      else { await mkdir(dirname(target), { recursive: true }); await writeFile(target, content) }
    }
    git(['add', '-A']); git(['commit', '-qm', 'fixture change'])
    return git(['rev-parse', 'HEAD'])
  }
  const baseline = await change({ [versionsPath]: JSON.stringify(initial), 'core.ts': 'core', 'control.ts': 'control',
    'shared.ts': 'shared', 'data.ts': 'data', 'bootstrap.ts': 'bootstrap', 'server.ts': 'server' })
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'a'.repeat(64), releases: Object.fromEntries(ids.map(id => [id, {
    '1.0.0': { componentId: id, version: '1.0.0', source: { ref: 'main', commit: baseline } },
  }])), platform: {}, bootstrap: {}, features: {}, combinations: {} }
  const combination = (version: string, commit: string): ReleaseCombination => ({ schemaVersion: 2, id: 'b'.repeat(64), source: { ref: 'main', commit },
    version, scope: 'all', operationKey: 'fixture', projectDefault: true, createdAt: '2026-10-21T00:00:00Z', members: [], runtimes: [] })
  const reads: Array<{ commit: string; ids: string[] }> = []
  const inputs = (commit: string, components: string[]) => {
    reads.push({ commit, ids: [...components] })
    return Object.fromEntries(components.map(id => {
      const paths: Record<string, string[]> = { 'client-core': ['core.ts', 'shared.ts'], 'control-host': ['control.ts', 'shared.ts'],
        'data-access-server': ['data.ts'], bootstrap: ['bootstrap.ts'], 'server-install': ['server.ts'] }
      const files = paths[id]!
      return [id, { files, sha256: createHash('sha256').update(files.map(path => git(['show', `${commit}:${path}`])).join('\0')).digest('hex') }]
    }))
  }
  const reader = { git, inputs }
  return { repository, git, baseline, catalog, combination, change, reader, reads, cleanup: () => rm(repository, { recursive: true, force: true }) }
}

caseTest('version refresh ignores documentation and preserves a pending declaration without creating an empty PR', {
  category: 'harness', reason: 'Real Git history proves a no-change scan has no write, validation, branch or GitHub side effects.',
}, async () => {
  const test = await fixture()
  try {
    const source = await test.change({ 'guide.md': 'new instructions' })
    const declarations = structuredClone(initial)
    declarations.components['client-core'] = '1.0.1'
    const pending = await test.change({ [versionsPath]: JSON.stringify(declarations) })
    const plan = await scanComponentVersions(pending, declarations, test.catalog, test.reader)
    checkpoint.equal(plan.components[0]!.status, 'pending')
    checkpoint.equal(plan.components[0]!.baselineCommit, pending)
    checkpoint.deepEqual(plan.declarations, declarations)
    checkpoint.equal(plan.components[1]!.baselineCommit, test.baseline)
    checkpoint.notEqual(source, pending)
    const before = await readFile(join(test.repository, versionsPath), 'utf8')
    await applyVersionRefresh(plan, { pr: true, repository: test.repository, git: () => { throw new Error('unexpected Git mutation') } })
    checkpoint.equal(await readFile(join(test.repository, versionsPath), 'utf8'), before)
  } finally { await test.cleanup() }
})

caseTest('version refresh bumps all affected shared-input owners once and lists only their changed files', {
  category: 'harness', reason: 'Real commits and controlled component closures verify shared ownership, component isolation and one analysis per baseline commit.',
}, async () => {
  const test = await fixture()
  try {
    const source = await test.change({ 'shared.ts': 'new shared code', 'guide.md': 'unrelated' })
    const plan = await scanComponentVersions(source, initial, test.catalog, test.reader)
    checkpoint.deepEqual(plan.components.map(item => [item.componentId, item.to, item.changedFiles]), [
      ['client-core', '1.0.1', ['shared.ts']], ['control-host', '1.0.1', ['shared.ts']], ['data-access-server', '1.0.0', []],
    ])
    checkpoint.equal(plan.delivery.to, '1.0.1')
    checkpoint.equal(test.reads.length, 2)
    const body = versionRefreshBody(plan)
    checkpoint.ok(body.includes('| client-core | 1.0.0 → 1.0.1 | shared.ts |'))
    checkpoint.ok(body.includes('## 关联任务'))
    checkpoint.ok(body.includes('## 业务变更摘要'))
    checkpoint.ok(body.includes('## 变更说明'))
    checkpoint.ok(body.includes('## 开发调测说明'))
    checkpoint.equal(body.includes('```ci-validation'), false)
    checkpoint.ok(body.includes('platform-upgrade-lab'))
    checkpoint.ok(body.includes('platform-windows-native-install'))
    checkpoint.ok(body.includes('platform-release-acceptance'))
    checkpoint.ok(body.includes('未连接质量服务，未做历史 Freshness 复用'))
  } finally { await test.cleanup() }
})

caseTest('version refresh compares unpublished versions with their first main declaration instead of skipping later edits', {
  category: 'harness', reason: 'Real first-parent version history reproduces source edits arriving while a previously declared version is still unpublished.',
}, async () => {
  const test = await fixture()
  try {
    const declarations = structuredClone(initial)
    declarations.components['client-core'] = '1.1.0'
    const origin = await test.change({ [versionsPath]: JSON.stringify(declarations), 'core.ts': 'declared source' })
    const source = await test.change({ 'core.ts': 'later source' })
    const plan = await scanComponentVersions(source, declarations, test.catalog, test.reader)
    checkpoint.equal(plan.components[0]!.baselineCommit, origin)
    checkpoint.equal(plan.declarations.components['client-core'], '1.1.1')
    checkpoint.deepEqual(plan.components[0]!.changedFiles, ['core.ts'])
    checkpoint.equal(plan.declarations.components['control-host'], '1.0.0')
  } finally { await test.cleanup() }
})

caseTest('version refresh includes removed inputs from the previous build closure', {
  category: 'harness', reason: 'A removed bundled asset must remain visible in the version PR even though it is absent from the current input closure.',
}, async () => {
  const test = await fixture()
  try {
    const baseline = await test.change({ 'removed.txt': 'old bundled asset' })
    test.catalog.releases['client-core']!['1.0.0'] = { componentId: 'client-core', version: '1.0.0', source: { ref: 'main', commit: baseline } }
    const source = await test.change({ 'removed.txt': null })
    const plan = await scanComponentVersions(source, initial, test.catalog, { ...test.reader, inputs: (commit, components) => {
      const values = test.reader.inputs(commit, components)
      if (components.includes('client-core') && commit === baseline) {
        values['client-core']!.files.push('removed.txt')
        values['client-core']!.sha256 = createHash('sha256').update(values['client-core']!.sha256 + test.git(['show', `${commit}:removed.txt`])).digest('hex')
      }
      return values
    } })
    checkpoint.equal(plan.components[0]!.to, '1.0.1')
    checkpoint.deepEqual(plan.components[0]!.changedFiles, ['removed.txt'])
  } finally { await test.cleanup() }
})

caseTest('version refresh detects assembly-only edits and does not repeat an already declared delivery update', {
  category: 'harness', reason: 'Installer-only inputs need a delivery change even when every component can be reused; a pending delivery uses its own source commit.',
}, async () => {
  const test = await fixture()
  try {
    test.catalog.combinations.full = test.combination('1.0.0', test.baseline)
    const source = await test.change({ 'bootstrap.ts': 'new installer assembly' })
    const plan = await scanComponentVersions(source, initial, test.catalog, test.reader)
    checkpoint.ok(plan.components.every(item => item.status === 'same'))
    checkpoint.deepEqual(plan.assembly, [{ componentId: 'bootstrap', changedFiles: ['bootstrap.ts'] }])
    checkpoint.equal(plan.delivery.to, '1.0.1')
    const declared = await test.change({ [versionsPath]: JSON.stringify(plan.declarations) })
    const unchanged = await scanComponentVersions(declared, plan.declarations, test.catalog, test.reader)
    checkpoint.deepEqual(unchanged.assembly, [])
    checkpoint.equal(unchanged.delivery.to, '1.0.1')
    const later = await test.change({ 'server.ts': 'new server assembly' })
    checkpoint.equal((await scanComponentVersions(later, plan.declarations, test.catalog, test.reader)).delivery.to, '1.0.2')
  } finally { await test.cleanup() }
})

caseTest('version refresh rejects withdrawn, regressed, incomplete and unprovable inputs before writing', {
  category: 'harness', reason: 'Protects immutable release selection and prevents missing analysis from becoming unchanged status or mass version updates.',
}, async () => {
  const test = await fixture()
  try {
    checkpoint.throws(() => checkedVersionDeclarations(initial), /incomplete/)
    checkpoint.deepEqual(checkedVersionDeclarations(initial, ids), initial)
    const declarations = structuredClone(initial)
    declarations.components['client-core'] = '0.9.0'
    await checkpoint.rejects(() => scanComponentVersions(test.baseline, declarations, test.catalog, test.reader), /older than published history/)
    test.catalog.withdrawn = [{ componentId: 'client-core', version: '1.0.0', channel: 'prod', reason: 'withdrawn', at: '2026-10-21T00:00:00Z' }]
    await checkpoint.rejects(() => scanComponentVersions(test.baseline, initial, test.catalog, test.reader), /withdrawn/)
    test.catalog.withdrawn = []
    await checkpoint.rejects(() => scanComponentVersions(test.baseline, initial, test.catalog, { ...test.reader, inputs: () => ({}) }), /cannot prove/)
    checkpoint.equal(test.git(['status', '--porcelain']), '')
  } finally { await test.cleanup() }
})

caseTest('version refresh writes atomically and creates a PR only after local checks and committed declaration validation', {
  category: 'harness', reason: 'Uses real filesystem, branch and commit operations; intercepts only validation and external push/GitHub boundaries.',
}, async () => {
  const test = await fixture()
  try {
    const source = await test.change({ 'core.ts': 'new core' })
    const plan = await scanComponentVersions(source, initial, test.catalog, test.reader)
    const calls: string[] = []
    const url = await applyVersionRefresh(plan, { pr: true, repository: test.repository,
      git: args => { if (args[0] === 'push') { calls.push('push'); return '' }; return test.git(args) },
      validate: (base, event) => { checkpoint.equal(base, source); calls.push(event ? 'validate committed' : 'validate workspace') },
      gh: args => { calls.push('create PR'); checkpoint.equal(args[0], 'pr'); checkpoint.ok(args.includes('--body-file')); return 'https://github.example/pr/1' },
    })
    checkpoint.equal(url, 'https://github.example/pr/1')
    checkpoint.deepEqual(calls, ['validate workspace', 'validate committed', 'push', 'create PR'])
    checkpoint.equal(test.git(['branch', '--show-current']), `codex/refresh-component-versions-${source.slice(0, 12)}`)
    checkpoint.deepEqual(test.git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split('\n'), [versionsPath])
    checkpoint.deepEqual(JSON.parse(await readFile(join(test.repository, versionsPath), 'utf8')), plan.declarations)
    checkpoint.deepEqual((await readdir(dirname(join(test.repository, versionsPath)))).filter(file => file.endsWith('.tmp')), [])
    checkpoint.equal(test.git(['status', '--porcelain']), '')
  } finally { await test.cleanup() }
})

caseTest('version refresh retains a reviewable change when validation fails and refuses dirty or moved source checkouts', {
  category: 'harness', reason: 'A failed local gate must prevent commit/push; stale source and unrelated working changes must never be staged.',
}, async () => {
  const test = await fixture()
  try {
    const source = await test.change({ 'core.ts': 'new core' })
    const plan = await scanComponentVersions(source, initial, test.catalog, test.reader)
    await writeFile(join(test.repository, 'unrelated.txt'), 'keep me')
    await checkpoint.rejects(applyVersionRefresh(plan, { pr: true, repository: test.repository }), /clean source checkout/)
    await rm(join(test.repository, 'unrelated.txt'))
    await checkpoint.rejects(applyVersionRefresh({ ...plan, sourceCommit: test.baseline }, { pr: true, repository: test.repository }), /clean source checkout/)
    await checkpoint.rejects(applyVersionRefresh(plan, { pr: true, repository: test.repository, validate: () => { throw new Error('gate failed') } }), /gate failed/)
    checkpoint.equal(test.git(['rev-parse', 'HEAD']), source)
    checkpoint.equal(test.git(['diff', '--cached', '--name-only']), '')
    checkpoint.equal(JSON.parse(await readFile(join(test.repository, versionsPath), 'utf8')).components['client-core'], '1.0.1')
  } finally { await test.cleanup() }
})

caseTest('version refresh CLI serves help and rejects conflicting actions without repository access', {
  category: 'harness', reason: 'Exercises the public CLI argument boundary without contacting a registry or GitHub.',
}, async () => {
  const output: string[] = []
  await runVersionRefresh(['--help'], message => output.push(message))
  checkpoint.match(output[0]!, /Default: scan only/)
  await checkpoint.rejects(runVersionRefresh(['--write', '--pr']), /choose --write or --pr/)
  await checkpoint.rejects(runVersionRefresh(['--invalid']), /Unknown option/)
})

caseTest('version refresh CLI records an explicit failed operation for invalid registry configuration', {
  category: 'trace-contract', reason: 'Calls the actual CLI and real telemetry implementation; invalid configuration must retain a correlated failure lifecycle without network or Git writes.',
}, async () => {
  const records: TelemetryRecord[] = []
  await checkpoint.rejects(runVersionRefresh(['--registry', 'file:///invalid'], () => {},
    options => setupTelemetry({ ...options, record: record => { records.push(record) } })), /invalid explicit npm registry/)
  const span = assertTraceOperation(records, { name: 'release.versions.refresh', componentId: 'component-version-refresh', status: 'error' })
  checkpoint.ok(span.operationId)
})

caseTest('product version refresh advances only the end whose actual build inputs changed', {
  category: 'harness', reason: 'Uses real Git history and the existing input analyzer seam to verify independent client and server version ownership.',
}, async () => {
  const test = await fixture()
  try {
    const declarations = { ...structuredClone(initial), clientVersion: '2.0.0', serverVersion: '3.0.0' }
    const clientSource = await test.change({ 'core.ts': 'changed client' })
    const client = await scanComponentVersions(clientSource, declarations, test.catalog, test.reader)
    checkpoint.equal(client.declarations.clientVersion, '2.0.1')
    checkpoint.equal(client.declarations.serverVersion, '3.0.0')
    const bothSource = await test.change({ 'control.ts': 'changed server' })
    const both = await scanComponentVersions(bothSource, declarations, test.catalog, test.reader)
    checkpoint.equal(both.declarations.clientVersion, '2.0.1')
    checkpoint.equal(both.declarations.serverVersion, '3.0.1')
  } finally { await test.cleanup() }
})

caseTest('version refresh validates the complete target batch including unchanged unpublished providers', {
  category: 'harness', reason: 'Valid pending providers retain their declarations and join unified publication; incompatible authored or reused dependencies still reject the candidate.',
}, async () => {
  const test = await fixture()
  try {
    const incompatibleAuthored = await test.change({
      'core.ts': 'updated consumer',
      'business/domain/data-access/server-manifest.json': JSON.stringify({ id: 'data-access-server', dependencies: [{ componentId: 'control-host', range: '>=2.0.0 <3.0.0-0', host: 'service' }] }),
    })
    await checkpoint.rejects(scanComponentVersions(incompatibleAuthored, initial, test.catalog, test.reader), /data-access-server@1\.0\.0 requires control-host@>=2\.0\.0 <3\.0\.0-0/)
    await test.change({ 'business/domain/data-access/server-manifest.json': null })
    const reusedCatalog = structuredClone(test.catalog)
    reusedCatalog.releases['data-access-server']!['1.0.0'] = {
      ...reusedCatalog.releases['data-access-server']!['1.0.0']!,
      dependencies: [{ componentId: 'control-host', range: '>=1.1.0 <2.0.0-0', host: 'service' }],
    }
    const providerBump = await test.change({ 'control.ts': 'breaking provider update' })
    await checkpoint.rejects(scanComponentVersions(providerBump, initial, reusedCatalog, test.reader), /data-access-server@1\.0\.0 requires control-host@>=1\.1\.0 <2\.0\.0-0/)
    const pendingDeclarations = structuredClone(initial)
    pendingDeclarations.components['control-host'] = '1.1.0'
    const pendingSource = await test.change({ [versionsPath]: JSON.stringify(pendingDeclarations), 'control.ts': 'pending provider 1.1.0' })
    const dependentRefresh = await test.change({
      'data.ts': 'consumer now requires 1.1.0',
      'business/domain/data-access/server-manifest.json': JSON.stringify({ id: 'data-access-server', dependencies: [{ componentId: 'control-host', range: '>=1.1.0 <2.0.0-0', host: 'service' }] }),
    })
    const plan = await scanComponentVersions(dependentRefresh, pendingDeclarations, test.catalog, test.reader)
    const provider = plan.components.find(item => item.componentId === 'control-host')!
    checkpoint.equal(provider.status, 'pending')
    checkpoint.equal(provider.baselineCommit, pendingSource)
    checkpoint.equal(provider.from, '1.1.0'); checkpoint.equal(provider.to, '1.1.0')
    checkpoint.equal(plan.declarations.components['data-access-server'], '1.0.1')
    checkpoint.equal(test.catalog.releases['control-host']!['1.1.0'], undefined, 'planning cannot pretend the provider was published')
    const incompatiblePending = await test.change({
      'business/domain/data-access/server-manifest.json': JSON.stringify({ id: 'data-access-server', dependencies: [{ componentId: 'control-host', range: '>=1.2.0 <2.0.0-0', host: 'service' }] }),
    })
    await checkpoint.rejects(scanComponentVersions(incompatiblePending, pendingDeclarations, test.catalog, test.reader), /requires control-host@>=1\.2\.0/)
  } finally { await test.cleanup() }
})

caseTest('version refresh excludes unchanged projected inputs and unchanged release-components membership from changedFiles', {
  category: 'harness', reason: 'Projected config/lock files and unrelated release-components edits must not pollute PR changed-input attribution when their projected digest did not change.',
}, async () => {
  const test = await fixture()
  try {
    const baseline = await test.change({
      'package.json': '{"scripts":{"dev":"a"}}',
      'tsconfig.json': '{"exclude":["a"]}',
      'engineering/release/release-components.json': '{"components":{"client-core":{"buildInputs":["core.ts"]}}}',
    })
    for (const id of ids) test.catalog.releases[id]!['1.0.0'] = { componentId: id, version: '1.0.0', source: { ref: 'main', commit: baseline } }
    const source = await test.change({
      'core.ts': 'updated core',
      'package.json': '{"scripts":{"dev":"b"}}',
      'tsconfig.json': '{"exclude":["b"]}',
      'engineering/release/release-components.json': '{"components":{"client-core":{"buildInputs":["core.ts"]},"other":{"buildInputs":["o.ts"]}}}',
    })
    const plan = await scanComponentVersions(source, initial, test.catalog, {
      git: test.git,
      inputs: (commit, components) => Object.fromEntries(components.map(id => {
        const files = id === 'client-core'
          ? ['core.ts', 'package.json', 'tsconfig.json', 'engineering/release/release-components.json']
          : ['control.ts', 'package.json', 'tsconfig.json', 'engineering/release/release-components.json']
        const coreContent = test.git(['show', `${commit}:${id === 'client-core' ? 'core.ts' : 'control.ts'}`])
        return [id, {
          files,
          sha256: createHash('sha256').update(coreContent).digest('hex'),
          projectedDigests: { 'package.json': 'a'.repeat(64), 'tsconfig.json': 'b'.repeat(64) },
        }]
      })),
    })
    const core = plan.components.find(item => item.componentId === 'client-core')!
    checkpoint.equal(core.status, 'changed')
    checkpoint.deepEqual(core.changedFiles, ['core.ts'])
  } finally { await test.cleanup() }
})

caseTest('version refresh retains identical shared plugin outputs and bumps changed outputs', {
  category: 'harness', reason: 'Pinned commits verify fixed-version replay selection, pending versions, aggregate version decisions and incomplete evidence.',
}, async () => {
  const test = await fixture()
  try {
    const path = 'business/shared/project-contracts/contract.ts'
    const id = 'data-access-server'
    const baseline = await test.change({ [path]: 'public constant and type' })
    test.catalog.releases[id]!['1.0.0'] = { componentId: id, version: '1.0.0', source: { ref: 'main', commit: baseline } }
    const source = await test.change({ [path]: 'new type, same constant' })
    const declarations = { ...initial, clientVersion: '1.0.0', serverVersion: '1.0.0' }
    const inputs: typeof test.reader.inputs = (commit, components) => {
      const result = test.reader.inputs(commit, components)
      if (components.includes(id)) {
        const files = [path, 'data.ts']
        result[id] = { files, sha256: createHash('sha256').update(files.map(p => test.git(['show', `${commit}:${p}`])).join('\0')).digest('hex') }
      }
      return result
    }
    const reader = { ...test.reader, inputs, comparePluginOutputs: () => ({ [id]: true }) }
    const same = await scanComponentVersions(source, declarations, test.catalog, {
      ...reader, comparePluginOutputs(commit, items) {
        checkpoint.equal(commit, source)
        checkpoint.deepEqual(items, [{ componentId: id, version: '1.0.0', baselineCommit: baseline }])
        return { [id]: true }
      },
    })
    checkpoint.deepEqual(same.declarations, declarations)
    checkpoint.equal(same.components.find(item => item.componentId === id)?.identicalPluginOutput, true)
    checkpoint.ok(versionRefreshBody(same).includes(`data-access-server@1.0.0 — ${path}`))
    const changed = await scanComponentVersions(source, declarations, test.catalog, { ...reader, comparePluginOutputs: () => ({ [id]: false }) })
    checkpoint.equal(changed.declarations.components[id], '1.0.1')
    checkpoint.equal(changed.declarations.serverVersion, '1.0.1')
    checkpoint.equal(changed.delivery.to, '1.0.1')
    await checkpoint.rejects(scanComponentVersions(source, declarations, test.catalog, { ...reader, comparePluginOutputs: () => ({}) }), /incomplete/)
    const mixed = await test.change({ 'data.ts': 'own implementation changed' })
    const ownChange = await scanComponentVersions(mixed, declarations, test.catalog, { ...reader, comparePluginOutputs() { throw new Error('unexpected replay') } })
    checkpoint.equal(ownChange.declarations.components[id], '1.0.1')
    const pending = { ...declarations, components: { ...declarations.components, [id]: '1.1.0' } }
    const origin = await test.change({ [versionsPath]: JSON.stringify(pending) })
    const next = await test.change({ [path]: 'another type' })
    const kept = await scanComponentVersions(next, pending, test.catalog, { ...reader, comparePluginOutputs(_commit, items) {
      checkpoint.deepEqual(items, [{ componentId: id, version: '1.1.0', baselineCommit: origin }])
      return { [id]: true }
    } })
    checkpoint.equal(kept.components.find(item => item.componentId === id)?.status, 'pending')
    checkpoint.deepEqual(kept.declarations, pending)
  } finally { await test.cleanup() }
})

caseTest('version refresh replays plugins affected only by framework contracts or a mix of public inputs', {
  category: 'harness', reason: 'UI API additions can leave plugin bytes unchanged while other consumers, host components and implementation changes still require a bump.',
}, async () => {
  const test = await fixture()
  try {
    const ui = 'framework/client/ui/src/contracts/ui.ts'
    const state = 'framework/client/ui/src/contracts/ui-state.ts'
    const shared = 'business/shared/project-contracts/overview.ts'
    const host = 'framework/shared/plugin-contracts/plugin-context.ts'
    const implementation = 'framework/client/ui/src/extension-runtime.tsx'
    const inputs: Record<string, string[]> = {
      'account-access': [ui, state],
      'data-access': [ui, shared],
      'data-access-server': [host],
      'client-core': [ui],
      'team-groups': [ui, implementation],
    }
    const components = Object.fromEntries(Object.keys(inputs).map(id => [id, '1.0.0']))
    const declarations = { ...initial, components, clientVersion: '1.0.0', serverVersion: '1.0.0' }
    const source = await test.change(Object.fromEntries(Object.values(inputs).flat().map(path => [path, 'added API'])))
    for (const id of Object.keys(inputs)) {
      test.catalog.releases[id] = { '1.0.0': { componentId: id, version: '1.0.0', source: { ref: 'main', commit: test.baseline } } }
    }
    const plan = await scanComponentVersions(source, declarations, test.catalog, {
      git: test.git,
      inputs: (commit, ids) => Object.fromEntries(ids.map(id => [id, {
        files: commit === source ? inputs[id]! : [], sha256: createHash('sha256').update(commit).digest('hex'),
      }])),
      comparePluginOutputs(commit, items) {
        checkpoint.equal(commit, source)
        checkpoint.deepEqual(items, ['account-access', 'data-access', 'data-access-server'].map(componentId =>
          ({ componentId, version: '1.0.0', baselineCommit: test.baseline })))
        return { 'account-access': true, 'data-access': false, 'data-access-server': true }
      },
    })
    checkpoint.deepEqual(plan.components.filter(item => item.identicalPluginOutput).map(item => item.componentId), ['account-access', 'data-access-server'])
    checkpoint.deepEqual(plan.declarations.components, {
      'account-access': '1.0.0', 'data-access': '1.0.1', 'data-access-server': '1.0.0', 'client-core': '1.0.1', 'team-groups': '1.0.1',
    })
    checkpoint.equal(plan.declarations.serverVersion, '1.0.0')
    checkpoint.equal(plan.declarations.clientVersion, '1.0.1')
  } finally { await test.cleanup() }
})

caseTest('version refresh PR body excludes identicalPluginOutput noise from required verification and syncs Teams placeholder when quality options are provided', {
  category: 'harness',
  reason: 'Verifies VersionRefreshPlan-to-verification derivation, pure Markdown 4-section PR body, offline freshness disclosure, and online Teams DeliveryRelease + ReleaseReadiness placeholder sync.',
}, async () => {
  const test = await fixture()
  try {
    const source = await test.change({ 'data.ts': 'updated data access server' })
    const plan = await scanComponentVersions(source, initial, test.catalog, test.reader)
    plan.components[0] = { ...plan.components[0]!, status: 'same', changedFiles: ['shared.ts'], identicalPluginOutput: true }
    const offlineBody = versionRefreshBody(plan)
    checkpoint.equal(offlineBody.includes('platform-upgrade-lab'), false, 'identicalPluginOutput platform noise must not trigger platform acceptance')
    checkpoint.ok(offlineBody.includes('业务领域插件（domain）'))
    checkpoint.ok(offlineBody.includes('未连接质量服务，未做历史 Freshness 复用'))

    const syncedPayloads: Array<{ targetVersion: string; currentStage: string; readinessTarget: string }> = []
    let capturedBody = ''
    const url = await applyVersionRefresh(plan, {
      pr: true,
      repository: test.repository,
      git: args => {
        if (args[0] === 'push') return ''
        return test.git(args)
      },
      validate: () => {},
      gh: args => {
        const bodyIdx = args.indexOf('--body-file')
        if (bodyIdx >= 0) {
          capturedBody = execFileSync('cat', [args[bodyIdx + 1]!], { encoding: 'utf8' })
        }
        return 'https://github.example/org/repo/pull/999'
      },
      quality: {
        projectId: 'proj-1',
        sourceId: 'repository',
        prodBaselineCommit: test.baseline,
        prodBaselineLabel: '1.0.0',
        uiUrl: 'https://teams.example/projects/proj-1/quality',
        fetchRuns: async () => [],
        computeReadiness: async ({ fromCommit, fromLabel, runs, plan: refreshPlan }) => {
          const tiers = await loadComponentTiers()
          const result = evaluateVersionRefreshVerification({
            plan: refreshPlan,
            tiers,
            sourceId: 'repository',
            cumulative: {
              fromCommit,
              fromLabel,
              overallDiff: { changedFiles: [], changedComponents: [], unmappedSourceFiles: [], nonBusinessOnly: true },
              runs,
              changesSinceCommit: {},
              mainCommits: new Set([fromCommit, refreshPlan.sourceCommit]),
            },
          })
          return result.cumulativeReadiness!
        },
        sync: async ({ readiness, release }) => {
          syncedPayloads.push({
            targetVersion: release.targetVersion,
            currentStage: release.currentStage,
            readinessTarget: readiness.targetVersion,
          })
          checkpoint.equal(release.status, 'in_progress')
          checkpoint.ok(release.links.some(l => l.url === 'https://github.example/org/repo/pull/999'))
          checkpoint.equal(readiness.fromCommit, test.baseline)
          checkpoint.equal(readiness.toCommit, source)
        },
      },
    })
    checkpoint.equal(url, 'https://github.example/org/repo/pull/999')
    checkpoint.equal(syncedPayloads.length, 1)
    checkpoint.deepEqual(syncedPayloads[0], { targetVersion: '1.0.1', currentStage: '候选', readinessTarget: '1.0.1' })
    checkpoint.ok(capturedBody.includes('Teams Freshness 累计发版就绪统计'))
    checkpoint.ok(capturedBody.includes('https://teams.example/projects/proj-1/quality'))
    checkpoint.equal(capturedBody.includes('未连接质量服务'), false)
  } finally { await test.cleanup() }
})

caseTest('version refresh PR body hoists shared build inputs and stays within GitHub PR body limit on full-fleet refreshes', {
  category: 'harness',
  reason: 'Prevents gh pr create from failing when shared base changes touch all components and expanded changedFiles would exceed GitHub 65536-char limit.',
}, async () => {
  const tiers = await loadComponentTiers()
  const allComponentIds = Object.keys(tiers.components)
  const sharedFiles = Array.from({ length: 16 }, (_, index) => `framework/shared/plugin-contracts/shared-contract-${String(index).padStart(2, '0')}.ts`)
  const components = allComponentIds.map((componentId, idx) => {
    const ownFiles = idx % 3 === 0
      ? []
      : Array.from({ length: 80 }, (_, fileIdx) => `business/components/${componentId}/src/module-${String(fileIdx).padStart(3, '0')}.ts`)
    return {
      componentId,
      from: '1.0.0',
      to: '1.0.1',
      status: 'changed' as const,
      baselineCommit: 'a'.repeat(40),
      changedFiles: [...sharedFiles, ...ownFiles],
    }
  })
  const plan = {
    sourceCommit: 'b'.repeat(40),
    catalogRevision: 'c'.repeat(64),
    declarations: {
      schemaVersion: 1 as const,
      deliveryVersion: '1.1.80',
      clientVersion: '1.1.72',
      serverVersion: '1.1.76',
      components: Object.fromEntries(allComponentIds.map(id => [id, '1.0.1'])),
    },
    components,
    assembly: [{ componentId: 'bootstrap', changedFiles: ['engineering/release/build/package.ts'] }],
    delivery: { from: '1.1.79', to: '1.1.80' },
  }
  const body = versionRefreshBody(plan)
  checkpoint.ok(body.length <= 60_000, `expected body <= 60000 chars, got ${body.length}`)
  checkpoint.ok(body.includes('## 关联任务'))
  checkpoint.ok(body.includes('## 业务变更摘要'))
  checkpoint.ok(body.includes('## 变更说明'))
  checkpoint.ok(body.includes('## 开发调测说明'))
  checkpoint.ok(body.includes('### 共享构建输入变化（影响 ≥10 个组件，共 16 个文件）'))
  checkpoint.ok(body.includes('其余 4 个共享输入文件已省略'))
  checkpoint.ok(body.includes('仅共享构建输入变化（16 个文件）'))
  checkpoint.ok(body.includes('等 80 个文件（另含 16 个共享输入）'))
  const repeatedSharedCount = body.split('shared-contract-00.ts').length - 1
  checkpoint.equal(repeatedSharedCount, 1)
})
