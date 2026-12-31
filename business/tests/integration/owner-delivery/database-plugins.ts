// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packScmPlatformService } from '../../../foundation/scm-platform/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packDataAccessServer } from '../../../domain/data-access/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packEnterpriseConnectionsService } from '../../../domain/enterprise-connections/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'

export async function packDatabasePlugins(directory: string) {
  const { components } = JSON.parse(await readFile('engineering/release/versions.json', 'utf8'))
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const plugins = []
  for (const [componentId, pack] of [
    ['account-access-server', packAccountService],
    ['scm-platform-server', packScmPlatformService],
    ['team-groups-server', packTeamGroupsService],
    ['project-management-server', packProjectManagementService],
    ['data-access-server', packDataAccessServer],
    ['collaboration-workflow-server', packCollaborationWorkflowService],
    ['enterprise-connections-server', packEnterpriseConnectionsService],
    ['data-platform-server', packDataPlatformServer],
    ['team-collaboration-server', packTeamCollaborationService],
  ] as const) {
    const version: string = components[componentId]
    const file = join(directory, componentId + '.json')
    await pack(version, file)
    const bytes = await readFile(file)
    const { dependencies, hostApi } = JSON.parse(bytes.toString())
    const digest = sha256(bytes)
    const release = { componentId, version, hostApi, dependencies, type: 'feature', publisher: 'test', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, version, digest) }
    plugins.push({ release, artifact: bytes.toString('base64') })
  }
  return { plugins, publicKey: keys.publicKey }
}
