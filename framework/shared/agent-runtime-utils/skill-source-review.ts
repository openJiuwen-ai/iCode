// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { ClientComponents } from '../plugin-contracts/client-components.js'
import type { ConfigurationCatalog, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { skillSourcePosition, storedSourceSkill } from './configuration-skill.js'
import { resolveSkillLocation, sameSkillLocation } from './skill-location.js'
import { skillOwnership } from './skill-ownership.js'
import { compareSkillPaths, inspectSkillSource, verifySkillSource, type SkillSourceEntry, type SkillSourceOrigin } from './skill-source.js'
import { ConfigurationCommitError, ConfigurationRevisionConflict, configurationResourceStore } from './configuration-store.js'
import { confirmSkillWriters, withSkillCatalogCommit } from './configuration-recovery.js'

export type SkillFileChange = { path: string; kind: 'added' | 'removed' | 'modified' | 'redirected' }

function sourceChanges(before: SkillSourceEntry[], after: SkillSourceEntry[]) {
  const previous = new Map(before.map(item => [item.path, item]))
  const changes: SkillFileChange[] = []
  for (const file of after) {
    const { path } = file
    const prior = previous.get(path)
    previous.delete(path)
    if (!prior) {
      changes.push({ path, kind: 'added' })
      continue
    }
    if (file.kind !== prior.kind || file.kind !== 'file' && prior.kind !== 'file' &&
        (!isDeepStrictEqual(prior.links, file.links) || !sameSkillLocation(prior.realPath, file.realPath))) {
      changes.push({ path, kind: 'redirected' })
    } else if (file.kind === 'attachment-link' && prior.kind === 'attachment-link' && file.targetKind !== prior.targetKind ||
        file.kind !== 'attachment-link' && prior.kind !== 'attachment-link' && (file.sha256 !== prior.sha256 || !!file.executable !== !!prior.executable)) {
      changes.push({ path, kind: 'modified' })
    }
  }
  for (const path of previous.keys()) changes.push({ path, kind: 'removed' })
  return changes.sort(compareSkillPaths)
}

export async function reviewSkillSource(dataDir: string, agentsRoot: string, catalog: ConfigurationCatalog, card: SharedConfigurationResource, replacement?: string) {
  if (card.payload.kind !== 'skill' || !catalog.revision || !catalog.resources.some(item => item.id === card.id && item.revision === card.revision)) throw new ConfigurationRevisionConflict()
  const expectedRevision = catalog.revision
  const baseline = await storedSourceSkill(dataDir, card)
  if (!baseline) throw new Error('仅支持核对外部 Skill 来源')
  const { directory } = card.payload
  const position = await skillSourcePosition(baseline.snapshot, directory)
  const { id, revision } = card
  if (replacement !== undefined && position.state === 'present') throw new Error('原 Skill 目录仍可用，请在原目录更新')
  if (replacement === undefined && position.state !== 'present') return { state: 'unavailable' as const, position }
  const owners = await skillOwnership(dataDir, agentsRoot, catalog)
  const entryRoot = replacement ?? position.entry
  const origin: SkillSourceOrigin = replacement !== undefined ? { kind: 'custom' } : baseline.snapshot?.origin ?? { kind: 'local' }
  const expectedRealRoot = position.state === 'present' ? position.realPath : (await resolveSkillLocation(entryRoot, '.')).realPath
  const existing = await owners.existing(entryRoot, expectedRealRoot)
  if (existing && existing !== id) return { state: 'existing' as const, cardId: existing }
  const source = { entryRoot, origin, expectedRealRoot }
  const check = await inspectSkillSource({ ...source, assertAllowed: owners.readAccess() })
  if (check.name !== card.name) throw new Error('Skill 名称与原卡片不一致，未更改来源')
  const prior = baseline.snapshot?.entries ?? baseline.files!.map(({ path, sha256, executable }) =>
    ({ kind: 'file' as const, path, sha256, ...(executable ? { executable: true as const } : {}) }))
  const changes = sourceChanges(prior, check.snapshot.entries)
  const action = replacement === undefined ? { kind: 'update' as const, id, revision } : { kind: 'relocate' as const, id, revision, position }
  const review = {
    previous: position.entry, entryRoot, realRoot: check.snapshot.realRoot, changes,
    notices: check.notices, risks: check.risks, name: check.name, relocation: replacement !== undefined,
  }
  const verify = async () => {
    await verifySkillSource({ ...source, assertAllowed: owners.readAccess() }, check)
  }
  async function commit(components: ClientComponents, queryPeer: () => Promise<unknown>, verifyRequest: () => Promise<void>, assertActive: () => void) {
    const verifyWriters = await confirmSkillWriters(components, queryPeer)
    await verifyRequest()
    const assertCurrent = () => { verifyWriters(); assertActive() }
    const store = configurationResourceStore(dataDir)
    let saved: ConfigurationCatalog, warning: string | undefined
    try {
      saved = await withSkillCatalogCommit(dataDir, assertCurrent, permit => store.saveSkillSource(check, expectedRevision, permit, verify, action), verifyRequest)
    } catch (error) {
      if (!(error instanceof ConfigurationCommitError)) throw error
      saved = error.catalog
      warning = error.message
    }
    const resource = saved.resources.find(row => row.id === id)
    if (!resource || resource.payload.kind !== 'skill' || resource.payload.contentDigest !== check.contentDigest) throw new Error('无法核对已保存的 Skill 来源，请重新读取')
    return { catalog: saved, resource, ...(warning ? { warning } : {}) }
  }
  return { state: 'ready' as const, source, check, review, verify, commit }
}
