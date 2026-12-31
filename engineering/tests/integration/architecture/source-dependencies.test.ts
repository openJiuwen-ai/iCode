// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseReleaseRequest, releaseComponentIds } from '../../../release/src/release-request.js'
import { sourceDependencyDeclarations, validatePlannedDependencies, nextTestComponentVersion, sourceScopeComponents } from '../../../release/incremental-plan.js'
import { packTeamGroups } from '../../../../business/foundation/team-groups/src/client/pack.js'
import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import { packTeamCollaboration, packTeamCollaborationService } from '../../../../business/domain/team-collaboration/pack.js'

const range = '>=1.0.0-0 <2.0.0-0'
caseTest('source dependencies are read from the pinned source commit, including nested and server manifests', { category: 'unit', reason: 'Prevents a current checkout or hardcoded reverse map from changing a release plan.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-source-declarations-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { encoding: 'utf8' }).trim()
    git('init', '-q')
    const client = join(root, 'business/domain/custom/src/client/widget/manifest.json')
    const server = join(root, 'business/domain/custom/src/server-manifest.json')
    await mkdir(join(root, 'business/domain/custom/src/client/widget'), { recursive: true })
    await writeFile(client, JSON.stringify({ id: 'new-widget', dependencies: [{ componentId: 'new-service', range, host: 'service' }] }))
    await writeFile(server, JSON.stringify({ componentId: 'new-service' }))
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'source declaration')
    const commit = git('rev-parse', 'HEAD')
    await writeFile(client, JSON.stringify({ id: 'new-widget', dependencies: [] }))
    checkpoint.deepEqual(sourceDependencyDeclarations(commit, root), {
      'new-widget': [{ componentId: 'new-service', range, host: 'service' }], 'new-service': [],
    })
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
})

caseTest('compatible provider updates reuse consumers while invalid latest combinations require an explicit release action', { category: 'unit', reason: 'Includes minimum test builds, upper major boundary and absent providers without implicit republishing.' }, () => {
  const consumer = { componentId: 'consumer', version: '1.0.0', dependencies: [{ componentId: 'provider', range: '>=1.0.0-test.3 <2.0.0-0' }] }
  validatePlannedDependencies([consumer, { componentId: 'provider', version: '1.9.0-test.1' }])
  for (const version of ['1.0.0-test.2', '2.0.0-test.1', '2.0.0']) checkpoint.throws(
    () => validatePlannedDependencies([consumer, { componentId: 'provider', version }]), /release action required/,
  )
  checkpoint.throws(() => validatePlannedDependencies([consumer]), /latest selected missing/)
  checkpoint.equal(nextTestComponentVersion(['1.9.0-test.1'], '2.0.0'), '2.0.0-test.1')
  checkpoint.equal(nextTestComponentVersion(['2.0.0-test.1'], '2.0.0'), '2.0.0-test.2')
  checkpoint.throws(() => nextTestComponentVersion(['2.0.0-test.1'], '1.0.0'), /compatibility line explicitly/)
})

caseTest('client and server packers preserve authored ranges across different provider publication versions', { category: 'unit', reason: 'Checks the real emitted metadata rather than version-dependent packing arguments.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-pack-declarations-'))
  try {
    const client = await packTeamGroups('1.4.0-test.1', join(root, 'client.json'))
    const server = await packTeamGroupsService('1.8.0-test.1', join(root, 'server.json'))
    checkpoint.deepEqual(client.manifest.dependencies, JSON.parse(await readFile('business/foundation/team-groups/manifest.json', 'utf8')).client.dependencies)
    checkpoint.deepEqual(server.dependencies, JSON.parse(await readFile('business/foundation/team-groups/manifest.json', 'utf8')).service.dependencies)
    checkpoint.equal(client.manifest.version, '1.4.0-test.1')
    checkpoint.equal(server.version, '1.8.0-test.1')
    const collaboration = await packTeamCollaboration('1.2.0-test.1', join(root, 'collaboration.json'))
    const collaborationService = await packTeamCollaborationService('1.6.0-test.1', join(root, 'collaboration-server.json'))
    checkpoint.deepEqual(collaboration.manifest.dependencies, JSON.parse(await readFile('business/domain/team-collaboration/manifest.json', 'utf8')).client.dependencies)
    const versions = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components as Record<string, string>
    const dependencies = collaboration.manifest.dependencies ?? []
    const consumer = { componentId: collaboration.manifest.id, version: collaboration.manifest.version, dependencies }
    const providers = dependencies.map(({ componentId }) => ({ componentId, version: versions[componentId]! }))
    const withCore = (version: string) => [consumer, ...providers.map(provider => provider.componentId === 'client-core' ? { ...provider, version } : provider)]
    checkpoint.throws(() => validatePlannedDependencies(withCore('1.0.40-test.44009974092')), /team-collaboration.*requires client-core/)
    checkpoint.throws(() => validatePlannedDependencies(withCore('1.0.41')), /team-collaboration.*requires client-core/)
    validatePlannedDependencies(withCore('1.0.42-test.1'))
    validatePlannedDependencies(withCore('1.0.42'))
    checkpoint.deepEqual(collaborationService.dependencies, JSON.parse(await readFile('business/domain/team-collaboration/manifest.json', 'utf8')).service.dependencies)
    checkpoint.equal(collaborationService.componentId, 'team-collaboration-server')
    checkpoint.equal(collaborationService.database.schema, 'team_collaboration')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
})

caseTest('component build inputs preserve actual imports without republishing unrelated consumers', {
  category: 'harness', reason: 'Executes the release input graph regression against real source files and bounded fixture edits.',
}, () => {
  execFileSync('python3', ['-B', 'engineering/tests/unit/release/test_build_inputs.py'], { stdio: 'pipe' })
})

caseTest('retired tool management samples cannot enter a product release', { category: 'unit', reason: 'The samples are test fixtures; full-release inventory, source declarations and explicit scope must all exclude them.' }, () => {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const declarations = sourceDependencyDeclarations(commit)
  for (const id of ['sample-tool-management', 'sample-tool-management-server']) {
    checkpoint.ok(!releaseComponentIds.includes(id))
    checkpoint.equal(declarations[id], undefined)
    checkpoint.throws(() => parseReleaseRequest(['--ref', 'main', '--channel', 'test', '--scope', id]), /invalid or duplicate scoped component/)
  }
})

caseTest('development source version tags remain valid SemVer even for leading-zero numeric UUID prefixes', {
  category: 'unit', reason: 'Guards against SemVer 2.0.0 rejecting leading-zero all-digit prerelease identifiers derived from random UUID hex prefixes.',
}, async () => {
  const { valid } = await import('semver')
  const { formatDevSourceTag } = await import('../../../development/source-plugins.js')
  const { dependencySatisfied } = await import('../../../../framework/shared/dependencies/dependencies.js')
  const { packBuiltinSkill } = await import('../../../release/build/builtin-skills.js')
  for (const nonce of ['00000000-0000-4000-8000-000000000000', '01234567-89ab-4cde-8f01-23456789abcd', '09876543-abcd-4ef0-9123-456789abcdef', 'deadbeef-1234-4567-89ab-cdef01234567']) {
    const version = `1.0.26-dev.${formatDevSourceTag(1796189152000, nonce)}`
    checkpoint.equal(valid(version), version)
    checkpoint.ok(dependencySatisfied(version, '>=1.0.0-0 <2.0.0-0'))
  }
  const skill = await packBuiltinSkill(process.cwd(), 'teams-collaboration', `1.0.26-dev.${formatDevSourceTag(1796189152000, '01234567-89ab-4cde-8f01-23456789abcd')}`)
  checkpoint.equal(skill.componentId, 'skill-teams-collaboration')
  checkpoint.equal(valid(skill.version), skill.version)
})

caseTest('development source artifacts satisfy the same declared cross-host compatibility ranges', {
  category: 'harness', reason: 'Builds the actual source development inventory and checks its dependency closure, catching a uniform 1.x dev version on providers whose consumers require 2.x or 3.x.', timeout: 120000,
}, async () => {
  const { buildSourcePlugins } = await import('../../../development/source-plugins.js')
  const { dependencySatisfied } = await import('../../../../framework/shared/dependencies/dependencies.js')
  const { isClientPlatformId } = await import('../../../release/contracts/client-platform.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-source-assembly-'))
  const keys = ['ICODE_DATA_DIR', 'ICODE_BUILTIN_SKILL_VERSIONS', 'ICODE_DEV_TEST_USERS_FILE', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    for (const key of keys) delete process.env[key]
    process.env.ICODE_DATA_DIR = join(root, 'isolated-client')
    process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'true'
    process.env.ICODE_CHRYS_ARCHIVE_ORIGIN = 'https://source-assembly.example.invalid'
    process.env.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE = join(root, 'archive-public-key.pem')
    process.env.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE = join(root, 'archive-token')
    const files = await buildSourcePlugins(root)
    const artifacts: Array<{ id: string; version: string; dependencies: Array<{ componentId: string; range: string; optional?: boolean }> }> = []
    for (const file of [...files.server, ...files.client]) {
      const packed = JSON.parse(await readFile(file, 'utf8')), declaration = packed.manifest ?? packed
      artifacts.push({ id: declaration.id ?? declaration.componentId, version: declaration.version, dependencies: declaration.dependencies ?? [] })
    }
    const declarations = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components as Record<string, string>
    const available = new Map(artifacts.map(artifact => [artifact.id, artifact.version]))
    for (const [id, version] of Object.entries(JSON.parse(process.env.ICODE_BUILTIN_SKILL_VERSIONS!))) available.set(id, String(version))
    for (const artifact of artifacts) for (const dependency of artifact.dependencies) {
      const provider = available.get(dependency.componentId) ?? (isClientPlatformId(dependency.componentId) ? declarations[dependency.componentId] : undefined)
      if (dependency.optional && !provider) continue
      checkpoint.ok(dependencySatisfied(provider, dependency.range), `${artifact.id} requires ${dependency.componentId}@${dependency.range}; built ${provider}`)
    }
    checkpoint.ok(available.has('chrys-release-catalog-server'))
    checkpoint.ok(available.get('enterprise-connections-server')?.startsWith('2.'))
    checkpoint.ok(available.get('team-groups-server')?.startsWith('2.'))
    checkpoint.ok(available.get('account-access-server')?.startsWith('4.0.'))
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('complete publication catalog roots include authored dependencies without selecting unrelated component families', {
  category: 'harness', reason: 'Uses the real frozen source inventory and declarations shared by the planner and registry query, keeping cross-host dependencies while narrowing server discovery.',
}, () => {
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const select = (scope: string) => sourceScopeComponents(parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', scope]), source)
  const server = select('server-full'), client = select('client-full')
  checkpoint.ok(server.initial.includes('business-host'))
  checkpoint.ok(server.initial.includes('team-collaboration-server'))
  checkpoint.equal(server.initial.includes('client-core'), false)
  checkpoint.equal(server.initial.includes('team-collaboration'), false)
  checkpoint.ok(client.initial.includes('client-core'))
  checkpoint.ok(client.initial.includes('team-collaboration'))
  checkpoint.ok(client.initial.includes('team-collaboration-server'), 'client contract requires its service dependency')
  for (const selection of [client, server]) for (const id of selection.initial) {
    for (const dependency of selection.sourceDeclarations[id]?.dependencies ?? []) {
      if (selection.sourceIds.includes(dependency.componentId)) checkpoint.ok(selection.initial.includes(dependency.componentId))
    }
  }
  for (const scope of ['all', 'catalog']) checkpoint.deepEqual(new Set(select(scope).initial), new Set(server.sourceIds))
  console.log(`Source query roots: all=${server.sourceIds.length}, server-full=${server.initial.length}, client-full=${client.initial.length}`)
})
