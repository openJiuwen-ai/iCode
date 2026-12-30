// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { migrateAgentManagement } from '../../../foundation/agent-management/src/client/migration.js'
import { migrateChrysAdapter } from '../../../domain/agent-adapter-icode/src/client/migration.js'
import { fileAgentToolStateStore } from '../../../foundation/agent-management/src/client/provider-state.js'
import { AgentInstanceStore } from '../../../foundation/agent-management/src/client/instances.js'
import { pluginStateErrorCode } from '../../../../framework/shared/plugin-contracts/plugins.js'

caseTest('The renamed adapter data directory is adopted by the adapter itself and the migration is idempotent', { category: 'unit', reason: 'The adapter plugin id changed agent-adapter-chrys -> agent-adapter-icode and the host derives each plugin data directory from its manifest id, so the adapter (a provider that starts before its consumers) adopts the predecessor state into its own directory with copy semantics: an upgrading deployment keeps its recorded iCode selection, a partially completed run is completed rather than rejected, and a fresh installation without predecessor state is untouched.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-adapter-rename-'))
  const plugins = join(root, 'plugins'), legacy = join(plugins, 'agent-adapter-chrys', 'data'), adapter = join(plugins, 'agent-adapter-icode', 'data')
  try {
    await migrateChrysAdapter(join(plugins, 'agent-adapter-icode', 'data'))
    assert.equal(await readFile(join(adapter, 'adapter-migration-v2.json'), 'utf8'), '{"schemaVersion":2}')
    assert.equal(await stat(join(adapter, 'selected-chrys.json')).then(() => true, () => false), false, 'a fresh deployment does not adopt a nonexistent selection')

    await rm(adapter, { recursive: true, force: true })
    await mkdir(join(legacy, 'operations'), { recursive: true })
    await mkdir(join(legacy, 'managed-runtimes'), { recursive: true })
    await mkdir(join(legacy, 'session-terminals'), { recursive: true })
    await writeFile(join(legacy, 'selected-chrys.json'), '{"entry":"/test/chrys"}')
    await writeFile(join(legacy, 'install-target.json'), '{"entry":"/test/chrys"}')
    await writeFile(join(legacy, 'operations/history.json'), '{"original":"retained"}')
    await writeFile(join(legacy, 'managed-runtimes', 'binding.json'), '{"schemaVersion":1}')
    await writeFile(join(legacy, 'session-terminals', 'session.json'), '{"sessionId":"s"}')
    await migrateChrysAdapter(adapter)
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), '{"entry":"/test/chrys"}')
    assert.equal(await readFile(join(adapter, 'install-target.json'), 'utf8'), '{"entry":"/test/chrys"}')
    assert.equal(await readFile(join(adapter, 'operations/history.json'), 'utf8'), '{"original":"retained"}')
    assert.equal(await readFile(join(adapter, 'managed-runtimes', 'binding.json'), 'utf8'), '{"schemaVersion":1}')
    assert.equal(await readFile(join(adapter, 'session-terminals', 'session.json'), 'utf8'), '{"sessionId":"s"}')

    await rm(adapter, { recursive: true, force: true })
    await mkdir(adapter, { recursive: true })
    await mkdir(join(adapter, 'operations'), { recursive: true })
    await writeFile(join(adapter, 'operations/history.json'), '{"original":"retained"}')
    await migrateChrysAdapter(adapter)
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), '{"entry":"/test/chrys"}')
    assert.equal(await readFile(join(adapter, 'operations/history.json'), 'utf8'), '{"original":"retained"}')

    await migrateChrysAdapter(adapter)
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), '{"entry":"/test/chrys"}')
    assert.equal(await readFile(join(legacy, 'selected-chrys.json'), 'utf8'), '{"entry":"/test/chrys"}')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Agent adapter migration preserves installation identity, preferences and originals across restart', { category: 'unit', reason: 'Runs the explicit old-owner schema migration on real files and verifies idempotence and retained recovery originals.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-adapter-migration-'))
  const old = join(root, 'plugins/agent-tool-management/data'), chrys = join(root, 'plugins/chrys-runtime/data'), next = join(root, 'plugins/agent-management/data'), adapter = join(root, 'plugins/agent-adapter-icode/data')
  try {
    await mkdir(old, { recursive: true }); await mkdir(join(chrys, 'operations'), { recursive: true })
    const record = { id: '11111111-1111-4111-8111-111111111111', kind: 'cli', entry: '/test/codex', target: '/test/codex', configRoot: '/test/home', version: '0.155.1', checkedAt: new Date().toISOString(), status: 'ready' }
    await writeFile(join(old, 'codex-installations.json'), JSON.stringify([record])); await writeFile(join(old, 'provider-state.json'), '{"disabled":["pi"]}')
    await writeFile(join(chrys, 'selected-chrys.json'), '{"entry":"/test/chrys"}'); await writeFile(join(chrys, 'terminal-preference.json'), '{"terminal":"ghostty"}'); await writeFile(join(chrys, 'operations/history.json'), '{"original":"retained"}')
    await migrateAgentManagement(next); await migrateChrysAdapter(adapter)
    assert.deepEqual(await new AgentInstanceStore(next).list(), [{ adapterId: 'codex', installation: record }]); assert.deepEqual(await fileAgentToolStateStore(next).read('pi'), { removed: [], legacyRemoved: true, attached: [] })
    assert.equal(await readFile(join(next, 'terminal-preference.json'), 'utf8'), '{"terminal":"ghostty"}')
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), '{"entry":"/test/chrys"}')
    assert.equal(await readFile(join(adapter, 'operations/history.json'), 'utf8'), '{"original":"retained"}')
    await fileAgentToolStateStore(next).setAttached('pi', 'pi', true); await migrateAgentManagement(next); await migrateChrysAdapter(adapter)
    assert.deepEqual(await fileAgentToolStateStore(next).read('pi'), { removed: [], legacyRemoved: true, attached: ['pi'] }); assert.deepEqual(JSON.parse(await readFile(join(old, 'codex-installations.json'), 'utf8')), [record])
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('Migration does not conceal corrupt instance records or overwrite an existing new record', { category: 'unit', reason: 'Malformed durable identity rejects migration rather than guessing an empty installation list or rewriting recovery data; the rejection carries the host state code so an optional plugin cannot be isolated around it.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-corrupt-migration-')), old = join(root, 'plugins/agent-tool-management/data'), next = join(root, 'plugins/agent-management/data'), adapter = join(root, 'plugins/agent-adapter-chrys/data')
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, 'codex-installations.json'), '{bad')
    await assert.rejects(migrateAgentManagement(next), (reason: unknown) => /JSON|property|Unexpected/i.test(String(reason)) && (reason as { code?: unknown })?.code === pluginStateErrorCode)
    assert.equal(await readFile(join(old, 'codex-installations.json'), 'utf8'), '{bad')
    await assert.rejects(readFile(join(next, 'adapter-migration-v2.json')), { code: 'ENOENT' })

    await mkdir(adapter, { recursive: true })
    await writeFile(join(adapter, 'adapter-migration-v2.json'), '{"schemaVersion":1}')
    await assert.rejects(migrateChrysAdapter(adapter), (reason: unknown) => (reason as { code?: unknown })?.code === pluginStateErrorCode && /migration marker/.test(String(reason)))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Legacy selected-chrys.json migrates read-only into provider-state and initial work-default once without modifying the legacy file', {
  category: 'unit',
  reason: 'Upgrading users keep their previously selected iCode instance attached in provider-state.json and set as initial work-default.json without overwriting an existing work-default or deleting/mutating selected-chrys.json.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-multi-migration-'))
  const next = join(root, 'plugins/agent-management/data')
  const adapter = join(root, 'plugins/agent-adapter-icode/data')
  try {
    await mkdir(adapter, { recursive: true })
    const legacyContent = JSON.stringify({ entry: '/Users/dev/.local/bin/icode' })
    await writeFile(join(adapter, 'selected-chrys.json'), legacyContent)

    await migrateAgentManagement(next)
    assert.deepEqual(await fileAgentToolStateStore(next).read('chrys'), {
      removed: [],
      legacyRemoved: false,
      attached: ['/Users/dev/.local/bin/icode'],
    })
    assert.deepEqual(JSON.parse(await readFile(join(next, 'work-default.json'), 'utf8')), {
      schemaVersion: 1,
      owner: { adapterId: 'chrys', instanceId: '/Users/dev/.local/bin/icode', environment: 'local' },
    })
    assert.equal(await readFile(join(next, 'icode-multi-instance-migration-v1.json'), 'utf8'), '{"schemaVersion":1}')
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), legacyContent)

    await fileAgentToolStateStore(next).setAttached('chrys', '/Users/dev/.local/bin/icode', false)
    await writeFile(join(next, 'work-default.json'), JSON.stringify({ schemaVersion: 1, owner: { adapterId: 'codex', instanceId: 'codex-1', environment: 'local' } }))
    await migrateAgentManagement(next)
    assert.deepEqual(await fileAgentToolStateStore(next).read('chrys'), {
      removed: ['/Users/dev/.local/bin/icode'],
      legacyRemoved: false,
      attached: [],
    })
    assert.deepEqual(JSON.parse(await readFile(join(next, 'work-default.json'), 'utf8')).owner, {
      adapterId: 'codex',
      instanceId: 'codex-1',
      environment: 'local',
    })
    assert.equal(await readFile(join(adapter, 'selected-chrys.json'), 'utf8'), legacyContent)

    const root2 = await mkdtemp(join(tmpdir(), 'teams-icode-multi-existing-default-'))
    try {
      const next2 = join(root2, 'plugins/agent-management/data')
      const adapter2 = join(root2, 'plugins/agent-adapter-icode/data')
      await mkdir(next2, { recursive: true })
      await mkdir(adapter2, { recursive: true })
      await writeFile(join(adapter2, 'selected-chrys.json'), legacyContent)
      await writeFile(join(next2, 'work-default.json'), JSON.stringify({ schemaVersion: 1, owner: { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' } }))
      await migrateAgentManagement(next2)
      assert.deepEqual(await fileAgentToolStateStore(next2).read('chrys'), {
        removed: [],
        legacyRemoved: false,
        attached: ['/Users/dev/.local/bin/icode'],
      })
      assert.deepEqual(JSON.parse(await readFile(join(next2, 'work-default.json'), 'utf8')).owner, {
        adapterId: 'claude-code',
        instanceId: 'claude-code',
        environment: 'local',
      })
    } finally { await rm(root2, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }
})
