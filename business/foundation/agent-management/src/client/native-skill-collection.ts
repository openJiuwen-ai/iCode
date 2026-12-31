// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedConfigurationTarget, type ConfigurationCatalog, type ConfigurationCollectionResult, type ConfigurationDefinition, type ConfigurationPort, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { ConfigurationCommitError, ConfigurationRevisionConflict, configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { confirmSkillWriters, withSkillCatalogCommit } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { storedSourceSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { userSharedAgentsRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { skillNoticeText } from '@icode-teams/plugin-sdk/node/skill-source'
import { resolveSkillLocation, sameSkillLocation, storedSkillRoot } from '@icode-teams/plugin-sdk/node/skill-source'
import { skillOwnership } from '@icode-teams/plugin-sdk/node/skill-source'
import { portableSkillPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { inspectSkillSource, verifySkillSource, type SkillFileEvidence } from '@icode-teams/plugin-sdk/node/skill-source'

interface NativeSkillRequest {
  address: { target: string; nativeId: string }
  definition: ConfigurationDefinition
  catalog: ConfigurationCatalog
  previous?: SharedConfigurationResource
  confirmationId?: string
  connect(adapterId: string, instanceId: string): Promise<{ label: string; port: ConfigurationPort }>
}

const changed = () => new Error('原生 Skill 或来源目录已变化，请重新读取配置')
const expired = () => new Error('Skill 风险确认已失效，请重新核对内容和当前账号')

export function nativeSkillCollection(dataDir: string, config: ClientPluginConfig) {
  const store = configurationResourceStore(dataDir)
  const confirmations = new Map<string, { key: string; expires: number }>()
  const peer = async (action: string) => {
    if (!config.dispatch) throw new Error('请配套升级资源插件与 Agent 管理')
    return config.dispatch.call('agent-resources', { action })
  }
  const currentScope = async () => {
    const scope = await peer('local.skill-confirmation-scope')
    if (typeof scope !== 'string' || !scope) throw expired()
    return scope
  }
  return async function collect({ address, definition, catalog, previous, confirmationId, connect }: NativeSkillRequest): Promise<ConfigurationCollectionResult> {
    for (const [id, value] of confirmations) if (Date.now() >= value.expires) confirmations.delete(id)
    const confirmation = confirmationId === undefined ? undefined : confirmations.get(confirmationId)
    if (confirmationId !== undefined) {
      confirmations.delete(confirmationId)
      if (!confirmation) throw expired()
    }
    if (definition.payload.kind !== 'skill') throw changed()
    const [adapterId, instanceId] = checkedConfigurationTarget(address.target)
    const { label, port } = await connect(adapterId, instanceId)
    if (!port.definition || !port.categories.includes('skill')) throw new Error('当前 Agent 不支持核对 Skill 来源')
    const matches = (await port.list('skill')).filter(item => item.id === address.nativeId)
    if (matches.length !== 1) throw changed()
    const document = await port.read('skill', matches[0])
    if (document.resource.id !== address.nativeId || document.resource.rawOnly) throw changed()
    const native = await port.definition('skill', document, document.content)
    if (native.payload.kind !== 'skill' || native.category !== 'skill' || native.name !== definition.name ||
        native.payload.content !== definition.payload.content || !sameSkillLocation(native.payload.directory, definition.payload.directory)) throw changed()
    const directory = native.payload.directory
    const owners = await skillOwnership(dataDir, userSharedAgentsRoot(), catalog)
    const location = await resolveSkillLocation(directory, '.')
    const expectedRealRoot = location.realPath
    const owner = await owners.existing(directory, expectedRealRoot)
    if (owner !== previous?.id) throw changed()
    const baseline = previous && await storedSourceSkill(dataDir, previous)
    if (previous && (!baseline || previous.payload.kind !== 'skill' || !sameSkillLocation(await storedSkillRoot(previous.payload.directory), expectedRealRoot))) throw changed()
    const source = {
      entryRoot: baseline?.snapshot?.entryRoot ?? (previous?.payload.kind === 'skill' ? previous.payload.directory : directory), expectedRealRoot,
      origin: baseline?.snapshot?.origin ?? (previous && !previous.provenance ? { kind: 'local' as const } : { kind: 'agent' as const, label, instanceId }),
    }
    const check = await inspectSkillSource({ ...source, assertAllowed: owners.readAccess() })
    const primary = check.snapshot.entries.find(file => file.path === 'SKILL.md')
    if (check.name !== definition.name || !primary || primary.kind === 'attachment-link' ||
        primary.sha256 !== createHash('sha256').update(native.payload.content).digest('hex')) throw changed()
    const scope = check.risks.length ? await currentScope() : undefined
    const key = JSON.stringify([scope, address.target, address.nativeId, catalog.revision, previous?.id, location, check.key])
    if (confirmation && (!scope || confirmation.key !== key || Date.now() >= confirmation.expires)) throw expired()
    if (scope && !confirmation) {
      if (confirmations.size >= 32) throw new Error('待核对的 Skill 过多，请稍后重试')
      const id = randomUUID()
      confirmations.set(id, { key, expires: Date.now() + 300_000 })
      return { confirmationId: id, risks: check.risks.map(item => item.path + ' · ' + item.label) }
    }
    const verify = async () => {
      if (!isDeepStrictEqual(await resolveSkillLocation(directory, '.'), location)) throw changed()
      await verifySkillSource({ ...source, assertAllowed: owners.readAccess() }, check)
      if (confirmation && Date.now() >= confirmation.expires) throw expired()
    }
    const legacyFiles: SkillFileEvidence[] = []
    if (!baseline?.snapshot && !check.snapshot.rootLinks.length) {
      for (const file of check.snapshot.entries) {
        if (file.kind !== 'file' || !portableSkillPath(file.path)) break
        legacyFiles.push({ path: file.path, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) })
      }
    }
    const warnings = check.notices.map(notice => notice.path + ' · ' + skillNoticeText[notice.code])
    const provenance = previous ? undefined : address
    const recheckScope = async () => {
      if (scope && await currentScope() !== scope) throw expired()
    }
    let saved: ConfigurationCatalog
    try {
      if (legacyFiles.length === check.snapshot.entries.length) {
        await recheckScope()
        legacyFiles.sort((a, b) => a.path.localeCompare(b.path))
        const original = { ...definition, payload: { ...definition.payload, directory: previous ? source.entryRoot : expectedRealRoot } }
        saved = await store.saveNativeSkill(original, catalog.revision, legacyFiles, verify, previous?.id, provenance, scope ? recheckScope : undefined)
      } else {
        if (!config.components) throw new Error('请配套升级资源插件与 Agent 管理')
        const current = await confirmSkillWriters(config.components, () => peer('local.skill-writer-capability'))
        await recheckScope()
        const action = previous ? { kind: 'update' as const, id: previous.id, revision: previous.revision } : { kind: 'add' as const, provenance }
        saved = await withSkillCatalogCommit(dataDir, current, permit => store.saveSkillSource(check, catalog.revision, permit, verify, action), recheckScope)
      }
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict) {
        const latest = await store.read()
        const id = await (await skillOwnership(dataDir, userSharedAgentsRoot(), latest)).existing(directory, expectedRealRoot)
        if (!previous && id) throw new Error('该目录已添加到我的资源，请刷新后查看已有卡片')
      }
      if (!(error instanceof ConfigurationCommitError)) throw error
      saved = error.catalog
      warnings.push(error.message)
    }
    const card = previous ? saved.resources.find(row => row.id === previous.id) : saved.resources.at(-1)
    if (!card) throw new Error('无法核实已保存的 Skill，请重新读取')
    const { id, name, revision } = card
    return { resource: { id, name, revision, ...(card.provenance ? { provenance: card.provenance } : {}) }, sourceSkill: true, catalog: saved,
      ...(warnings.length ? { warnings } : {}) }
  }
}
