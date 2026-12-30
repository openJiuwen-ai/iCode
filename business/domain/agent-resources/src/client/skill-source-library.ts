// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isUtf8 } from 'node:buffer'
import { join } from 'node:path'
import type { ClientComponents } from '@icode-teams/plugin-sdk/host'
import { ConfigurationCommitError, ConfigurationRevisionConflict, configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { confirmSkillWriters, withSkillCatalogCommit } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectSkillSource, verifySkillSource, type SkillSourceOrigin } from '@icode-teams/plugin-sdk/node/skill-source'
import { skillOwnership } from '@icode-teams/plugin-sdk/node/skill-source'
import { skillCredentialRisk, skillNoticeText, skillPrimaryMaximumBytes } from '@icode-teams/plugin-sdk/node/skill-source'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { inspectSkillLocation, readCheckedSkillFile, sameSkillLocation, verifySkillLocation } from '@icode-teams/plugin-sdk/node/skill-source'
import type { DiscoveryAddition } from '../shared/skill-discovery.js'
import type { VerifiedDiscoveryCandidate } from './skill-discovery.js'

function originOf({ location, owners, binding }: VerifiedDiscoveryCandidate): SkillSourceOrigin {
  if (location.kind === 'project') return { kind: 'project', projectName: location.name, worktree: binding?.root }
  if (location.kind === 'agent') {
    const instanceId = owners?.length === 1 && owners[0].instanceId
    return { kind: 'agent', label: location.name, ...(instanceId ? { instanceId } : {}) }
  }
  return { kind: location.kind }
}

export function skillSourceLibrary(dataDir: string, agentsRoot: string, components: ClientComponents, queryPeer: () => Promise<unknown>) {
  const store = configurationResourceStore(dataDir)
  async function knownRoots(keys: readonly string[]) {
    const owners = await skillOwnership(dataDir, agentsRoot, await store.read())
    return owners.knownRoots(keys)
  }
  async function describe({ entry, physicalRoot }: VerifiedDiscoveryCandidate) {
    const owners = await skillOwnership(dataDir, agentsRoot, await store.read())
    const access = { assertAllowed: owners.readAccess() }
    const root = await inspectSkillLocation(entry, '.', access)
    if (root.kind !== 'directory' || !sameSkillLocation(root.realPath, physicalRoot)) throw new Error('来源目录已变化，请重新查找')
    const main = await inspectSkillLocation(join(root.realPath, 'SKILL.md'), 'SKILL.md', access)
    if (main.kind !== 'file' || main.size > skillPrimaryMaximumBytes) throw new Error('请提供不超过 256 KiB 的 SKILL.md 文件')
    const { bytes } = await readCheckedSkillFile(main, skillPrimaryMaximumBytes, access)
    await verifySkillLocation(root, access)
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('SKILL.md 不是有效的 UTF-8 文本')
    const { description, error } = skillFrontmatter(bytes.toString('utf8'))
    if (error) throw new Error('无法解析 SKILL.md 的 YAML 元数据')
    if (!description?.trim()) return null
    if ([...description].length > 1024) throw new Error('简介超过 1024 个字符')
    if (skillCredentialRisk('SKILL.md', description)) throw new Error('简介可能包含敏感信息，已隐藏')
    return description.trim()
  }
  async function add(candidate: VerifiedDiscoveryCandidate, confirmationId?: string): Promise<DiscoveryAddition> {
    const { entry, physicalRoot } = candidate
    const catalog = await store.read()
    const owners = await skillOwnership(dataDir, agentsRoot, catalog)
    const existing = await owners.existing(entry, physicalRoot)
    if (existing) return { state: 'existing', cardId: existing }
    const source = { entryRoot: entry, expectedRealRoot: physicalRoot, origin: originOf(candidate) }
    const check = await inspectSkillSource({ ...source, assertAllowed: owners.readAccess() })
    if (confirmationId !== undefined) candidate.consumeConfirmation(confirmationId, check.key)
    else if (check.status === 'confirmation-required') {
      await candidate.verifyBeforeCommit()
      return { state: 'confirmation', confirmationId: candidate.requestConfirmation(check.key), risks: check.risks.map(risk => risk.path + ' · ' + risk.label) }
    }
    const warnings = check.notices.map(notice => notice.path + ' · ' + skillNoticeText[notice.code])
    const current = await confirmSkillWriters(components, queryPeer)
    await candidate.verifyBeforeCommit()
    let saved
    try {
      saved = await withSkillCatalogCommit(dataDir, () => { current(); candidate.assertCurrent() }, async permit => {
        const latest = await store.read()
        const ownership = latest.revision === catalog.revision ? owners : await skillOwnership(dataDir, agentsRoot, latest)
        if (await ownership.existing(entry, physicalRoot)) throw new ConfigurationRevisionConflict()
        return store.saveSkillSource(check, latest.revision, permit, async () => {
          await verifySkillSource({ ...source, assertAllowed: ownership.readAccess() }, check)
          await candidate.verifyLocalRevision()
        }, { kind: 'add' })
      }, candidate.verifyBeforeCommit)
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict) {
        await candidate.verifyBeforeCommit()
        const latest = await skillOwnership(dataDir, agentsRoot, await store.read())
        const cardId = await latest.existing(entry, physicalRoot)
        if (cardId) return { state: 'existing', cardId }
        throw error
      }
      if (!(error instanceof ConfigurationCommitError)) throw error
      saved = error.catalog
      warnings.push(error.message)
    }
    const cardId = saved.resources.at(-1)!.id
    return { state: 'added', cardId, ...(warnings.length ? { warnings } : {}) }
  }
  return { add, knownRoots, describe }
}
