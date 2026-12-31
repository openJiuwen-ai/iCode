// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import declaredVersions from '../../../release/versions.json' with { type: 'json' }
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { packAgentManagement } from '../../../../business/foundation/agent-management/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../../business/domain/agent-adapter-icode/pack.js'
import { packAgentAdapterOpenCode } from '../../../../business/domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../../../business/domain/agent-adapter-pi/pack.js'
import { packAgentAdapterCodex } from '../../../../business/domain/agent-adapter-codex/pack.js'
import { packAgentAdapterDsh } from '../../../../business/domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../../../business/domain/agent-adapter-claude-code/pack.js'
import { packAgentAdapterAgy } from '../../../../business/domain/agent-adapter-agy/pack.js'
import { packAgentExecution } from '../../../../business/foundation/agent-execution/pack.js'
import { packHookManagement } from '../../../../business/foundation/hook-management/pack.js'
import { packHookWriterGit } from '../../../../business/domain/hook-writer-git/pack.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../business/foundation/account-access/src/service/pack.js'
import { packTeamGroups } from '../../../../business/foundation/team-groups/src/client/pack.js'
import type { PublicationMember } from './client-publication.js'

export const DEFAULT_CLIENT_PLUGIN_VERSION = '1.0.0'

export async function productPublicationMembers(root: string): Promise<PublicationMember[]> {
  const members: PublicationMember[] = []
  const member = async (componentId: string, version: string, bytes: Buffer) => { members.push({ componentId, version, bytes }) }
  for (const [componentId, pack] of [
    ['account-access', packAccountAccess], ['team-groups', packTeamGroups], ['agent-adapter-icode', packAgentAdapterIcode],
    ['agent-adapter-opencode', packAgentAdapterOpenCode], ['agent-adapter-codex', packAgentAdapterCodex], ['agent-adapter-pi', packAgentAdapterPi], ['agent-adapter-dsh', packAgentAdapterDsh], ['agent-adapter-claude-code', packAgentAdapterClaudeCode], ['agent-adapter-agy', packAgentAdapterAgy], ['agent-execution', packAgentExecution], ['agent-management', packAgentManagement],
    ['hook-management', packHookManagement], ['hook-writer-git', packHookWriterGit],
  ] as const) {
    const file = join(root, `baseline-${componentId}.json`)
    const version = declaredVersions.components[componentId]
    const packed = await pack(version, file) as { manifest?: { sourceKind?: string }; files?: Record<string, string> }
    if (packed?.manifest && packed.manifest.sourceKind === undefined) {
      packed.manifest.sourceKind = 'teams'
      await member(componentId, version, Buffer.from(JSON.stringify(packed)))
    } else {
      await member(componentId, version, await readFile(file))
    }
  }
  const accountServiceFile = join(root, 'baseline-account-access-server.json')
  const accountServerVersion = declaredVersions.components['account-access-server']
  await packAccountService(accountServerVersion, accountServiceFile)
  await member('account-access-server', accountServerVersion, await readFile(accountServiceFile))
  const groupsFile = join(root, 'baseline-team-groups-server.json')
  const groupsVersion = declaredVersions.components['team-groups-server']
  await packTeamGroupsService(groupsVersion, groupsFile)
  await member('team-groups-server', groupsVersion, await readFile(groupsFile))
  for (const manifestPath of [
    new URL('../../../../business/domain/agent-adapter-icode/manifest.json', import.meta.url),
  ]) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')).service
    const componentId = manifest.componentId
    const version = declaredVersions.components['chrys-release-catalog-server']
    const code = `export const version = ${JSON.stringify(version)};
      export default ctx => { ctx.provide(${JSON.stringify(componentId)}, { version, health() {}, call(input) {
        if (input?.action === 'fixture-status') return { fixture: true, componentId: ${JSON.stringify(componentId)}, version };
        throw new Error('Business calls are outside the client-upgrade Service fixture');
      } }); };`
    await member(componentId, version, Buffer.from(JSON.stringify({ ...manifest, version,
      files: { [manifest.entry]: code, [manifest.contract]: 'export {};\n' } })))
  }
  return members
}
