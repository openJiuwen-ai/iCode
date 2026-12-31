// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertFrozenReleaseMember } from './src/release-combination.js'
import { lstat, mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sha256 } from './src/releases.js'
import type { IncrementalPlan } from './incremental-plan.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { materializeNpmRelease } from './npm-publication.js'
import { tmpdir } from 'node:os'
import { forEachReleaseItem } from './src/bounded-work.js'
import { checkedBuiltinSkill } from '../../framework/shared/plugin-validation/builtin-skills.js'

async function writeReusedFile(file: string, bytes: Buffer) {
  let existing = false
  try { const stat = await lstat(file); if (!stat.isFile()) throw new Error(`invalid reused output: ${file}`); existing = true }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (existing) {
    if (!(await readFile(file)).equals(bytes)) throw new Error(`reused output content mismatch: ${file}`)
    return
  }
  await writeFile(file, bytes, { flag: 'wx' })
}

const [root, planFile, ...args] = process.argv.slice(2)
if (!root || !planFile) throw new Error('usage: materialize-reused WORK_DIRECTORY PLAN_FILE --registry REGISTRY | --assemble-only')
const telemetry = setupTelemetry({ serviceName: 'npm-release-reuse' })
const scratch = await mkdtemp(join(tmpdir(), 'npm-release-reuse-'))
try {
  const input = await npmRegistryArguments(args, telemetry.observe)
  if (input.args.length) throw new Error('unexpected materialization arguments')
  const plan = JSON.parse(await readFile(planFile, 'utf8')) as IncrementalPlan
  if (plan.schemaVersion !== 1) throw new Error('invalid release plan')
  const catalog = input.registry ? await fetchNpmReleaseCatalog(input.registry, undefined, { releases: plan.reuse }) : undefined
  const fullPackage = ['all', 'client-full', 'server-full'].includes(plan.request.scope)
  const paths: Record<string, string> = {
    'control-cli': 'control-cli/index.js',
    'account-access': 'plugins/account-access/artifact.json',
    'account-access-server': 'plugins/account-access/server-artifact.json',
    'team-groups': 'plugins/team-groups/artifact.json',
    'team-groups-server': 'plugins/team-groups/server-artifact.json',
    'team-collaboration': 'plugins/team-collaboration/artifact.json',
    'team-collaboration-server': 'plugins/team-collaboration/server-artifact.json',
    'auth-management': 'plugins/auth-management/artifact.json',
    'auth-management-server': 'plugins/auth-management/server-artifact.json',
    'agent-management': 'plugins/agent-management/artifact.json',
    'hook-management': 'plugins/hook-management/artifact.json',
    'hook-writer-git': 'plugins/hook-writer-git/artifact.json',
    'agent-resources': 'plugins/agent-resources/artifact.json',
    'agent-resources-server': 'server-plugins/agent-resources-server/artifact.json',
    'mcp-market': 'plugins/mcp-market/artifact.json',
    'skill-market': 'plugins/skill-market/artifact.json',
    'agent-adapter-icode': 'plugins/agent-adapter-icode/artifact.json',
    'agent-adapter-codex': 'plugins/agent-adapter-codex/artifact.json',
    'agent-adapter-opencode': 'plugins/agent-adapter-opencode/artifact.json',
    'agent-adapter-pi': 'plugins/agent-adapter-pi/artifact.json',
    'agent-adapter-dsh': 'plugins/agent-adapter-dsh/artifact.json',
    'agent-adapter-claude-code': 'plugins/agent-adapter-claude-code/artifact.json',
    'agent-adapter-agy': 'plugins/agent-adapter-agy/artifact.json',
    'agent-execution': 'plugins/agent-execution/artifact.json',
    'chrys-release-catalog-server': 'plugins/agent-management/server-artifact.json',
    'code-attribution': 'plugins/code-attribution/artifact.json',
    'code-attribution-server': 'server-plugins/code-attribution-server/artifact.json',
    'data-access': 'plugins/data-access/artifact.json',
    'data-access-server': 'server-plugins/data-access-server/artifact.json',
    'data-platform': 'plugins/data-platform/artifact.json',
    'data-platform-server': 'server-plugins/data-platform-server/artifact.json',
    'session-management': 'plugins/session-management/artifact.json',
    'session-management-server': 'server-plugins/session-management-server/artifact.json',
    'project-management': 'plugins/project-management/artifact.json',
    'project-management-server': 'server-plugins/project-management-server/artifact.json',
    'workflow-designer': 'plugins/workflow-designer/artifact.json',
    'collaboration-workflow': 'plugins/collaboration-workflow/artifact.json', 'collaboration-workflow-server': 'plugins/collaboration-workflow/server-artifact.json',
  }
  const reused = (fullPackage ? plan.reuse : []).filter(item => !['platform', 'bootstrap', 'server-install', 'server-runtime', 'server-deployment'].includes(item.componentId))
  if (input.registry) await forEachReleaseItem(reused, async item => {
    const release = catalog?.catalog.releases[item.componentId]?.[item.version] as import('./contracts/releases.js').ReleaseManifest | undefined
    if (!release || !item.reuse || !release.npmArtifact) throw new Error(`reused metadata missing: ${item.componentId}`)
    assertFrozenReleaseMember(release, item.reuse)
    if (JSON.stringify(release.npmArtifact) !== JSON.stringify(item.reuse.npmArtifact)) throw new Error(`reused npm identity mismatch: ${item.componentId}`)
    await materializeNpmRelease(input.registry!, release as Parameters<typeof materializeNpmRelease>[1], join(scratch, item.componentId))
  })
  for (const item of reused) {
    const member = item.reuse
    if (!member) throw new Error(`missing reuse proof: ${item.componentId}`)
    if (['platform', 'bootstrap', 'server-install', 'server-runtime', 'server-deployment'].includes(item.componentId)) continue
    const directory = join(root, 'releases', item.componentId, item.version)
    const metadata = input.registry ? catalog?.catalog.releases[item.componentId]?.[item.version]
      : JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    if (!metadata || typeof metadata !== 'object') throw new Error(`reused metadata missing: ${item.componentId}`)
    const release = metadata as import('./contracts/releases.js').ReleaseManifest
    assertFrozenReleaseMember(release, member, input.registry ? undefined : sha256(await readFile(join(directory, 'manifest.json'))))
    if (input.registry && (!release.npmArtifact || JSON.stringify(release.npmArtifact) !== JSON.stringify(member.npmArtifact))) throw new Error(`reused npm identity mismatch: ${item.componentId}`)
    if (release.componentId !== item.componentId || release.version !== item.version || release.sha256 !== member.sha256 || release.source?.commit !== member.source.commit) throw new Error(`reused metadata mismatch: ${item.componentId}`)
    const artifact = await readFile(input.registry ? join(scratch, item.componentId) : join(directory, release.artifact))
    if (sha256(artifact) !== member.sha256) throw new Error(`reused artifact checksum mismatch: ${item.componentId}`)
    const target = paths[item.componentId] ?? `components/${item.componentId}/artifact.json`
    await mkdir(dirname(join('dist', target)), { recursive: true })
    await writeReusedFile(join('dist', target), artifact)
    if (item.componentId === 'control-cli') {
      if (!artifact.toString('utf8', 0, 64).startsWith('#!/usr/bin/env node\n')) throw new Error('invalid reused Control CLI executable')
      continue
    }
    if (release.hostApi === 'skill-v1') {
      const skill = checkedBuiltinSkill(JSON.parse(artifact.toString('utf8')))
      if (skill.componentId !== item.componentId || skill.version !== item.version) throw new Error(`reused Skill identity mismatch: ${item.componentId}`)
      continue
    }
    const packed = JSON.parse(artifact.toString('utf8'))
    if (!packed.files) continue
    if (typeof packed.files !== 'object' || Array.isArray(packed.files)) throw new Error(`invalid reused package files: ${item.componentId}`)
    const unpackStandalone = item.componentId.startsWith('client-') || ['control-host', 'business-host'].includes(item.componentId)
    for (const [name, encoded] of Object.entries(packed.files)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9/.-]*$/.test(name) || name.split('/').includes('..') || typeof encoded !== 'string') throw new Error(`invalid reused package path: ${name}`)
      if (!unpackStandalone) continue
      const output = join('dist', name)
      await mkdir(dirname(output), { recursive: true })
      await writeReusedFile(output, Buffer.from(encoded, 'base64'))
    }
  }
  console.log(JSON.stringify({ ok: true, reused: plan.reuse.length }))

} finally { await telemetry.shutdown(); await rm(scratch, { recursive: true, force: true }) }
