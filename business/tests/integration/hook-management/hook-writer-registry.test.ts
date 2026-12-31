// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { checkedHookWriterEntries, checkedHookWriterEntriesRequest, checkedHookWriterPatch, checkedHookWriterReading, checkedHookWriterTarget, checkedHookWriterTargets, type HookWriterDescription, type HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import { HookWriterRegistry, remoteHookWriter, type HookWriter } from '../../../foundation/hook-management/src/client/native/hook-writer-registry.js'
import { builtInWriters } from '../../../foundation/hook-management/src/client/native/writers.js'
import { compositeIcodeWriter } from '../../../foundation/hook-management/src/client/native/declared-icode.js'
import { bindingTarget, toNativeView } from '../../../foundation/hook-management/src/client/native/targets.js'
import { createChrysHookWriter, selectedChrysHookBinding, type ChrysHookBinding } from '../../../domain/agent-adapter-icode/src/client/hook-writer.js'
import type { NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'

const description = (tool: string): HookWriterDescription => ({
  tool, label: tool, uiBundleId: 'fixture',
  capabilities: { list: true, register: false, update: false, setEnabled: false, remove: false, kinds: ['x'], events: [], payload: 'fixture payload' },
})
const writerTarget = (tool: string): HookWriterTarget => ({ tool, kind: 'x', label: tool, version: '1.0.0', writable: false, binding: {} })
const stubWriter = (tool: string): HookWriter => ({
  describe: async () => description(tool),
  targets: async () => [writerTarget(tool)],
  read: async () => ({ path: `/fixture/${tool}`, entries: [] }),
  patch: async () => 'stub',
  entries: async () => ({ entries: [] }),
})
const chrysRemoteWriter = (probe: () => Promise<ChrysHookBinding | undefined>): HookWriter => {
  const provider = createChrysHookWriter(probe)
  return remoteHookWriter(async (componentId: string, input: unknown) => {
    if (componentId !== 'agent-adapter-icode') throw new Error(`unexpected component ${componentId}`)
    return await provider.call(input as Record<string, unknown>)
  }, 'agent-adapter-icode')
}

caseTest('HookWriterRegistry lists, resolves and aggregates targets across writers', { category: 'unit', reason: 'The unified registry is the discovery boundary; every lookup re-reads the current description instead of caching a stale worker.' }, async () => {
  const first = stubWriter('alpha'), second = stubWriter('beta')
  const registry = new HookWriterRegistry([first, second])
  assert.deepEqual((await registry.list()).map(item => item.tool), ['alpha', 'beta'])
  assert.equal(await registry.resolve('beta'), second)
  assert.equal(await registry.resolve('missing'), undefined)
  assert.deepEqual((await registry.targets()).map(item => item.tool), ['alpha', 'beta'])

  const duplicateRegistry = new HookWriterRegistry([stubWriter('git'), stubWriter('git')])
  await assert.rejects(duplicateRegistry.resolve('git'), /Multiple active Hook writers claim tool "git"/)
  await assert.rejects(duplicateRegistry.list(), /Multiple active Hook writers claim tool "git"/)
})

caseTest('HookWriterRegistry discovers every writer concurrently and keeps per-writer failures isolated', {
  category: 'unit', reason: 'Hook target discovery probes independent tools, some of which spawn a CLI; a serial loop makes the settings page wait for the sum of every probe. Discovery must stay concurrent and keep each writer failure attributed while preserving the declared writer order.',
}, async () => {
  let started = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const slow = (tool: string, fail = false): HookWriter => ({
    ...stubWriter(tool),
    targets: async () => {
      started += 1
      if (started === 3) release()
      await gate
      if (fail) throw new Error(`${tool} offline`)
      return [writerTarget(tool)]
    },
  })
  const registry = new HookWriterRegistry([slow('alpha'), slow('beta', true), slow('gamma')])
  const result = await registry.targetsWithDiagnostics()
  assert.deepEqual(result.targets.map(item => item.tool), ['alpha', 'gamma'])
  assert.deepEqual(result.failures, [{ tool: 'beta', message: 'beta offline' }])
})

caseTest('remoteHookWriter validates every response and forwards pure data requests', { category: 'unit', reason: 'A peer writer never crosses a worker boundary; requests are data and responses are checked before they reach the ledger.' }, async () => {
  const bridge = writerTarget('bridge')
  const seen: Array<{ componentId: string; input: Record<string, unknown> }> = []
  const respond = async (componentId: string, input: unknown): Promise<unknown> => {
    const request = input as Record<string, unknown>
    seen.push({ componentId, input: request })
    if (request.action === 'hook-writer.describe') return { ...description('bridge'), uiBundleId: componentId }
    if (request.action === 'hook-writer.targets') return { targets: [bridge] }
    if (request.action === 'hook-writer.read') return { path: '/bridge/hooks.yaml', content: 'version: 1\nhooks: []\n', entries: [] }
    if (request.action === 'hook-writer.patch') return { content: 'patched content' }
    if (request.action === 'hook-writer.enabled') return { definition: { ...(request.definition as Record<string, unknown>), enabled: request.enabled } }
    if (request.action === 'hook-writer.entries') return { entries: [] }
    throw new Error(`unexpected action ${String(request.action)}`)
  }
  const writer = remoteHookWriter(respond, 'hook-writer-bridge')
  assert.equal((await writer.describe()).tool, 'bridge')
  assert.deepEqual(await writer.targets(), [bridge])
  assert.equal((await writer.read(bridge)).path, '/bridge/hooks.yaml')
  assert.equal(await writer.patch({ target: bridge, content: 'version: 1\nhooks: []\n', id: 'teams.owner.reg', definition: { event: 'session_start' } }), 'patched content')
  assert.equal((await writer.enabled!({ event: 'session_start' }, false)).enabled, false)
  assert.deepEqual(await writer.entries({ target: bridge, content: 'version: 1\nhooks: []\n' }), { entries: [] })
  assert.deepEqual(seen.map(item => item.input.action), ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries'])
  assert.ok(seen.every(item => item.componentId === 'hook-writer-bridge'))
  assert.deepEqual(seen[2]!.input, { action: 'hook-writer.read', target: bridge })
  assert.deepEqual(seen[3]!.input, { action: 'hook-writer.patch', target: bridge, content: 'version: 1\nhooks: []\n', id: 'teams.owner.reg', definition: { event: 'session_start' } })
  assert.deepEqual(seen[5]!.input, { action: 'hook-writer.entries', target: bridge, content: 'version: 1\nhooks: []\n' })

  const forged = remoteHookWriter(async () => ({ ...description('bridge'), uiBundleId: 'hook-writer-other' }), 'hook-writer-bridge')
  await assert.rejects(forged.describe(), /Invalid Hook writer bundle/)
  const widened = remoteHookWriter(async () => ({ ...description('bridge'), uiBundleId: 'hook-writer-bridge', owner: 'forged' }), 'hook-writer-bridge')
  await assert.rejects(widened.describe(), /Invalid Hook writer description/)
  const badTargets = remoteHookWriter(async () => ({ targets: [{ ...bridge, binding: { 'bad key': 7 } }] }), 'hook-writer-bridge')
  await assert.rejects(badTargets.targets(), /target binding/)
  const badReading = remoteHookWriter(async () => ({ path: '/x', entries: [{ id: 'i' }] }), 'hook-writer-bridge')
  await assert.rejects(badReading.read(bridge), /entries/)
  const badEntries = remoteHookWriter(async () => ({ entries: [{ id: 7 }] }), 'hook-writer-bridge')
  await assert.rejects(badEntries.entries({ target: bridge, content: '' }), /entries/)

  assert.throws(() => checkedHookWriterTarget({ ...bridge, writable: 'yes' }), /writability/)
  assert.throws(() => checkedHookWriterReading({ path: '/x', content: 'a\0b', entries: [] }), /content/)
  assert.throws(() => checkedHookWriterPatch({ target: bridge, id: 'i', definition: 'x' }), /definition/)
  assert.deepEqual(checkedHookWriterTargets({ targets: [bridge] }), [bridge])
  assert.deepEqual(checkedHookWriterEntriesRequest({ target: bridge, content: '' }), { target: bridge, content: '' })
  assert.throws(() => checkedHookWriterEntriesRequest({ target: bridge, content: 7 }), /content/)
  assert.deepEqual(checkedHookWriterEntries({ entries: [] }), { entries: [] })
})

caseTest('built-in writers expose the current read-only per-tool behaviour through the unified interface', { category: 'unit', reason: 'The built-in codex/opencode/pi providers must answer discovery and native reads exactly as the previous per-tool switch did; iCode is a remote provider.' }, async () => {
  const writers = builtInWriters()
  const tools = await Promise.all(writers.map(async writer => (await writer.describe()).tool))
  assert.deepEqual(tools, ['codex', 'opencode', 'pi', 'dsh', 'claude-code', 'agy'])
  const byTool = Object.fromEntries(await Promise.all(writers.map(async writer => [(await writer.describe()).tool, writer] as const)))

  assert.equal((await byTool.opencode!.describe()).capabilities.list, true)
  assert.equal((await byTool.opencode!.describe()).capabilities.register, false)
  assert.equal((await byTool.pi!.describe()).capabilities.register, false)
  assert.equal((await byTool.dsh!.describe()).capabilities.list, true)
  assert.equal((await byTool.dsh!.describe()).capabilities.register, false)
  assert.equal((await byTool['claude-code']!.describe()).capabilities.list, true)
  assert.equal((await byTool['claude-code']!.describe()).capabilities.register, false)
  assert.equal((await byTool.agy!.describe()).capabilities.list, true)
  assert.equal((await byTool.agy!.describe()).capabilities.register, false)
  const supported = { ...writerTarget('codex'), version: '0.160.1' }, alsoVerified = { ...writerTarget('codex'), version: '0.155.1' }, unsupported = { ...writerTarget('codex'), version: '0.150.0' }
  assert.equal((await byTool.codex!.describe(supported)).capabilities.list, true)
  assert.equal((await byTool.codex!.describe(alsoVerified)).capabilities.list, true)
  assert.equal((await byTool.codex!.describe(unsupported)).capabilities.list, false)
  assert.ok((await byTool.codex!.describe(unsupported)).capabilities.reason)
  assert.equal((await byTool.codex!.describe()).capabilities.list, false)
  await assert.rejects(byTool.codex!.entries({ target: supported, content: '[]' }))
  await assert.rejects(byTool.opencode!.entries({ target: writerTarget('opencode'), content: '' }))

  const root = await mkdtemp(join(tmpdir(), 'teams-hook-writers-'))
  try {
    const codexRoot = join(root, 'codex'); await mkdir(codexRoot)
    await writeFile(join(codexRoot, 'hooks.json'), JSON.stringify([{ key: 'k', eventName: 'SessionStart', handlerType: 'command', command: 'echo fixture' }]))
    const codexReading = await byTool.codex!.read(bindingTarget({ tool: 'codex', entry: '/e', target: '/t', configRoot: codexRoot, version: '0.160.1' }))
    assert.equal(codexReading.path, join(codexRoot, 'hooks.json')); assert.deepEqual(codexReading.diagnostics, [])
    assert.equal((codexReading.entries[0]!.definition as { event: string }).event, 'SessionStart')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the composite iCode writer serves probed bindings through the adapter and a declared root locally', { category: 'unit', reason: 'The iCode registry slot is one composite: probed bindings forward to the adapter and a declared configuration root is served by hook-management itself; the tool id stays chrys end to end (the ownership ledger scopes by tool, so a rename would orphan existing ledgers), the adapter keeps its read and write fences and the declared root keeps the shared file semantics.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-icode-composite-'))
  try {
    const entry = join(root, 'icode'); await writeFile(entry, 'fixture installation')
    const target: NativeHookTarget = { tool: 'chrys', entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const binding: ChrysHookBinding = { entry, target: target.target, configRoot: root, version: '0.28.0' }
    await mkdir(join(root, 'hooks')); await writeFile(join(root, 'hooks/hooks.yaml'), '# keep\nversion: 1\nhooks: []\n')
    const dataDir = join(root, 'manager-data'); await mkdir(dataDir)
    const writer = compositeIcodeWriter(chrysRemoteWriter(async () => binding), dataDir)
    const registry = new HookWriterRegistry([writer])

    assert.deepEqual(selectedChrysHookBinding({ discovery: { selected: entry, installations: [{ entry, target: target.target, version: '0.28.0', paths: { config: { path: root, confidence: 'verified' } } }] } }), binding)
    assert.equal(selectedChrysHookBinding({ discovery: { selected: entry, installations: [{ entry, target: target.target, version: '0.28.0', paths: { config: { path: root, confidence: 'unverified' } } }] } }), undefined)

    const found = (await registry.list())[0]!
    assert.equal(found.tool, 'chrys'); assert.equal(found.uiBundleId, 'agent-adapter-icode'); assert.equal(found.capabilities.register, true)
    assert.ok(found.capabilities.events.length > 0); assert.deepEqual(found.capabilities.kinds, ['hooks.yaml', 'hooks.yml', 'hooks.json'])
    assert.equal(await registry.resolve('chrys'), writer)

    const writable = bindingTarget(target)
    const targets = await writer.targets()
    assert.deepEqual(targets, [{ tool: 'chrys', kind: 'hooks.yaml', label: 'iCode', version: '0.28.0', writable: true, binding: { entry, target: target.target, configRoot: root } }])
    assert.deepEqual(toNativeView(targets[0]!), { target: { tool: 'chrys', entry, target: target.target, configRoot: root, version: '0.28.0' }, label: 'iCode', writable: true, key: 'hooks.yaml' })
    assert.deepEqual((await registry.targets()).map(item => item.tool), ['chrys'])

    const reading = await writer.read(writable)
    assert.equal(reading.path, join(root, 'hooks/hooks.yaml')); assert.deepEqual(reading.entries, [])
    const patched = await writer.patch({ target: writable, content: reading.content, id: 'teams.fixture.reg', definition: { event: 'session_start', run: { type: 'command', argv: ['echo', 'fixture'] } } })
    assert.ok(patched.includes('teams.fixture.reg')); assert.ok(patched.includes('# keep'))
    const parsed = await writer.entries({ target: writable, content: patched })
    assert.deepEqual(parsed.entries.map(item => item.id), ['teams.fixture.reg'])
    assert.equal((await writer.enabled!({ event: 'session_start' }, false)).enabled, false)
    await assert.rejects(writer.read(bindingTarget({ tool: 'chrys', entry, target: target.target, configRoot: join(root, 'forged'), version: '0.28.0' })), /configuration root is unavailable/)
    await assert.rejects(compositeIcodeWriter(chrysRemoteWriter(async () => ({ ...binding, entry: join(root, 'other') })), dataDir).patch({ target: writable, content: reading.content, id: 'teams.fixture.reg', definition: { event: 'session_start', run: { type: 'command', argv: ['echo', 'fixture'] } } }), /inspect the selected installation again/)

    const declaredRoot = join(root, 'declared-config')
    await mkdir(join(declaredRoot, 'hooks'), { recursive: true })
    await writeFile(join(declaredRoot, 'hooks/hooks.yaml'), '# user\nversion: 1\nhooks:\n  - id: user-hook\n    event: session_start\n    run: {type: command, argv: [echo, user]}\n')
    await writeFile(join(dataDir, 'declared-icode.json'), JSON.stringify({ configRoot: declaredRoot, declaredAt: '2026-10-20T00:00:00.000Z' }))
    const declared: NativeHookTarget = { tool: 'chrys', entry: declaredRoot, target: declaredRoot, configRoot: declaredRoot, version: 'declared' }
    const declaredWritable = bindingTarget(declared)
    const withDeclaration = await writer.targets()
    assert.equal(withDeclaration.length, 2)
    assert.equal(withDeclaration[0]!.version, '0.28.0', '探测绑定在前（消费方取第一个 iCode 目标时优先验证安装）')
    assert.deepEqual(withDeclaration[1], { tool: 'chrys', kind: 'hooks', label: 'iCode', version: 'declared', writable: true, binding: { entry: declaredRoot, target: declaredRoot, configRoot: declaredRoot } })
    assert.equal((await writer.describe(declaredWritable)).uiBundleId, 'agent-adapter-icode', '声明根的描述经由 agent-adapter-icode 提供')
    const declaredReading = await writer.read(declaredWritable)
    assert.equal(declaredReading.path, join(declaredRoot, 'hooks/hooks.yaml'))
    assert.deepEqual(declaredReading.entries.map(item => item.id), ['user-hook'])
    const declaredPatched = await writer.patch({ target: declaredWritable, content: declaredReading.content, id: 'teams.fixture.declared', definition: { event: 'session_start', run: { type: 'command', argv: ['echo', 'declared'] } } })
    assert.ok(declaredPatched.includes('teams.fixture.declared')); assert.ok(declaredPatched.includes('user-hook'))
    await assert.rejects(writer.read(bindingTarget({ tool: 'chrys', entry: join(root, 'gone'), target: join(root, 'gone'), configRoot: join(root, 'gone'), version: 'declared' })), /configuration root is unavailable/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
