// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFile,mkdir,readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import { checkUiHostCompatibility } from '../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility, derivePluginHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { assertUniquePlatformDeclarations } from '../../../shared/plugin-validation/declarations.js'
import { checkedPluginRetirements } from '../../../../engineering/release/src/plugin-retirement.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { ComponentInstallation } from '../../../shared/component-contracts/component-state.js'
import { dependencySatisfied } from '../../../shared/dependencies/dependencies.js'
import { sameInstallation } from '../../../shared/installation/component-operation.js'
import type { UiHostCapabilities } from '../../plugins/src/bundle-host.js'
import { checkedManifest } from '../../plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../plugins/src/installation-services.js'
import { BuiltinSkillStore } from './builtin-skill-store.js'
import { installArtifactRelease,type ClientInstallPlan } from './install-plan.js'

const PLUGIN_PREPARE_CONCURRENCY = process.platform === 'win32' ? 2 : 6

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return []
  const results = new Array<R>(items.length)
  let next = 0
  let failed: unknown
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failed === undefined) {
      const index = next++
      if (index >= items.length) return
      try { results[index] = await work(items[index]!) }
      catch (error) {
        if (failed === undefined) failed = error
        return
      }
    }
  }))
  if (failed !== undefined) throw failed
  return results
}

export async function installPlanPlugins(options: {
  plan: ClientInstallPlan
  dataDir: string
  downloads: string
  businessUrl: string
  nodeId: string
  pending: boolean
  validateOnly?: string[]
  uiHostCapabilities?: UiHostCapabilities
  retirement?: Record<string, ComponentInstallation>
  platformInventory?: ReadonlyArray<{ componentId: string; version: string }>
}) {
  await mkdir(options.dataDir, { recursive: true })
  const telemetry = setupTelemetry({ serviceName: 'client-install', emit: record => appendFile(join(options.dataDir, 'install-telemetry.ndjson'), JSON.stringify(record) + '\n') })
  const services = createClientInstallationServices(join(options.dataDir, 'native-artifacts'), join(options.dataDir, 'native-inventory.json'))
  try {
    return await telemetry.observe.run('client.install.plugins', { planId: options.plan.planId }, async operation => {
        const inventoryFile = join(options.dataDir, 'native-inventory.json')
        let inventory: unknown
        try { inventory = JSON.parse(await readFile(inventoryFile, 'utf8')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        if (inventory !== undefined) {
          if (!Array.isArray(inventory)) throw new Error('invalid native bundle inventory')
          const targets = new Set(options.plan.artifacts.filter(item => item.type === 'feature').map(item => item.componentId))
          const seen = new Set<string>()
          const retained = inventory.filter(row => {
            const operation = row && Object.hasOwn(row, 'operation')
            const id = operation ? row.operation?.componentId : row?.current?.manifest?.id
            if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)
              || operation && Object.keys(row).length !== 1 || !operation && (typeof row.enabled !== 'boolean' || seen.has(id))) throw new Error('invalid native inventory replacement identity')
            if (!operation) seen.add(id)
            if (!operation && row.local && targets.has(id)) throw new Error(`install plan cannot overwrite local plugin: ${id}`)
            if (!operation && !row.enabled && targets.has(id)) throw new Error(`install plan would enable disabled plugin: ${id}`)
            return !targets.has(id)
          })
          await atomicWrite(inventoryFile, JSON.stringify(retained), 0o600)
          operation.event('client.install.plugins.replaced_inventory', { removed: inventory.length - retained.length, retained: retained.length })
        }
        const skills = new BuiltinSkillStore(options.dataDir)
        const skillArtifacts = options.plan.artifacts.filter(item => item.type === 'skill')
        const preparedSkills = await mapWithConcurrency(skillArtifacts, PLUGIN_PREPARE_CONCURRENCY, async artifact => {
          const release = installArtifactRelease(artifact)
          const candidate = await skills.prepare(release, await readFile(join(options.downloads, artifact.sha256)))
          return { candidate, release }
        })
        await skills.activateBatch(preparedSkills)
        const restored = await services.inventory.readRestoration({ artifactRoot: services.artifactRoot!, archive: services.archive, checkedManifest, migrated: () => {} }, join(options.dataDir, 'bundles.json'))
        if (restored) services.inventory.adoptRestored(restored.snapshot, restored.operations)
        for (const [id, expected] of Object.entries(options.retirement ?? {})) {
          const entry = [...services.inventory.inventory.values()].find(entry => entry.current.manifest.id === id)
          const actual = entry && { version: entry.current.manifest.version, digest: entry.current.digest, artifactSha256: entry.current.sourceSha256, enabled: entry.enabled, operationId: entry.operationId }
          if (!sameInstallation(actual ?? null, expected)) throw new Error(`retirement baseline changed: ${id}`)
          await services.inventory.commit(id, { ...entry!, enabled: false })
        }
        if (options.plan.retirements !== undefined) {
          const retirements = checkedPluginRetirements(options.plan.retirements, new Set(options.plan.artifacts.map(item => item.componentId)))
          if (!retirements.length || retirements.some(item => item.host !== 'core')) throw new Error('invalid client install plan retirements')
          for (const retirement of retirements) {
            const entry = [...services.inventory.inventory.values()].find(entry => entry.current.manifest.id === retirement.componentId)
            if (!entry?.enabled) throw new Error(`retired plugin is not enabled in reinstall baseline: ${retirement.componentId}`)
            await services.inventory.commit(retirement.componentId, { ...entry, enabled: false })
          }
        }
        const retained = [...services.inventory.inventory.values()].filter(entry => entry.enabled).map(entry => {
          const manifest = entry.current.manifest
          return { componentId: manifest.id, version: manifest.version, hostApi: manifest.hostApi, uiApi: manifest.uiApi }
        })
        const resolvedPlatformCapabilities = await options.uiHostCapabilities?.() ?? options.plan.artifacts.filter(item => item.type === 'platform')
        checkUiHostCompatibility([...options.plan.artifacts.filter(artifact => artifact.type !== 'runtime'), ...resolvedPlatformCapabilities, ...retained])
        if (options.platformInventory) {
          const enabled = [...services.inventory.inventory.values()].filter(entry => entry.enabled).map(entry => ({ componentId: entry.current.manifest.id, version: entry.current.manifest.version, dependencies: entry.current.manifest.dependencies ?? [] }))
          const resources = (await skills.snapshot()).map(item => item.release)
          const selected = new Map([...options.platformInventory, ...resources, ...enabled, ...options.plan.artifacts].map(item => [item.componentId, item]))
          for (const consumer of [...resources, ...enabled, ...options.plan.artifacts]) for (const dependency of consumer.dependencies ?? []) {
            if (dependency.host === 'service') continue
            const provider = selected.get(dependency.componentId)
            if (dependency.optional && !provider) continue
            if (!provider || !dependencySatisfied(provider.version, dependency.range)) throw new Error(`installation dependency is unavailable: ${consumer.componentId} -> ${dependency.componentId}`)
          }
        }
        const featureArtifacts = options.plan.artifacts.filter(item => item.type === 'feature')
        const preparedFeatures = await mapWithConcurrency(featureArtifacts, PLUGIN_PREPARE_CONCURRENCY, async artifact => {
          const bytes = await readFile(join(options.downloads, artifact.sha256))
          if (bytes.byteLength !== artifact.size) throw new Error(`install plugin size mismatch: ${artifact.componentId}`)
          const release = installArtifactRelease(artifact)
          const preparation = services.releasePreparation(checkedManifest)
          const { url, supplied } = preparation.checkedSource(release, bytes)
          const revision = await preparation.prepare(release, url, supplied, undefined,
            phase => operation.event('client.install.plugins.artifact', { componentId: artifact.componentId, phase }))
          return { componentId: artifact.componentId, revision }
        })
        const snapshot = new Map(services.inventory.inventory)
        for (const { componentId, revision } of preparedFeatures) {
          snapshot.set(componentId, { current: revision, enabled: true })
        }
        const enabledManifests = [...snapshot.values()].filter(entry => entry.enabled).map(entry => entry.current.manifest)
        assertUniquePlatformDeclarations(enabledManifests)
        checkClientHostContractCompatibility([
          ...resolvedPlatformCapabilities,
          ...enabledManifests.map(manifest => ({
            componentId: manifest.id,
            version: manifest.version,
            hostApi: manifest.hostApi,
            sourceKind: manifest.sourceKind,
            clientInstall: manifest.clientInstall,
            hostContracts: derivePluginHostContracts(manifest),
          })),
        ])
        if (preparedFeatures.length) {
          await services.inventory.replaceSnapshot(snapshot)
        }
        const components: import('../../../shared/component-contracts/component-state.js').ComponentState[] = [...services.inventory.inventory.values()].map(entry => ({ id: entry.current.manifest.id,
          type: 'feature' as const, version: entry.current.manifest.version, health: entry.enabled ? 'pending' as const : 'offline' as const,
          installation: services.inventory.installationOf(entry)! }))
        components.push(...await skills.components())
        operation.event('client.install.plugins.inventory_verified', { components: components.length, planned: options.plan.artifacts.filter(item => item.type === 'feature').length })
        return components
    })
  } finally { await telemetry.shutdown() }
}
