// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { USER_SHARED_SKILLS_TARGET, type ConfigurationCatalog } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { readManagedSkillMarker } from './managed-skill-install.js'
import { parseSharedSkillAddress, physicalSharedSkillRoot } from './shared-skill-address.js'
import { sameSkillLocation, storedSkillRoot, withinSkillDirectory, type SkillLocation } from './skill-location.js'
import { configurationPath } from './configuration-path.js'

const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const uncertain = (path: string) => new Error('无法核实 Teams 受管 Skill 的归属，请检查应用关系和目录：' + path)

async function hasMarker(directory: string) {
  for (const file of ['.teams-resource.json', '.teams-builtin-skill.json']) {
    try {
      await lstat(join(directory, file))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return false
}

export async function skillOwnership(dataDir: string, agentsRoot: string, catalog: ConfigurationCatalog) {
  const library = [dataDir, await configurationPath(dataDir)]
  const sources = new Map<string, string[]>()
  const installed = new Map<string, { id: string; name: string; physical: boolean }[]>()
  const managed = (path: string) => library.some(root => withinSkillDirectory(root, path))
  for (const card of catalog.resources) {
    if (card.payload.kind !== 'skill') continue
    const key = pathKey(await storedSkillRoot(card.payload.directory))
    sources.set(key, [...(sources.get(key) ?? []), card.id])
  }
  let legacyRoot: string | undefined
  for (const row of catalog.applications) {
    if (row.category !== 'skill' || row.target !== USER_SHARED_SKILLS_TARGET) continue
    const address = parseSharedSkillAddress(row.nativeId)
    const name = address?.name ?? row.nativeId.slice('skill/'.length)
    const root = address?.agentsRoot ?? (legacyRoot ??= await physicalSharedSkillRoot(agentsRoot))
    const key = pathKey(join(root, 'skills', name))
    installed.set(key, [...(installed.get(key) ?? []), { id: row.resourceId, name, physical: !!address }])
  }
  function knownRoots(keys: readonly string[]) {
    const known = new Map<string, 'excluded' | { cardId: string }>()
    for (const key of keys) {
      const cards = sources.get(key)
      const rows = installed.get(key)
      if (managed(key)) known.set(key, 'excluded')
      else if (!rows && cards?.length === 1) known.set(key, { cardId: cards[0] })
      else if (!cards && rows?.length === 1 && rows[0].physical &&
        catalog.resources.some(card => card.id === rows[0].id && card.category === 'skill' && card.name === rows[0].name)) known.set(key, 'excluded')
    }
    return known
  }
  async function existing(entry: string, root: string) {
    const key = pathKey(root)
    const cards = sources.get(key), rows = installed.get(key)
    if (!sameSkillLocation(entry, root) && (installed.has(pathKey(entry)) || managed(entry))) throw uncertain(entry)
    if (rows) {
      if (cards || rows.length !== 1 || !rows[0].physical) throw uncertain(root)
      const { id, name } = rows[0]
      const marker = await readManagedSkillMarker(root)
      if (marker?.resourceId !== id || marker.name !== undefined && marker.name !== name ||
        !catalog.resources.some(card => card.id === id && card.category === 'skill' && card.name === name)) throw uncertain(root)
      return id
    }
    if (cards && (cards.length !== 1 || await hasMarker(root))) throw uncertain(root)
    return cards?.[0]
  }
  function readAccess() {
    const checked = new Set<string>()
    async function checkPath(path: string, directory: boolean) {
      if (managed(path) || installed.has(pathKey(path))) throw uncertain(path)
      for (let part = directory ? path : dirname(path); !checked.has(part); part = dirname(part)) {
        if (installed.has(pathKey(part)) || await hasMarker(part)) throw uncertain(part)
        checked.add(part)
        if (part === dirname(part)) break
      }
    }
    return async (location: Readonly<SkillLocation>) => {
      await checkPath(location.entryPath, false)
      for (const link of location.links) await checkPath(link.path, false)
      await checkPath(location.realPath, location.kind === 'directory')
    }
  }
  return { knownRoots, existing, readAccess }
}
