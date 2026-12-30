// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { resolveAgyConfigRoot } from '../../../domain/agent-adapter-agy/src/client/runtime.js'
import { nativeHookTools } from '../../../foundation/hook-management/src/contract.js'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { staticAdapterComponentId, staticAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/static-descriptors'

caseTest('retiring Gemini CLI removes discovery and hooks without changing AGY or existing user files', {
  category: 'unit', reason: 'The retired adapter must not be loaded for discovery or direct routing, and the shared AGY parent directory belongs to the user.',
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'retired-cli-'))
  try {
    const userRoot = join(home, '.gemini')
    const agyRoot = join(userRoot, 'antigravity-cli')
    await mkdir(agyRoot, { recursive: true })
    const oldSettings = join(userRoot, 'settings.json')
    const oldSession = join(userRoot, 'history.jsonl')
    await writeFile(oldSettings, '{"theme":"dark"}')
    await writeFile(oldSession, '{"id":"historical"}\n')
    const management = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
    const requiredAdapters: string[] = management.dependencies.map((item: { componentId: string }) => item.componentId).filter((id: string) => id.startsWith('agent-adapter-'))
    assert.deepEqual(requiredAdapters, [])
    const { readdir } = await import('node:fs/promises')
    const domainDirs = await readdir(new URL('../../../domain/', import.meta.url))
    const adapters = domainDirs.filter(id => id.startsWith('agent-adapter-'))
    assert.equal(adapters.includes('agent-adapter-gemini'), false)
    assert.equal(adapters.includes('agent-adapter-agy'), true)
    assert.equal(staticAdapterComponentId('gemini'), undefined)
    assert.equal(staticAdapterDescription('agent-adapter-gemini'), undefined)
    assert.equal(new Set<string>(nativeHookTools).has('gemini'), false)
    const registry = new AgentAdapterRegistry(adapters, { componentIdForAdapter: staticAdapterComponentId, getStaticDescriptor: staticAdapterDescription })
    const call = async () => { throw new Error('unexpected adapter IPC') }
    await assert.rejects(registry.resolve(call, 'gemini'), /not registered/)
    assert.equal((await registry.resolve(call, 'agy')).sessionCapabilities?.capture, true)
    assert.equal(resolveAgyConfigRoot({ HOME: home, USERPROFILE: home }), agyRoot)
    assert.equal(await readFile(oldSettings, 'utf8'), '{"theme":"dark"}')
    assert.equal(await readFile(oldSession, 'utf8'), '{"id":"historical"}\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
