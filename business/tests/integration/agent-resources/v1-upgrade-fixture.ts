// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { installManagedSkill, writeManagedSkillManifest, type SkillLockFn } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { declareConfigurationWriter } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: Unified shared install fixture\n---\n# Skill\n'

export async function v1UpgradeFixture(root: string, sourceOnly = false, options: {
  data?: string; manager?: string; agentsRoot?: string; origin?: string
  names?: { managed: string; source: string; mcp: string }
  acquireLock?: SkillLockFn
} = {}) {
  const data = options.data ?? join(root, 'plugins', 'agent-resources', 'data'), manager = options.manager ?? join(root, 'plugins', 'agent-management', 'data')
  const names = options.names ?? { managed: 'shared-skill', source: 'source-skill', mcp: 'private-mcp' }
  const managedContent = content.replaceAll('shared-skill', names.managed)
  const managedId = randomUUID(), sourceId = randomUUID(), mcpId = randomUUID(), publicationId = randomUUID()
  const directory = join(data, 'packages', publicationId, '1.0.0'), external = join(root, 'user', '.agents', 'skills', names.source)
  const agentsRoot = options.agentsRoot ?? join(root, 'installed', '.agents'), origin = options.origin ?? 'https://upgrade.example'
  await mkdir(join(directory, 'references'), { recursive: true }); await mkdir(external, { recursive: true }); await mkdir(manager, { recursive: true })
  if (!options.data) {
    await declareConfigurationWriter(data, 'agent-resources')
    await declareConfigurationWriter(manager, 'agent-management')
  }
  await writeFile(join(directory, 'SKILL.md'), managedContent); await writeFile(join(directory, 'references', 'help.txt'), 'baseline')
  const sourceContent = content.replaceAll('shared-skill', names.source)
  await writeFile(join(external, 'SKILL.md'), sourceContent); await writeFile(join(external, 'attachment.txt'), 'source attachment')
  await writeManagedSkillManifest(directory, managedId, [{ path: 'SKILL.md', sha256: hash(managedContent) }, { path: 'references/help.txt', sha256: hash('baseline') }])
  await installManagedSkill(data, directory, agentsRoot, names.managed, { resourceId: managedId, serviceOrigin: origin, name: names.managed }, { acquireLock: options.acquireLock })
  const card = (id: string, d: ConfigurationDefinition) => ({ ...d, id, revision: hash(JSON.stringify(d)) })
  const resources = [card(managedId, { category: 'skill', name: names.managed, toolType: null, payload: { kind: 'skill', directory, content: managedContent } }),
    card(sourceId, { category: 'skill', name: names.source, toolType: null, payload: { kind: 'skill', directory: external, content: sourceContent } }),
    card(mcpId, { category: 'mcp', name: names.mcp, toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'test-only', env: { TEST_SECRET: 'must remain in local backup only' } } })]
  const applications = [
    { resourceId: managedId, target: 'user-shared-skills', category: 'skill', nativeId: sharedSkillAddress(await realpath(agentsRoot), names.managed), appliedRevision: resources[0]!.revision, created: true },
    { resourceId: sourceId, target: JSON.stringify(['chrys', 'fixture-icode']), category: 'skill', nativeId: 'shared_' + names.source, appliedRevision: resources[1]!.revision },
    { resourceId: mcpId, target: JSON.stringify(['codex', 'fixture-codex']), category: 'mcp', nativeId: 'old-mcp', appliedRevision: 'earlier-mcp-revision' },
  ]
  const old = { version: 1, resources, applications }, raw = JSON.stringify(old)
  await writeFile(join(sourceOnly ? manager : data, 'configuration-resources.json'), raw)
  const acquired = [{ localId: managedId, publicationId, version: '1.0.0', localRevision: resources[0]!.revision, sha256: 'a'.repeat(64), acquiredAt: '2026-11-01' }]
  const published = [{ localId: sourceId, publicationId: randomUUID(), version: '1.0.0', localRevision: resources[1]!.revision, sha256: 'b'.repeat(64), publishedAt: '2026-11-01' },
    { localId: mcpId, publicationId: randomUUID(), version: '0.9.0', localRevision: 'old-published-revision', sha256: 'c'.repeat(64), publishedAt: '2026-10-01' }]
  const applied = [{ localId: managedId, target: applications[0]!.target, nativeId: applications[0]!.nativeId, version: '1.0.0', appliedRevision: hash(raw) }]
  for (const [name, value] of [['acquired', acquired], ['published', published], ['applied', applied], ['derived', []], ['subscriptions', []]] as const) await writeFile(join(data, name + '.json'), JSON.stringify(value))
  return { root, data, manager, directory, external, agentsRoot, origin, managedId, sourceId, mcpId, old, raw, acquired, published, applied }
}
