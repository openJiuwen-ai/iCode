// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MarketSource } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { v1UpgradeFixture } from './v1-upgrade-fixture.js'
import { inspectUpgrade, applyUpgrade, recoverUpgrade } from '../../../../.agents/skills/teams-resource-upgrade/scripts/upgrade.mjs'

export async function legacyLibraryFixture(state: 'v1' | 'pending' | 'resources-first' | 'management-first', activeMarkets: readonly MarketSource[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-library-consumers-'))
  try {
    const fixture = await v1UpgradeFixture(root, true)
    if (state === 'pending') {
      const plan = await inspectUpgrade(fixture.data)
      let interrupted = false
      try {
        await applyUpgrade(fixture.data, plan.planKey, { stopped: true, afterWrite(path: string) {
          if (path === join(fixture.data, 'configuration-resources.json')) { interrupted = true; throw new Error('Injected interruption after v2 catalog commit') }
        } })
        throw new Error('Upgrade interruption did not occur')
      } catch (error) { if (!interrupted) throw error }
    }
    const automatic = state === 'resources-first' || state === 'management-first'
    if (automatic) {
      const plan = await inspectUpgrade(fixture.data)
      await applyUpgrade(fixture.data, plan.planKey, { stopped: true })
      for (const dir of [fixture.data, fixture.manager]) await rm(join(dir, 'resource-writer.json'))
    }
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: resourceProvider } = await import('../../../domain/agent-resources/src/client/index.js')
    const { default: managementProvider } = await import('../../../foundation/agent-management/src/client/index.js')
    interface Service { call(input: unknown, peer?: (id: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<any> }
    const services = new Map<string, Service>()
    const ctx = { provide(id: string, value: Service) { services.set(id, value) }, effect() {}, observe: {
      run(_name: string, _attributes: unknown, run: (operation: { result(): void }) => unknown) { return run({ result() {} }) }, event() {},
    } } as unknown as Context
    let peers = 0
    const call = async (id: string, input: unknown): Promise<unknown> => {
      peers++
      if (!automatic || services.has(id)) throw new Error('Unexpected live Agent/cloud call')
      if (id === 'agent-management') await startManagement()
      else if (id === 'agent-resources') await startResources()
      else throw new Error('Unexpected peer')
      return services.get(id)!.call(input, call, { componentId: id === 'agent-resources' ? 'agent-management' : 'agent-resources' })
    }
    const installed = JSON.parse(await readFile(new URL('../../../domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
    const management = JSON.parse(await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')).client
    let resourceCapabilities: string[] | undefined = installed.capabilities
    const components = { getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: false, components: [
      { id: installed.id, type: 'feature' as const, version: installed.version, active: services.has(installed.id), capabilities: resourceCapabilities },
      { id: management.id, type: 'feature' as const, version: management.version, active: services.has(management.id), capabilities: management.capabilities },
      ...activeMarkets.map(id => ({ id, type: 'feature' as const, version: '1.0.0', active: true })),
    ] }), subscribe: () => () => {} }
    const startResources = () => resourceProvider(ctx, { dataDir: fixture.data, components })
    const startManagement = () => managementProvider(ctx, { dataDir: fixture.manager, components, dependencies: { call }, dispatch: { call } })
    if (state !== 'management-first') await startResources()
    if (state !== 'resources-first') await startManagement()
    const snapshot = async () => {
      const files: Record<string, string> = {}
      const walk = async (directory: string) => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name)
          if (entry.isDirectory()) await walk(path)
          else files[path] = createHash('sha256').update(await readFile(path)).digest('hex')
        }
      }
      for (const directory of [join(root, 'plugins'), join(root, 'installed'), join(root, 'user')]) await walk(directory)
      return files
    }
    return { ...fixture, snapshot, peers: () => peers,
      setLegacyResources(legacy: boolean) { resourceCapabilities = legacy ? undefined : installed.capabilities },
      resources: (input: unknown, peer = call) => services.get('agent-resources')!.call(input, peer),
      management: (input: unknown) => services.get('agent-management')!.call(input, call),
      async upgrade() {
        const plan = await inspectUpgrade(fixture.data)
        if (plan.state === 'pending') await recoverUpgrade(plan.backupDir!, false, { stopped: true })
        else await applyUpgrade(fixture.data, plan.planKey, { stopped: true })
        const final = await inspectUpgrade(fixture.data)
        if (final.stage !== 'v2-v3') throw new Error('Missing v2 catalog before final upgrade')
        await applyUpgrade(fixture.data, final.planKey, { stopped: true })
      },
      close: () => rm(root, { recursive: true, force: true }),
    }
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error }
}
