// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { declaredPluginRetirements } from './src/plugin-retirement.js'
import { authoredRuntimeManifests } from './source-declarations.js'
import type { PluginCatalogEntry } from './contracts/plugin-catalog.js'
import { builtinSkillNames, retiredBuiltinSkillIds } from './build/builtin-skill-ids.js'
import { checkedObjectStorageDeclaration } from '../../framework/shared/plugin-validation/object-storage.js'

async function sourceRoots(root: string): Promise<string[]> {
  const registry = JSON.parse(await readFile(resolve(root, 'engineering/release/release-components.json'), 'utf8'))
  const retired = new Set(declaredPluginRetirements(new Set()).map(item => item.componentId))
  const directories = new Set<string>()
  for (const [id, component] of Object.entries(registry.components) as Array<[string, { buildInputs: string[] }]>) {
    if (id === 'control-host' || retired.has(id)) continue
    for (const input of component.buildInputs) {
      const match = /^(business\/(?:domain|foundation)\/[^/]+)\//.exec(input)
      if (match) directories.add(match[1])
    }
  }
  return [...directories].sort()
}

async function skillFiles(root: string, name: string, prefix = ''): Promise<string[]> {
  const directory = resolve(root, '.agents/skills', name, prefix), result: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('official Skill cannot contain links')
    const path = `${prefix}${entry.name}`
    if (entry.isDirectory()) result.push(...await skillFiles(root, name, `${path}/`))
    else if (entry.isFile()) result.push(`.agents/skills/${name}/${path}`)
    else throw new Error('official Skill source must contain only regular files')
  }
  return result.sort()
}

export async function sourcePluginCatalog(root: string): Promise<PluginCatalogEntry[]> {
  const catalog: PluginCatalogEntry[] = [], ids = new Set<string>(), components = new Set<string>()
  const directories = await sourceRoots(root)
  for (const directory of directories) {
    const path = `${directory}/manifest.json`
    const raw = JSON.parse(await readFile(resolve(root, path), 'utf8'))
    authoredRuntimeManifests(path, raw)
    if (typeof raw.id !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(raw.id)) throw new Error(`invalid plugin ID: ${raw.id}`)
    if (ids.has(raw.id)) throw new Error(`duplicate plugin ID: ${raw.id}`)
    ids.add(raw.id)
    const storageDeclaration = raw.service?.objectStorage === undefined
      ? undefined
      : checkedObjectStorageDeclaration(raw.service.objectStorage)
    const requiredStoragePermissions = storageDeclaration?.permissions
    const requiredStorageCapabilities = storageDeclaration?.requiredCapabilities
    const projected: PluginCatalogEntry = {
      id: raw.id,
      ...(raw.client ? { client: raw.client.id } : {}),
      ...(raw.service ? { service: raw.service.componentId } : {}),
      ...(requiredStoragePermissions?.length ? { requiredStoragePermissions } : {}),
      ...(requiredStorageCapabilities?.length ? { requiredStorageCapabilities } : {}),
    }
    for (const id of [projected.client, projected.service].filter((id): id is string => id !== undefined)) {
      if (!/^[a-z][a-z0-9-]{0,127}$/.test(id) || components.has(id)) throw new Error(`invalid or duplicate runtime component: ${id}`)
      components.add(id)
    }
    catalog.push(projected)
  }
  return catalog.sort((a, b) => a.id.localeCompare(b.id))
}

export async function generatePluginCatalog(root: string): Promise<void> {
  const catalog = await sourcePluginCatalog(root)
  const registryFile = resolve(root, 'engineering/release/release-components.json')
  const registry = JSON.parse(await readFile(registryFile, 'utf8'))
  for (const item of declaredPluginRetirements(new Set())) {
    if (!Object.hasOwn(registry.components, item.componentId)) continue
    const inputs: string[] = registry.components[item.componentId].buildInputs
    const targets = inputs.filter(path => path.endsWith('/manifest.json'))
    if (!targets.length) throw new Error('Retirement requires a plugin manifest')
    for (const path of targets) {
      try {
        await readFile(resolve(root, path))
        throw new Error('Remove the retired plugin source before regenerating the catalog')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    delete registry.components[item.componentId]
  }
  for (const id of retiredBuiltinSkillIds) delete registry.components[id]
  for (const name of builtinSkillNames) {
    const declaration = JSON.parse(await readFile(resolve(root, 'engineering/release/skills', `${name}.json`), 'utf8'))
    if (declaration.componentId !== `skill-${name}` || declaration.name !== name || !Array.isArray(declaration.buildInputs) || !Array.isArray(declaration.sourceRoots)
      || [...declaration.buildInputs, ...declaration.sourceRoots].some((path: unknown) => typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').includes('..'))) throw new Error(`invalid Skill build declaration: ${name}`)
    registry.components[declaration.componentId] = { buildInputs: [...declaration.buildInputs, ...await skillFiles(root, name)], sourceRoots: declaration.sourceRoots }
    if (!Array.isArray(declaration.guidanceConsumers) || declaration.guidanceConsumers.some((id: unknown) => typeof id !== 'string' || !registry.components[id])) throw new Error(`invalid Skill guidance consumers: ${name}`)
    for (const id of declaration.guidanceConsumers) {
      const component = registry.components[id]
      const oldPaths = retiredBuiltinSkillIds.map(old => `.agents/skills/${old.slice('skill-'.length)}/SKILL.md`)
      const primary = `.agents/skills/${name}/SKILL.md`
      component.buildInputs = [...component.buildInputs.filter((path: string) => !oldPaths.includes(path) && path !== primary), primary]
    }
  }
  registry.excluded = [...new Set([...registry.excluded, ...retiredBuiltinSkillIds])]
  registry.components['control-host'].buildInputs = [
    ...registry.components['control-host'].buildInputs.filter((path: string) => !/^business\/(?:domain|foundation)\/[^/]+\/manifest\.json$/.test(path)),
    ...(await sourceRoots(root)).map(path => `${path}/manifest.json`),
  ]
  await writeFile(registryFile, JSON.stringify(registry, null, 2) + '\n')
  await writeFile(resolve(root, 'engineering/release/contracts/plugin-catalog.generated.ts'),
    `import type { PluginCatalogEntry } from './plugin-catalog.js'\n\nexport const pluginCatalog: readonly PluginCatalogEntry[] = ${JSON.stringify(catalog, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await generatePluginCatalog(resolve(import.meta.dirname, '../..'))
