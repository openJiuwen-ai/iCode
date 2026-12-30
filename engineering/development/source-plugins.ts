// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { builtinSkillNames, packBuiltinSkill } from '../release/build/builtin-skills.js'
import { BuiltinSkillStore } from '../../framework/client/installation/src/builtin-skill-store.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BundleArtifact } from '../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../release/contracts/releases.js'
import { requestJson, HttpResponseError } from '../../framework/shared/http/http.js'
import { sha256 } from '../release/src/releases.js'
import { packAccountService } from '../../business/foundation/account-access/pack.js'
import { fileURLToPath } from 'node:url'
import { packPlugin } from '../release/build/plugin.js'
import { packTeamGroups, packTeamGroupsService } from '../../business/foundation/team-groups/pack.js'
import { packAuthManagementService } from '../../business/foundation/auth-management/pack.js'
import { packAgentManagement } from '../../business/foundation/agent-management/pack.js'
import { packHookManagement } from '../../business/foundation/hook-management/pack.js'
import { packHookWriterGit } from '../../business/domain/hook-writer-git/pack.js'
import { packAgentResources, packAgentResourcesService } from '../../business/domain/agent-resources/pack.js'
import { packMcpMarket } from '../../business/domain/mcp-market/pack.js'
import { packSkillMarket } from '../../business/domain/skill-market/pack.js'
import { packAgentAdapterIcode, packChrysReleaseCatalog } from '../../business/domain/agent-adapter-icode/pack.js'
import { packAgentAdapterCodex } from '../../business/domain/agent-adapter-codex/pack.js'
import { packAgentAdapterOpenCode } from '../../business/domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../business/domain/agent-adapter-pi/pack.js'
import { packAgentAdapterDsh } from '../../business/domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../business/domain/agent-adapter-claude-code/pack.js'
import { packAgentAdapterAgy } from '../../business/domain/agent-adapter-agy/pack.js'
import { packAgentExecution } from '../../business/foundation/agent-execution/pack.js'
import { packTeamCollaboration, packTeamCollaborationService } from '../../business/domain/team-collaboration/pack.js'
import { packScmPlatform, packScmPlatformService } from '../../business/foundation/scm-platform/pack.js'
import { packProjectManagement, packProjectManagementService } from '../../business/foundation/project-management/pack.js'
import { packEnterpriseConnections, packEnterpriseConnectionsService } from '../../business/domain/enterprise-connections/pack.js'
import { packCollaborationWorkflow, packCollaborationWorkflowService } from '../../business/domain/collaboration-workflow/pack.js'
import { packTeamsAssistant } from '../../business/domain/teams-assistant/pack.js'
import { packWorkflowDesigner } from '../../business/domain/workflow-designer/pack.js'
import { packDataAccess, packDataAccessServer } from '../../business/domain/data-access/pack.js'
import { packDataPlatform, packDataPlatformServer } from '../../business/domain/data-platform/pack.js'
import { packCodeAttribution, packCodeAttributionServer } from '../../business/domain/code-attribution/pack.js'
import { packSessionManagement, packSessionManagementServer } from '../../business/domain/session-management/pack.js'
import { packLocalTestUsers } from './local-test-users/pack.js'
import { buildServerReleaseManifest, parsePluginArtifact, stageExtensionPlugins } from './extension-plugins.js'

export function formatDevSourceTag(timestamp: number = Date.now(), nonce: string = randomUUID()): string {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error(`Invalid dev source timestamp: ${timestamp}`)
  const suffix = nonce.replaceAll('-', '').slice(0, 8).toLowerCase()
  if (!/^[0-9a-f]{8}$/.test(suffix)) throw new Error(`Invalid dev source nonce: ${nonce}`)
  return `${timestamp}.r${suffix}`
}

const dev = formatDevSourceTag()

export interface BuildSourcePluginsOptions {
  extensionsDir?: string
  buildExtensions?: boolean
}

export async function buildSourcePlugins(
  dataDir: string,
  options: BuildSourcePluginsOptions = {},
): Promise<{ server: string[]; client: string[] }> {
  const staticCatalogUrl = process.env.ICODE_CHRYS_CATALOG_URL?.trim()
  const archiveConfig = ['ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']
  const configured = archiveConfig.filter(name => process.env[name])
  if (!staticCatalogUrl && configured.length && configured.length !== archiveConfig.length) throw new Error(`iCode Archive configuration is incomplete: ${archiveConfig.filter(name => !process.env[name]).join(', ')}`)
  if (!staticCatalogUrl && configured.length === 0) console.log('iCode Archive 未配置：UV 版本目录仍通过 PyPI 提供，离线包目录不可用')
  const directory = join(dataDir, 'dev-source', dev)
  await mkdir(directory, { recursive: true })
  const path = (id: string) => join(directory, `${id}.json`)
  const declared = JSON.parse(await readFile(join(process.cwd(), 'engineering/release/versions.json'), 'utf8')) as { components: Record<string, string> }
  const versionFor = (id: string) => {
    const base = declared.components[id]
    if (typeof base !== 'string' || !/^\d+\.\d+\.\d+$/.test(base)) throw new Error(`Invalid declared version for ${id}`)
    return `${base}-dev.${dev}`
  }
  const skillVersions = Object.fromEntries(builtinSkillNames.map(name => [`skill-${name}`, versionFor(`skill-${name}`)]))
  process.env.ICODE_BUILTIN_SKILL_VERSIONS = JSON.stringify(skillVersions)
  const skills = new BuiltinSkillStore(process.env.ICODE_DATA_DIR ?? join(dataDir, 'client'))
  for (const name of builtinSkillNames) {
    const artifact = await packBuiltinSkill(process.cwd(), name, skillVersions[`skill-${name}`]!), bytes = Buffer.from(JSON.stringify(artifact))
    const release: ReleaseManifest = { componentId: artifact.componentId, version: artifact.version, type: 'skill', hostApi: 'skill-v1', publisher: 'icode-teams-official',
      artifact: 'artifact.json', sha256: sha256(bytes), size: bytes.length, dependencies: artifact.dependencies }
    await skills.activate(await skills.prepare(release, bytes), release)
  }

  await packAccountService(versionFor('account-access-server'), path('account-access-server'))
  await packTeamGroupsService(versionFor('team-groups-server'), path('team-groups-server'))
  await packCollaborationWorkflowService(versionFor('collaboration-workflow-server'), path('collaboration-workflow-server'))
  await packProjectManagementService(versionFor('project-management-server'), path('project-management-server'))
  await packEnterpriseConnectionsService(versionFor('enterprise-connections-server'), path('enterprise-connections-server'))
  await packAuthManagementService(versionFor('auth-management-server'), path('auth-management-server'))
  await packChrysReleaseCatalog(versionFor('chrys-release-catalog-server'), path('chrys-release-catalog-server'))
  await packAgentResourcesService(versionFor('agent-resources-server'), path('agent-resources-server'))
  await packDataPlatformServer(versionFor('data-platform-server'), path('data-platform-server'))
  await packCodeAttributionServer(versionFor('code-attribution-server'), path('code-attribution-server'))
  await packSessionManagementServer(versionFor('session-management-server'), path('session-management-server'))
  await packDataAccessServer(versionFor('data-access-server'), path('data-access-server'))
  await packPlugin({ module: fileURLToPath(new URL('../../business/foundation/account-access/pack.ts', import.meta.url)), exportName: 'packAccountAccess' }, versionFor('account-access'), path('account-access'))
  await packPlugin({ module: fileURLToPath(new URL('../../business/foundation/client-configuration/pack.ts', import.meta.url)), exportName: 'packClientConfiguration' }, versionFor('client-configuration'), path('client-configuration'))
  await packTeamGroups(versionFor('team-groups'), path('team-groups'))
  await packProjectManagement(versionFor('project-management'), path('project-management'))
  await packEnterpriseConnections(versionFor('enterprise-connections'), path('enterprise-connections'))
  await packPlugin({ module: fileURLToPath(new URL('../../business/foundation/auth-management/pack.ts', import.meta.url)), exportName: 'packAuthManagement' }, versionFor('auth-management'), path('auth-management'))
  await packAgentAdapterIcode(versionFor('agent-adapter-icode'), path('agent-adapter-icode'))
  await packAgentAdapterCodex(versionFor('agent-adapter-codex'), path('agent-adapter-codex'))
  await packAgentAdapterOpenCode(versionFor('agent-adapter-opencode'), path('agent-adapter-opencode'))
  await packAgentAdapterPi(versionFor('agent-adapter-pi'), path('agent-adapter-pi'))
  await packAgentAdapterDsh(versionFor('agent-adapter-dsh'), path('agent-adapter-dsh'))
  await packAgentAdapterClaudeCode(versionFor('agent-adapter-claude-code'), path('agent-adapter-claude-code'))
  await packAgentAdapterAgy(versionFor('agent-adapter-agy'), path('agent-adapter-agy'))
  await packAgentExecution(versionFor('agent-execution'), path('agent-execution'))
  await packAgentManagement(versionFor('agent-management'), path('agent-management'))
  await packHookManagement(versionFor('hook-management'), path('hook-management'))
  await packHookWriterGit(versionFor('hook-writer-git'), path('hook-writer-git'))
  await packDataPlatform(versionFor('data-platform'), path('data-platform'))
  await packCodeAttribution(versionFor('code-attribution'), path('code-attribution'))
  await packSessionManagement(versionFor('session-management'), path('session-management'))
  await packDataAccess(versionFor('data-access'), path('data-access'))
  await packAgentResources(versionFor('agent-resources'), path('agent-resources'))
  await packMcpMarket(versionFor('mcp-market'), path('mcp-market'))
  await packSkillMarket(versionFor('skill-market'), path('skill-market'))
  await packWorkflowDesigner(versionFor('workflow-designer'), path('workflow-designer'))
  await packTeamsAssistant(versionFor('teams-assistant'), path('teams-assistant'))
  await packCollaborationWorkflow(versionFor('collaboration-workflow'), path('collaboration-workflow'))
  await packTeamCollaborationService(versionFor('team-collaboration-server'), path('team-collaboration-server'))
  await packScmPlatformService(versionFor('scm-platform-server'), path('scm-platform-server'))
  await packTeamCollaboration(versionFor('team-collaboration'), path('team-collaboration'))
  await packScmPlatform(versionFor('scm-platform'), path('scm-platform'))
  if (process.env.ICODE_DEV_TEST_USERS_FILE) await packLocalTestUsers(`1.0.0-dev.${dev}`, path('local-test-users'), process.env.ICODE_DEV_TEST_USERS_FILE)
  const serverIds = [
    'account-access-server',
    'team-groups-server',
    'scm-platform-server',
    'project-management-server',
    'enterprise-connections-server',
    'collaboration-workflow-server',
    'auth-management-server',
    'agent-resources-server',
    'data-platform-server',
    'code-attribution-server',
    'session-management-server',
    'data-access-server',
    'team-collaboration-server',
    'chrys-release-catalog-server',
  ]
  const clientIds = [
    'account-access',
    'client-configuration',
    'team-groups',
    'project-management',
    'enterprise-connections',
    'auth-management',
    'agent-adapter-icode',
    'agent-adapter-codex',
    'agent-adapter-opencode',
    'agent-adapter-pi',
    'agent-adapter-dsh',
    'agent-adapter-claude-code',
    'agent-adapter-agy',
    'agent-execution',
    'agent-management',
    'agent-resources',
    'mcp-market',
    'skill-market',
    'hook-management',
    'hook-writer-git',
    'data-platform',
    'code-attribution',
    'session-management',
    'data-access',
    'workflow-designer',
    'collaboration-workflow',
    'team-collaboration',
    'scm-platform',
    'teams-assistant',
    ...(process.env.ICODE_DEV_TEST_USERS_FILE ? ['local-test-users'] : []),
  ]
  const extensions = options.extensionsDir
    ? await stageExtensionPlugins(options.extensionsDir, join(directory, 'extensions'), {
      build: options.buildExtensions,
      devTag: dev,
      existingComponentIds: new Set([...serverIds, ...clientIds]),
    })
    : { server: [], client: [] }
  return {
    server: [...serverIds.map(path), ...extensions.server],
    client: [...clientIds.map(path), ...extensions.client],
  }
}

export async function installServerSourcePlugins(files: string[], businessUrl: string, token: string): Promise<void> {
  for (const file of files) {
    const bytes = await readFile(file)
    const parsed = parsePluginArtifact(bytes.toString('utf8'), file)
    if (parsed.role !== 'server') throw new Error(`Expected server plugin artifact: ${file}`)
    const release = buildServerReleaseManifest(parsed.artifact, bytes, 'local-development')
    await requestJson(`${businessUrl}/components/apply`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    console.log(`已加载服务端插件: ${parsed.componentId}`)
  }
}

const applyClientBundle = async (coreUrl: string, credential: string, manifest: BundleArtifact['manifest'], directory: string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestJson(`${coreUrl}/api/bundles/apply`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ manifest, artifactPath: directory }) })
    } catch (error) {
      if (!(error instanceof HttpResponseError) || error.responseStatus !== 503 || attempt >= 120) throw error
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
}

export async function installClientSourcePlugins(files: string[], coreUrl: string, credential: string): Promise<void> {
  for (const file of files) {
    const artifact = JSON.parse(await readFile(file, 'utf8')) as BundleArtifact
    const directory = resolve(file.slice(0, -5))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
    await applyClientBundle(coreUrl, credential, artifact.manifest, directory)
    console.log(`已加载客户端插件: ${artifact.manifest.id}`)
  }
}
