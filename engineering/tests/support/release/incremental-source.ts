// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after } from 'node:test'
import { builtinSkillNames, packBuiltinSkill } from '../../../release/build/builtin-skills.js'
import { checkedBuiltinSkill } from '../../../../framework/shared/plugin-validation/builtin-skills.js'
import { clientInstallPlatforms } from '../../../release/contracts/client-install.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import type { CombinationMember } from '../../../release/contracts/release-combination.js'
import { createIncrementalPlan as productIncrementalPlan, sourceDependencyDeclarations } from '../../../release/incremental-plan.js'
import { batchBytes, batchRevision, type PublicationBatch } from "../../../release/src/publication-batch.js"
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import { combinationId } from '../../../release/src/release-combination.js'
import { releaseComponentIds } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'

const originalDirectory = process.cwd()

const sourceDirectory = mkdtempSync(join(tmpdir(), 'icode-incremental-source-'))

const checkout = join(sourceDirectory, 'checkout')
const objects = join(sourceDirectory, 'objects')
mkdirSync(objects, { recursive: true })
const commonObjects = resolve(originalDirectory, execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim(), 'objects')

const sourceEnvironment = { ...process.env, GIT_INDEX_FILE: join(sourceDirectory, 'index'),
  GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: commonObjects,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }

try {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env: sourceEnvironment }).trim()
  const parent = git('rev-parse', 'HEAD')
  git('read-tree', parent)
  git('add', '-A', '--', '.')
  const snapshot = execFileSync('git', ['commit-tree', git('write-tree'), '-p', parent], { encoding: 'utf8', env: sourceEnvironment, input: 'isolated current release source fixture\n' }).trim()
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', originalDirectory, checkout])
  appendFileSync(join(checkout, '.git/objects/info/alternates'), `${objects}\n`)
  execFileSync('git', ['-C', checkout, 'checkout', '--quiet', '--detach', snapshot])
  execFileSync('git', ['-C', checkout, 'update-ref', 'refs/remotes/origin/main', snapshot])
  symlinkSync(join(originalDirectory, 'node_modules'), join(checkout, 'node_modules'), 'junction')
  process.chdir(checkout)
} catch (error) { rmSync(sourceDirectory, { recursive: true, force: true }); throw error }

after(() => { process.chdir(originalDirectory); rmSync(sourceDirectory, { recursive: true, force: true }) })

const nextCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

function sourceFixture(base: string, changes: Record<string, string | null>, replace = false): string {
  const directory = mkdtempSync(join(tmpdir(), 'icode-source-fixture-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env }).trim()
  try {
    git('read-tree', base)
    for (const [path, suffix] of Object.entries(changes)) {
      if (suffix === null) { git('update-index', '--force-remove', path); continue }
      const content = replace || path === 'engineering/release/versions.json' ? suffix : `${git('show', `${base}:${path}`)}\n${suffix}\n`
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { encoding: 'utf8', env, input: content }).trim()
      git('update-index', '--add', '--cacheinfo', `100644,${blob},${path}`)
    }
    const tree = git('write-tree')
    return execFileSync('git', ['commit-tree', tree, '-p', base], { encoding: 'utf8', env, input: 'isolated release source fixture\n' }).trim()
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

const oldCommit = sourceFixture(nextCommit, Object.fromEntries([
  'framework/client/core/src/entry/client-core.ts', 'framework/client/daemon/src/entry/client-daemon.ts', 'framework/client/gateway/src/server.ts',
  'framework/client/ui/src/app.tsx', 'framework/client/cli/src/index.ts', 'framework/client/installation/src/platform-command.ts', 'console/src/index.ts',
].map(path => [path, '// previous implementation fixture'])))

const initialDeclarationCommit = nextCommit

const currentDeclarations = JSON.parse(execFileSync('git', ['show', `${nextCommit}:engineering/release/versions.json`], { encoding: 'utf8' })) as {
  deliveryVersion: string
  components: Record<string, string>
}

const legacyCommit = sourceFixture(nextCommit, { 'business/foundation/account-access/src/client/pack.ts': null })

const builtAt = '2026-09-10T00:00:00Z'

const runtimeBytes = Buffer.from('verified-engine')

const runtimes = clientInstallPlatforms.map(platform => ({ componentId: 'chrys-engine', platform, version: '2.0.0', fileName: 'runtime.tar.gz', size: runtimeBytes.length, sha256: sha256(runtimeBytes) }))

async function createIncrementalPlan(...args: Parameters<typeof productIncrementalPlan>): ReturnType<typeof productIncrementalPlan> {
  const [root, request, sourceCommit, options] = args
  if (request.channel !== 'test' || request.testIteration !== undefined || options?.buildNumber) return productIncrementalPlan(...args)
  const catalog = options?.catalog ?? await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: options?.metadataOnly })
  const versions = [...Object.values(catalog.releases).flatMap(value => Object.keys(value)),
    ...Object.values(catalog.combinations).flatMap(value => value.version ? [value.version] : [])]
  const highest = versions.reduce((value, version) => {
    const suffix = /-test\.(\d+)$/.exec(version)?.[1]
    return suffix && BigInt(suffix) > value ? BigInt(suffix) : value
  }, 0n)
  return productIncrementalPlan(root, request, sourceCommit, { ...options, buildNumber: String(highest + 1n) })
}

async function baseline(root: string, options: { version?: string; componentVersions?: Record<string, string>; channel?: 'prod' | 'test'; ref?: string; sourceCommit?: string; operationKey?: string; withDependencies?: boolean; exclude?: string[]; extraIds?: string[]; projectDefault?: boolean } = {}) {
  const source = { ref: options.ref ?? 'main', commit: options.sourceCommit ?? oldCommit }
  const componentIds = [...releaseComponentIds.filter(id => !options.exclude?.includes(id)), ...(options.extraIds ?? [])]
  const dependencies = options.withDependencies ? sourceDependencyDeclarations(source.commit) : {}
  const skillIds = new Set<string>(builtinSkillNames.map(name => `skill-${name}`))
  const members: CombinationMember[] = []
  const files: PublicationBatch['files'] = []
  await mkdir(join(root, 'batches'), { recursive: true })
  await mkdir(join(root, 'sha256'), { recursive: true })
  await mkdir(join(root, 'client-sha256'), { recursive: true })
  await writeFile(join(root, 'client-sha256', sha256(runtimeBytes)), runtimeBytes)
  for (const id of [...componentIds, 'server-install']) {
    const version = options.componentVersions?.[id] ?? (['mcp-market', 'skill-market'].includes(id)
      ? `${currentDeclarations.components[id]!}${options.version?.match(/-test\..+$/)?.[0] ?? ''}`
      : options.version ?? (id === 'team-groups-server' ? currentDeclarations.components[id]!
        : options.withDependencies && Object.hasOwn(currentDeclarations.components, id) ? currentDeclarations.components[id]!
        : '1.0.0'))
    const artifactName = id === 'control-cli' ? 'icode-teams-control.js' : 'artifact.json'
    const skillName = builtinSkillNames.find(name => id === `skill-${name}`)
    const packedSkill = skillName ? await packBuiltinSkill(process.cwd(), skillName, version) : undefined
    const skill = packedSkill ? checkedBuiltinSkill({ ...packedSkill, dependencies: dependencies[id] ?? [] }) : undefined
    const artifact = id === 'control-cli'
      ? Buffer.from('#!/usr/bin/env node\nconsole.log("fixture Control CLI")\n')
      : Buffer.from(JSON.stringify(skill ?? { componentId: id, version,
        files: ['account-access', 'team-groups'].includes(id) ? { 'business.js': Buffer.from(id).toString('base64') } : {} }))
    const digest = sha256(artifact)
    const directory = join(root, 'releases', id, version)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, artifactName), artifact)
    await writeFile(join(root, 'sha256', digest), artifact)
    if (clientPlatformIds.includes(id as typeof clientPlatformIds[number])) await writeFile(join(root, 'client-sha256', digest), artifact)
    const metadata = { componentId: id, version, source, builtAt, publisher: 'test', hostApi: skillIds.has(id) ? 'skill-v1' : id === 'server-install' ? 'server-install-v1' : id === 'server-runtime' ? 'server-runtime-v1' : id === 'server-deployment' ? 'server-deployment-v1' : id === 'control-cli' ? 'operator-cli-v1' : ['control-host', 'business-host'].includes(id) ? 'server-host-v1' : id === 'account-access-server' && options.withDependencies ? 'server-v3' : id.includes('server') ? 'server-v2' : 'component-v1',
      artifact: artifactName, sha256: digest, size: artifact.length, dependencies: skill?.dependencies ?? dependencies[id] ?? [] }
    const raw = Buffer.from(JSON.stringify(metadata)), metadataSha256 = sha256(raw)
    await writeFile(join(directory, 'manifest.json'), raw)
    files.push({ path: `releases/${id}/${version}/${artifactName}`, size: artifact.length, sha256: digest },
      { path: `releases/${id}/${version}/manifest.json`, size: raw.length, sha256: metadataSha256 })
    members.push({ componentId: id, version, sha256: digest, metadataSha256, source, builtAt, hostApi: metadata.hostApi, dependencies: metadata.dependencies })
  }
  const version = options.version ?? '1.0.0'
  const bom = { product: 'icode-teams-client', version, components: clientPlatformIds.map(componentId => ({ componentId, version: members.find(member => member.componentId === componentId)!.version })) }
  const bootstrapPlatforms: Record<string, { files: Record<string, { sha256: string; size: number }> }> = {}
  for (const platform of clientInstallPlatforms) {
    const records: Record<string, { sha256: string; size: number }> = {}
    for (const name of ['app.zip', platform === 'win32-x64' ? 'runtime.zip' : 'runtime.tar.gz', 'SHA256SUMS.txt']) {
      const bytes = Buffer.from(`${platform}/${name}`), digest = sha256(bytes)
      const directory = join(root, 'releases/bootstrap', version, platform)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, name), bytes)
      await writeFile(join(root, 'sha256', digest), bytes)
      await writeFile(join(root, 'client-sha256', digest), bytes)
      files.push({ path: `releases/bootstrap/${version}/${platform}/${name}`, size: bytes.length, sha256: digest })
      records[name] = { sha256: digest, size: bytes.length }
    }
    bootstrapPlatforms[platform] = { files: records }
  }
  for (const [id, name, raw] of [
    ['platform', 'bom.json', JSON.stringify(bom)],
    ['bootstrap', 'manifest.json', JSON.stringify({ schemaVersion: 1, version, source, builtAt, bom, platforms: bootstrapPlatforms })],
  ]) {
    const directory = join(root, 'releases', id, version), bytes = Buffer.from(raw), digest = sha256(bytes)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, name), bytes)
    files.push({ path: `releases/${id}/${version}/${name}`, size: bytes.length, sha256: digest })
    members.push({ componentId: id, version, sha256: digest, metadataSha256: digest, source, builtAt, hostApi: 'package-v1', dependencies: [] })
  }
  const content = { schemaVersion: 1 as const, channel: options.channel ?? 'prod', source, version, scope: 'all', operationKey: options.operationKey ?? 'd'.repeat(64), projectDefault: options.projectDefault ?? true,
    createdAt: builtAt, members: members.sort((a, b) => a.componentId.localeCompare(b.componentId)), runtimes: runtimes.map(item => ({ ...item, componentId: 'chrys-engine' as const })) }
  const combination = { ...content, id: combinationId(content) }
  const componentVersions = Object.fromEntries(members
    .filter(member => !['platform', 'bootstrap', 'server-install'].includes(member.componentId) && member.version !== version)
    .map(member => [member.componentId, member.version]))
  const batch: PublicationBatch = { schemaVersion: 1, scope: 'all', version, sourceCommit: source.commit,
    components: [...componentIds, 'server-install', 'platform', 'bootstrap'], combination,
    ...(Object.keys(componentVersions).length ? { componentVersions } : {}),
    files: files.sort((a, b) => a.path.localeCompare(b.path)) }
  await writeFile(join(root, 'batches', `${batchRevision(batch)}.json`), batchBytes(batch))
  return combination
}
export { baseline,builtAt,checkout,createIncrementalPlan,currentDeclarations,initialDeclarationCommit,legacyCommit,nextCommit,oldCommit,runtimes,sourceDirectory,sourceFixture }
