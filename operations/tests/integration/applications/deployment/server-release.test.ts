// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { describePlugin } from '../../../../../engineering/release/plugin-release.js'
import { bootstrapComponentIds } from '../../../../applications/deployment/install/server/bootstrap-candidates.js'
import { serverReleaseSelectionId } from '../../../../../engineering/release/src/server-release-selection.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { promotedCatalog, localCatalogMetadata } from '../../../support/applications/deployment/promoted-catalog.js'
import { boundedCatalogDiscovery } from '../../../support/applications/deployment/bounded-catalog.js'
import { checkedMainCandidate, mainCandidateId } from '../../../../../engineering/release/src/main-candidate.js'
import { combinationId } from '../../../../../engineering/release/src/release-combination.js'
import { fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTeamsServer } from '../../../../../console/src/server.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../../devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'

import type { DeploymentInstruction, HostPlanReceipt } from '../../../../applications/deployment/contracts/deployment-plan.js'
import { publishHostCombination } from '../../../support/applications/deployment/host-release-combination.js'
import { hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { businessRuntimeIdentity } from '../../../../../engineering/tests/support/release/business-runtime-identity.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { writeDockerImageArchive } from '../../../../../engineering/tests/support/release/docker-image-archive.js'
import { assembleServerDeploymentArchive } from '../../../../../engineering/release/src/server-deployment.js'
import { installServer } from '../../../../applications/deployment/install/server/install-server.js'
import { recoverServerInstall, serverInstallStatus } from '../../../../applications/deployment/install/server/install-recovery.js'
import { execFileSync } from 'node:child_process'
import { symlink, readlink } from 'node:fs/promises'
import { deploymentFields } from '../../../../applications/deployment/src/delivery/deployment-checkpoint.js'
import { pruneHostProgramVersions } from '../../../../applications/deployment/src/program-retention.js'

caseTest('catalog installer resumes its original candidate after bounded discovery advances and rejects missing, withdrawn or corrupt originals', { category: 'harness', reason: 'Uses real ZIPs, npm tree archives and the production installer against a controlled committed head; exercises preserved application identities and rollback without changing a shared host.', skip: process.platform === 'win32' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'catalog-server-consumer-'))
  let publication: Awaited<ReturnType<typeof promotedCatalog>> | undefined
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  try {
    const root = join(temporary, 'root'), state = join(temporary, 'state'), systemdDir = join(temporary, 'systemd'), payload = join(temporary, 'payload')
    const fixtureCompose = ['services:', '  business:', '    image: ${ICODE_TEAMS_IMAGE:?required}',
      '    env_file: ["${ICODE_DEPLOYMENT_ROOT:?required}/components/business-host/identity.env"]',
      '    volumes: ["${ICODE_STATE_ROOT:?required}/business:/var/lib/icode-teams/business"]',
      '  control:', '    image: ${ICODE_TEAMS_IMAGE:?required}',
      '    env_file: ["${ICODE_DEPLOYMENT_ROOT:?required}/components/control-host/identity.env"]',
      '    environment:', '      ICODE_MAIN_CANDIDATE_FILE: "${ICODE_MAIN_CANDIDATE_FILE:-}"',
      '    mem_limit: "${ICODE_CONTROL_MEMORY_LIMIT:?required}"',
      '    volumes: ["${ICODE_STATE_ROOT:?required}/control:/var/lib/icode-teams/control"]', ''].join('\n')
    const names = ['compose.yaml', 'icode-teams-updater@.service', 'install-server.js', 'install-updater.js', 'server-updater.js'] as const
    const inputs = Object.fromEntries(await Promise.all(names.map(async name => { const file = join(temporary, name); await writeFile(file, name === 'compose.yaml' ? fixtureCompose : name); return [name, file] }))) as Record<typeof names[number], string>
    const archive = join(temporary, 'server-deployment.zip')
    await assembleServerDeploymentArchive(payload, archive, '1.0.0', inputs)
    const runtimeDirectory = join(temporary, 'runtime'); await mkdir(runtimeDirectory)
    await writeDockerImageArchive(join(runtimeDirectory, 'image.tar')); await writeDockerImageArchive(join(runtimeDirectory, 'image-arm64.tar'), 'arm64')
    const image = 'registry.example/teams@sha256:' + 'a'.repeat(64)
    await writeFile(join(runtimeDirectory, 'runtime.json'), JSON.stringify({ schemaVersion: 1, version: '1.0.0', contract: 'server-runtime-v1', images: {
      x64: { image, archive: 'image.tar', sha256: digest(await readFile(join(runtimeDirectory, 'image.tar'))) },
      arm64: { image, archive: 'image-arm64.tar', sha256: digest(await readFile(join(runtimeDirectory, 'image-arm64.tar'))) },
    } }))
    const runtimeArchive = join(temporary, 'server-runtime.zip')
    execFileSync('zip', ['-X', '-q', runtimeArchive, 'runtime.json', 'image.tar', 'image-arm64.tar'], { cwd: runtimeDirectory })
    const materials = { ...fixtureRelease('server-deployment', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-deployment-v1' }), artifact: 'server-deployment.zip', size: (await readFile(archive)).length, sha256: digest(await readFile(archive)), serverRuntime: 'server-runtime-v1' }
    const runtime = { ...fixtureRelease('server-runtime', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-runtime-v1' }), artifact: 'server-runtime.zip', size: (await readFile(runtimeArchive)).length, sha256: digest(await readFile(runtimeArchive)) }
    const controlArtifact = join(temporary, 'control-host.json'), controlBytes = Buffer.from(JSON.stringify({ componentId: 'control-host', version: '2.1.11', files: { 'server/index.js': Buffer.from('new Control understands resource dependencies').toString('base64') } }))
    await writeFile(controlArtifact, controlBytes)
    const businessArtifact = join(temporary, 'business-host.json'), businessBytes = Buffer.from(JSON.stringify({ componentId: 'business-host', version: '2.1.11', files: { 'business/index.js': Buffer.from('new Business understands optional GitHub declarations').toString('base64') } }))
    await writeFile(businessArtifact, businessBytes)
    const hosts = ['control-host', 'business-host'].map(id => ({ ...fixtureRelease(id, '2.1.11', [], { type: 'platform', hostApi: 'server-host-v1' }), sha256: digest(id === 'control-host' ? controlBytes : businessBytes), serverRuntime: 'server-runtime-v1' }))
    const cli = fixtureRelease('control-cli', '1.0.0', [], { hostApi: 'operator-cli-v1', type: 'platform' })
    const releases = [runtime, materials, ...hosts, cli]
    publication = await promotedCatalog(temporary, { schemaVersion: 2, revision: '0'.repeat(64), platform: {}, bootstrap: {}, features: {}, combinations: {}, releases: Object.fromEntries(releases.map(r => [r.componentId, { [r.version]: r }])) }, Object.fromEntries(releases.map(r => [r.componentId, r.version])), undefined, 'catalog')
    const candidate = publication.candidate
    await mkdir(join(root, 'config'), { recursive: true }); await mkdir(join(root, 'deployments', 'old'), { recursive: true }); await mkdir(systemdDir)
    await writeFile(join(root, 'config', `${candidate.id}.json`), JSON.stringify(candidate))
    await writeFile(join(root, 'deployments', 'old', 'compose.yaml'), fixtureCompose); await symlink('deployments/old', join(root, 'current'))
    const originalHosts = Object.fromEntries(['control', 'business'].map(role => {
      const componentId = `${role}-host`, version = '2.1.10'
      const bytes = Buffer.from(JSON.stringify({ componentId, version, files: { 'index.js': Buffer.from(`original ${role} Host`).toString('base64') } }))
      const sha256 = digest(bytes)
      return [role, { componentId, version, sha256, identity: `ICODE_COMPONENT_VERSION=${version}\nICODE_COMPONENT_SHA256=${sha256}\n` }]
    }))
    for (const role of ['control', 'business']) {
      await mkdir(join(state, role), { recursive: true }); await writeFile(join(state, role, 'retained'), `private ${role} state`)
      const original = originalHosts[role]!, directory = join(root, 'components', `${role}-host`, 'releases', original.sha256)
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'index.js'), `original ${role} Host`)
      await writeFile(join(directory, '.program-release.json'), JSON.stringify({ componentId: original.componentId, version: original.version, sha256: original.sha256 }))
      await symlink(`releases/${original.sha256}`, join(root, 'components', `${role}-host`, 'current'))
      await writeFile(join(root, 'components', `${role}-host`, 'identity.env'), original.identity)
      await writeFile(join(root, 'components', `${role}-host`, 'program-selection.json'), JSON.stringify({ schemaVersion: 1, componentId: original.componentId,
        current: { componentId: original.componentId, version: original.version, sha256: original.sha256 }, previous: null }, null, 2) + '\n')
    }
    const secret = join(temporary, 'secret'); await writeFile(secret, 'fixture-secret', { mode: 0o600 })
    const config = join(temporary, 'stack.env')
    const values = { ICODE_DEPLOYMENT_ENVIRONMENT: 'test', ICODE_INSTANCE_PURPOSE: 'main', ICODE_MAIN_CANDIDATE_FILE: `/run/icode-instance/${candidate.id}.json`,
      ICODE_STATE_ROOT: state, ICODE_NPM_REGISTRY: publication.config.registry, ICODE_NPM_TOKEN_FILE: secret, ICODE_PG_URL: 'postgresql://fixture:fixture@127.0.0.1/fixture',
      ICODE_RELEASE_ROOT: join(temporary, 'releases'), ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: join(temporary, 'archive'), ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE: secret,
      ICODE_CONTROL_URL: 'http://127.0.0.1:1', ICODE_BUSINESS_HEALTH_URL: 'http://127.0.0.1:2/health',
      ICODE_PLUGIN_POLICY: JSON.stringify({ defaults: [], disabled: [], config: {} }), ICODE_TEAMS_IMAGE: image, ICODE_DEPLOYMENT_ROOT: root,
      ICODE_CONTROL_MEMORY_LIMIT: '1g',
      ICODE_SERVER_RUNTIME_VERSION: '1.0.0', ICODE_SERVER_RUNTIME_SHA256: runtime.sha256, ICODE_SERVER_INSTALL_MATERIALS: 'b'.repeat(64) }
    await writeFile(config, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n'))
    await writeFile(join(root, 'stack.env'), await readFile(config))
    const options = { root, state, systemdDir, payload, archive, config, environment: 'main' as const, release: candidate.combination.version!,
      catalogUpdate: { runtimeArchive, runtimeRelease: candidate.components.find(item => item.release.componentId === 'server-runtime')!.release, materialsRelease: candidate.components.find(item => item.release.componentId === 'server-deployment')!.release } }
    const calls: string[][] = []
    const execute = async (program: string, args: string[]) => { calls.push([program, ...args]); if (args.includes('ps')) return 'control\nbusiness\n'; if (args.includes('show')) return 'inactive\n'; if (args.includes('--format')) return process.arch === 'arm64' ? 'arm64\n' : 'amd64\n' }
    for (const environment of ['test', 'prod', 'invalid'] as const) await checkpoint.rejects(installServer({ ...options, environment: environment as 'test', dryRun: true }, execute), /installation profile|purpose|environment/)
    await checkpoint.rejects(installServer({ ...options, root: undefined, state: undefined, dryRun: true }, execute), /state-preserving relocation/)
    await installServer({ ...options, dryRun: true }, execute)
    checkpoint.equal(calls.length, 0)
    const expose = await boundedCatalogDiscovery(publication.server, publication.config, temporary)
    await expose(publication.catalog, candidate.id)
    await installServer({ ...options, dryRun: true }, execute)
    const { id: _combinationId, ...combinationBody } = candidate.combination
    const nextCombinationBody = { ...combinationBody, version: '1.0.1', operationKey: 'c'.repeat(64), createdAt: '2026-10-24T00:00:00Z' }
    const nextCombination = { ...nextCombinationBody, id: combinationId(nextCombinationBody) }
    const { id: _candidateId, ...candidateBody } = candidate
    const nextBody = { ...candidateBody, combination: nextCombination, createdAt: nextCombination.createdAt }
    const next = checkedMainCandidate({ ...nextBody, id: mainCandidateId(nextBody) })
    const advanced = structuredClone(publication.catalog)
    advanced.combinations[nextCombination.id] = nextCombination
    advanced.environmentReleases!.main[next.id] = next
    await expose(advanced, next.id)
    const discovered = (await fetchNpmReleaseCatalog(publication.config))!.catalog
    checkpoint.deepEqual(Object.keys(discovered.environmentReleases!.main), [next.id], 'C1 must be absent from default discovery for this recovery regression')
    await installServer({ ...options, dryRun: true }, execute)
    checkpoint.equal(calls.length, 0, 'the exact historical candidate is admitted without issuing installation commands')
    for (const fault of ['missing', 'withdrawn', 'candidate-corrupt', 'closure-missing'] as const) {
      const invalid = structuredClone(advanced)
      if (fault === 'missing') delete invalid.environmentReleases!.main[candidate.id]
      if (fault === 'withdrawn') invalid.withdrawn = [{ channel: 'test', componentId: 'business-host', version: hosts[1]!.version, reason: 'current root withdrawal', at: next.createdAt }]
      if (fault === 'candidate-corrupt') invalid.environmentReleases!.main[candidate.id]!.publication.planSha256 = '1'.repeat(64)
      if (fault === 'closure-missing') delete invalid.combinations[candidate.combination.id]
      await expose(invalid, next.id)
      await checkpoint.rejects(installServer(options, execute), /trusted main admission|withdrawn|candidate|digest|missing/, fault)
      checkpoint.equal(calls.length, 0, `${fault} must fail before installation side effects`)
      checkpoint.equal(await readlink(join(root, 'current')), 'deployments/old')
      checkpoint.equal((await serverInstallStatus(root, state)).transactions.length, 0)
    }
    await expose(advanced, next.id)
    await installServer(options, execute)
    checkpoint.equal(await readlink(join(root, 'current')), `deployments/${candidate.id}`)
    for (const role of ['control', 'business']) { checkpoint.equal(await readFile(join(state, role, 'retained'), 'utf8'), `private ${role} state`); checkpoint.equal(await readFile(join(root, 'components', `${role}-host`, 'identity.env'), 'utf8'), originalHosts[role]!.identity) }
    checkpoint.ok((await readFile(join(root, 'stack.env'), 'utf8')).includes(`ICODE_SERVER_DEPLOYMENT_SHA256=${materials.sha256}`))
    checkpoint.equal(calls.some(call => call.some(arg => arg.endsWith('bootstrap-business-plugins.js'))), false)
    const { id: _currentId, evidence: _currentEvidence, ...historicalBody } = candidate
    const historical = checkedMainCandidate({ ...historicalBody, id: mainCandidateId(historicalBody) })
    const historicalBytes = JSON.stringify(historical)
    await writeFile(join(root, 'config', `${historical.id}.json`), historicalBytes)
    const historicalConfig = (await readFile(join(root, 'stack.env'), 'utf8')).replace(candidate.id, historical.id)
    await writeFile(join(root, 'stack.env'), historicalConfig)
    let rollback = false
    await checkpoint.rejects(installServer(options, async (program, args) => {
      if (program === 'curl') { rollback = true; throw new Error('candidate health failed') }
      if (rollback && program === 'docker' && args.includes('up')) {
        await writeFile(join(state, 'control', 'retained'), 'partially restarted rollback')
        throw new Error('rollback restart interrupted')
      }
      return execute(program, args)
    }), /rollback did not recover/)
    const pending = (await serverInstallStatus(root, state)).transactions
    checkpoint.equal(pending.length, 1)
    checkpoint.equal(pending[0]!.candidateId, candidate.id)
    checkpoint.equal(pending[0]!.phase, 'restoring')
    await checkpoint.rejects(readFile(join(state, pending[0]!.transaction, 'previous-business', 'retained')), { code: 'ENOENT' }, 'Business data is not part of an application upgrade snapshot')
    await recoverServerInstall({ root, state, systemdDir, environment: 'main', transaction: pending[0]!.transaction }, execute)
    checkpoint.equal(await readFile(join(state, 'business', 'retained'), 'utf8'), 'private business state', 'the Control binding change never restarts or snapshots unrelated Business data')
    checkpoint.equal(await readFile(join(root, 'stack.env'), 'utf8'), historicalConfig, 'recovery restores the original historical binding without applying new-admission rules')
    checkpoint.equal(await readFile(join(root, 'config', `${historical.id}.json`), 'utf8'), historicalBytes)
    checkpoint.equal((await serverInstallStatus(root, state)).transactions.length, 0)
    await writeFile(join(payload, 'server-updater.js'), 'tampered')
    const before = calls.length
    await checkpoint.rejects(installServer(options, execute), /integrity mismatch/)
    checkpoint.equal(calls.length, before, 'invalid materials must fail before invoking system commands')
    await writeFile(join(payload, 'server-updater.js'), 'server-updater.js')
    checkpoint.ok(calls.some(call => call.includes('icode-teams-updater@main.service')))
    checkpoint.ok(calls.every(call => !call.some(value => value.includes('updater@test'))))
    const selected = candidate.components.map(item => item.release), selectionId = serverReleaseSelectionId(selected)
    const archiveOnly = { ...advanced, combinations: {}, environmentReleases: { main: {}, prod: {} } }
    await expose(archiveOnly, next.id)
    await writeFile(join(root, 'config', `${selectionId}.releases.json`), JSON.stringify(selected))
    const archiveValues = { ...values, ICODE_MAIN_CANDIDATE_FILE: '', ICODE_SERVER_RELEASES_FILE: `/run/icode-instance/${selectionId}.releases.json` }
    await writeFile(config, Object.entries(archiveValues).map(([key, value]) => `${key}=${value}`).join('\n'))
    const archivedOptions = { ...options, release: materials.version }
    await installServer({ ...archivedOptions, dryRun: true }, execute)
    const unlock = await acquireFileLock(join(root, '.server-install.lock'))
    try { await checkpoint.rejects(installServer(archivedOptions, execute), /lock|locked|busy|already/i) } finally { await unlock() }
    await installServer(archivedOptions, execute)
    await installServer(archivedOptions, execute)
    checkpoint.deepEqual(await readFile(join(root, 'materials', `${materials.sha256}.zip`)), await readFile(archive), 'the verified original materials remain available for configuration-only changes')
    for (const role of ['control', 'business']) {
      checkpoint.equal(await readFile(join(state, role, 'retained'), 'utf8'), `private ${role} state`)
      checkpoint.equal(await readFile(join(root, 'components', `${role}-host`, 'identity.env'), 'utf8'), originalHosts[role]!.identity)
    }
    checkpoint.equal(await readlink(join(root, 'current')), `deployments/${materials.sha256}`)
    checkpoint.equal((await serverInstallStatus(root, state)).transactions.length, 0)
    const retainedRuntimeOptions = { ...archivedOptions, catalogUpdate: { materialsRelease: archivedOptions.catalogUpdate.materialsRelease, runtimeRelease: archivedOptions.catalogUpdate.runtimeRelease, retainRuntime: true as const } }
    const retainedStart = calls.length
    await installServer(retainedRuntimeOptions, execute)
    checkpoint.equal(calls.slice(retainedStart).some(call => call[0] === 'docker' && call[1] === 'load'), false, 'unchanged runtime is not downloaded, unpacked or loaded again')
    checkpoint.ok(calls.slice(retainedStart).some(call => call.includes('--format')), 'retained image platform is checked on the actual host')
    const retainedMaterials = join(root, 'materials', `${materials.sha256}.zip`), beforeDamagedMaterials = calls.length
    await writeFile(retainedMaterials, 'corrupt original materials')
    await checkpoint.rejects(installServer(retainedRuntimeOptions, execute), /retained deployment materials archive differs/)
    checkpoint.equal(calls.slice(beforeDamagedMaterials).some(call => call.includes('stop')), false, 'damaged retained materials fail before stopping writers')
    await writeFile(retainedMaterials, await readFile(archive))
    const originalArchiveConfig = await readFile(config, 'utf8')
    await writeFile(config, originalArchiveConfig.replace('ICODE_CONTROL_MEMORY_LIMIT=1g', 'ICODE_CONTROL_MEMORY_LIMIT=2g'))
    let interruptedArchive = false
    await checkpoint.rejects(installServer(retainedRuntimeOptions, async (program, args) => {
      if (program === 'curl') { interruptedArchive = true; throw new Error('archive candidate health failed') }
      if (interruptedArchive && program === 'docker' && args.includes('up')) throw new Error('archive rollback interrupted')
      return execute(program, args)
    }), /rollback did not recover/)
    const interrupted = (await serverInstallStatus(root, state)).transactions
    checkpoint.equal(interrupted.length, 1)
    checkpoint.equal(interrupted[0]!.candidateId, selectionId, 'archive recovery retains the exact frozen identity, without a candidate combination')
    checkpoint.equal(interrupted[0]!.phase, 'restoring')
    await recoverServerInstall({ root, state, systemdDir, environment: 'main', transaction: interrupted[0]!.transaction }, execute)
    await writeFile(config, originalArchiveConfig)
    const installedStack = await readFile(join(root, 'stack.env'), 'utf8')
    await writeFile(join(root, 'stack.env'), installedStack.replace(runtime.sha256, '0'.repeat(64)))
    await checkpoint.rejects(installServer(retainedRuntimeOptions, execute), /retained runtime differs/)
    await writeFile(join(root, 'stack.env'), installedStack)
    const damaged = structuredClone(archiveOnly)
    ;(damaged.releases['business-host']![hosts[1]!.version] as ReleaseManifest).sha256 = '0'.repeat(64)
    await expose(damaged, next.id)
    const beforeArchiveFailure = calls.length
    await checkpoint.rejects(installServer(archivedOptions, execute), /changed, missing or withdrawn/)
    checkpoint.equal(calls.length, beforeArchiveFailure)
    await expose(archiveOnly, next.id)
    const controlUpdate = { ...retainedRuntimeOptions, catalogUpdate: { ...retainedRuntimeOptions.catalogUpdate, hosts: [{ artifact: controlArtifact, release: candidate.components.find(item => item.release.componentId === 'control-host')!.release }, { artifact: businessArtifact, release: candidate.components.find(item => item.release.componentId === 'business-host')!.release }] } }
    const stateFile = join(state, 'control/server.json'), hold = { candidateId: selectionId, createdBy: 'original-admin', createdAt: '2026-11-09T19:00:00Z' }
    const idle = Object.fromEntries(deploymentFields.map(key => [key, []]))
    const saveControl = (value: unknown) => writeFile(stateFile, JSON.stringify(value))
    for (const inputs of [[], [controlUpdate.catalogUpdate.hosts[0]!, controlUpdate.catalogUpdate.hosts[0]!]]) {
      const beforeHostValidation: number = calls.length
      await checkpoint.rejects(installServer({ ...controlUpdate, catalogUpdate: { ...controlUpdate.catalogUpdate, hosts: inputs } }, execute), /unique server Host inputs/)
      checkpoint.equal(calls.length, beforeHostValidation, 'ambiguous Host roles fail before service commands')
    }
    await saveControl({ ...idle, mainDeploymentHold: { ...hold, candidateId: 'f'.repeat(64) } })
    let beforeControl = calls.length
    await checkpoint.rejects(installServer(controlUpdate, execute), /exact existing installation hold/)
    checkpoint.equal(calls.length, beforeControl, 'foreign hold is refused before service commands')
    for (const malformed of [{ ...hold, createdBy: {} }, { ...hold, createdAt: 123 }, { ...hold, extra: true }]) {
      await saveControl({ ...idle, mainDeploymentHold: malformed })
      await checkpoint.rejects(installServer(controlUpdate, execute), /exact existing installation hold/)
      checkpoint.equal(calls.length, beforeControl, 'damaged hold metadata cannot authorize Control installation')
    }
    await saveControl({ ...idle, mainDeploymentHold: hold, deployments: [{ plan: { hosts: [{ nodeId: 'server', role: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'preparing' }] }] })
    await checkpoint.rejects(installServer(controlUpdate, execute), /active or queued server deployment/)
    await saveControl({ ...idle, mainDeploymentHold: hold, retained: 'original Control data' })
    await checkpoint.rejects(installServer({ ...controlUpdate, catalogUpdate: { ...controlUpdate.catalogUpdate, hosts: controlUpdate.catalogUpdate.hosts.map((host, index) => index ? host : { ...host, release: { ...host.release, source: { ...host.release.source!, commit: 'f'.repeat(40) } } }) } }, execute), /differs from frozen publication/)
    checkpoint.equal(calls.length, beforeControl, 'matching artifact bytes cannot borrow a different publication identity')
    await writeFile(controlArtifact, 'corrupt')
    await checkpoint.rejects(installServer(controlUpdate, execute), /server Host artifact identity differs/)
    checkpoint.equal(calls.length, beforeControl)
    await writeFile(controlArtifact, controlBytes)
    await writeFile(businessArtifact, 'corrupt Business Host')
    await checkpoint.rejects(installServer(controlUpdate, execute), /server Host artifact identity differs/)
    checkpoint.equal(calls.length, beforeControl)
    await writeFile(businessArtifact, businessBytes)
    let switchedControl = false
    await checkpoint.rejects(installServer(controlUpdate, async (program, args) => {
      if (program === 'docker' && args.includes('up') && !switchedControl) {
        switchedControl = true
        checkpoint.equal(await readlink(join(root, 'components/control-host/current')), `releases/${hosts[0]!.sha256}`)
        checkpoint.equal(await readFile(join(root, 'components/control-host/current/server/index.js'), 'utf8'), 'new Control understands resource dependencies')
        checkpoint.equal(await readFile(join(root, 'components/business-host/current/business/index.js'), 'utf8'), 'new Business understands optional GitHub declarations')
        checkpoint.ok((await readFile(join(root, 'components/business-host/identity.env'), 'utf8')).includes(hosts[1]!.sha256), 'Business is upgraded before new plugin artifact preparation')
        await writeFile(join(state, 'business/retained'), 'candidate startup write')
        throw new Error('new Control startup failed')
      }
      return execute(program, args)
    }), /new Control startup failed/)
    checkpoint.equal(switchedControl, true)
    checkpoint.equal(await readFile(join(root, 'components/business-host/identity.env'), 'utf8'), originalHosts.business!.identity)
    checkpoint.equal(await readFile(join(root, 'components/control-host/identity.env'), 'utf8'), originalHosts.control!.identity)
    checkpoint.equal(await readFile(join(state, 'business/retained'), 'utf8'), 'candidate startup write', 'application rollback restores the program without rolling back business writes')
    checkpoint.equal(JSON.parse(await readFile(stateFile, 'utf8')).retained, 'original Control data')
    await installServer({ ...controlUpdate, catalogUpdate: { ...controlUpdate.catalogUpdate, hosts: [controlUpdate.catalogUpdate.hosts[1]!] } }, execute)
    const businessRoot = join(state, 'business')
    for (const name of ['objects', 'auth', 'server-components']) await mkdir(join(businessRoot, name), { recursive: true })
    await writeFile(join(businessRoot, 'objects', 'persistent-object'), 'business object written before the Control upgrade')
    await writeFile(join(businessRoot, 'auth', 'credentials.json'), 'private Business login identity', { mode: 0o600 })
    await writeFile(join(businessRoot, 'server-components', 'active.json'), '[]')
    const untouchedPaths = [businessRoot, join(businessRoot, 'retained'), join(businessRoot, 'objects', 'persistent-object'),
      join(businessRoot, 'auth', 'credentials.json'), join(businessRoot, 'server-components', 'active.json'),
      join(root, 'components', 'business-host', 'current'), join(root, 'components', 'business-host', 'identity.env'), join(root, 'components', 'business-host', 'program-selection.json')]
    const untouched = await Promise.all(untouchedPaths.map(async path => {
      const info = await lstat(path)
      return { path, ino: info.ino, bytes: info.isFile() ? await readFile(path) : undefined }
    }))
    const controlRootInode = (await lstat(join(state, 'control'))).ino
    const verifyUntouchedBusiness = async () => {
      for (const original of untouched) {
        checkpoint.equal((await lstat(original.path)).ino, original.ino, `Control-only installation preserves the original inode: ${original.path}`)
        if (original.bytes) checkpoint.deepEqual(await readFile(original.path), original.bytes)
      }
      checkpoint.equal((await lstat(join(state, 'control'))).ino, controlRootInode, 'a Control metadata restore does not replace the mounted state root')
    }
    const controlOnly = { ...controlUpdate, catalogUpdate: { ...controlUpdate.catalogUpdate, hosts: [controlUpdate.catalogUpdate.hosts[0]!] } }
    const controlSelectionFile = join(root, 'components', 'control-host', 'program-selection.json'), originalControlSelection = await readFile(controlSelectionFile)
    const scopedStart = calls.length
    let controlOnlyFailed = false
    const scopedExecute = async (program: string, args: string[]) => {
      if (program === 'docker' && (args.includes('stop') || args.includes('up'))) {
        checkpoint.equal(args.includes('business'), false, 'Control-only upgrades never stop or recreate the Business container')
        checkpoint.equal(args.includes('control'), true)
      }
      if (program === 'chown') checkpoint.equal(args.some(value => value === businessRoot || value.startsWith(businessRoot + '/')), false)
      return execute(program, args)
    }
    await checkpoint.rejects(installServer(controlUpdate, async (program, args) => {
      const result = await scopedExecute(program, args)
      if (program === 'docker' && args.includes('up') && !controlOnlyFailed) {
        controlOnlyFailed = true
        const [transaction] = (await serverInstallStatus(root, state)).transactions
        checkpoint.ok(transaction)
        const directory = join(state, transaction.transaction)
        const recovery = JSON.parse(await readFile(join(directory, 'recovery.json'), 'utf8'))
        checkpoint.equal(recovery.schemaVersion, 3)
        checkpoint.deepEqual(recovery.affectedRoles, ['control'], 'the exact role boundary is durable before the candidate starts')
        await checkpoint.rejects(lstat(join(directory, 'previous-business')), { code: 'ENOENT' })
        await verifyUntouchedBusiness()
        await writeFile(stateFile, JSON.stringify({ ...idle, mainDeploymentHold: hold, retained: 'candidate Control write' }))
        throw new Error('Control-only candidate startup failed')
      }
      return result
    }), /Control-only candidate startup failed/)
    checkpoint.equal(controlOnlyFailed, true, 'the failure must occur after the actual Control program switch')
    checkpoint.equal(JSON.parse(await readFile(stateFile, 'utf8')).retained, 'original Control data')
    checkpoint.equal(await readFile(join(root, 'components/control-host/identity.env'), 'utf8'), originalHosts.control!.identity)
    checkpoint.deepEqual(await readFile(controlSelectionFile), originalControlSelection, 'failed installation restores the exact original durable current/previous selector bytes')
    await verifyUntouchedBusiness()
    await installServer(controlOnly, scopedExecute)
    await verifyUntouchedBusiness()
    checkpoint.equal(await readlink(join(root, 'components/control-host/current')), `releases/${hosts[0]!.sha256}`)
    checkpoint.ok(calls.slice(scopedStart).some(call => call[0] === 'docker' && call.includes('up') && call.includes('control')), 'the real installer must run the Control switch')
    const committedSelection = await readFile(controlSelectionFile)
    checkpoint.deepEqual(JSON.parse(committedSelection.toString('utf8')), { schemaVersion: 1, componentId: 'control-host',
      current: { componentId: 'control-host', version: hosts[0]!.version, sha256: hosts[0]!.sha256 },
      previous: { componentId: 'control-host', version: originalHosts.control!.version, sha256: originalHosts.control!.sha256 } })
    const prepared = []
    for (const version of ['2.1.12', '2.1.13']) {
      const source = `prepared but never installed Control ${version}`, artifact = Buffer.from(JSON.stringify({ componentId: 'control-host', version, files: { 'server/index.js': Buffer.from(source).toString('base64') } }))
      const sha256 = digest(artifact), path = join(root, 'components', 'control-host', 'releases', sha256)
      await mkdir(join(path, 'server'), { recursive: true }); await writeFile(join(path, 'server/index.js'), source)
      await writeFile(join(path, '.program-release.json'), JSON.stringify({ componentId: 'control-host', version, sha256 }))
      prepared.push(path)
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await installServer(controlOnly, scopedExecute)
      checkpoint.deepEqual(await readFile(controlSelectionFile), committedSelection, 'an unchanged selected Host retains its actual installed previous across later installation calls')
      checkpoint.equal((await lstat(join(root, 'components', 'control-host', 'releases', originalHosts.control!.sha256))).isDirectory(), true)
      await verifyUntouchedBusiness()
    }
    await checkpoint.rejects(lstat(prepared[0]!), { code: 'ENOENT' })
    checkpoint.equal((await lstat(prepared[1]!)).isDirectory(), true, 'the spare retention slot may keep a higher prepared version without displacing actual previous')
    await installServer(controlUpdate, execute)
    await verifyUntouchedBusiness()
    checkpoint.equal(await readlink(join(root, 'components/control-host/current')), `releases/${hosts[0]!.sha256}`)
    checkpoint.equal(await readFile(join(root, 'components/control-host/identity.env'), 'utf8'), `ICODE_COMPONENT_VERSION=${hosts[0]!.version}\nICODE_COMPONENT_SHA256=${hosts[0]!.sha256}\n`)
    checkpoint.equal(await readlink(join(root, 'components/business-host/current')), `releases/${hosts[1]!.sha256}`)
    checkpoint.deepEqual((await serverInstallStatus(root, state)).transactions, [])
    const freshRoot = join(temporary, 'fresh-root'), freshState = join(temporary, 'fresh-state'), freshPayload = join(temporary, 'fresh-payload')
    await mkdir(join(freshRoot, 'config'), { recursive: true }); await mkdir(join(freshPayload, 'bootstrap'), { recursive: true })
    for (const name of ['compose.yaml', 'icode-teams-updater@.service', 'server-updater.js', 'bootstrap-business-plugins.js']) await writeFile(join(freshPayload, name), name === 'compose.yaml' ? fixtureCompose : name)
    for (const name of ['runtime.json', 'image.tar', 'image-arm64.tar']) await writeFile(join(freshPayload, name), await readFile(join(runtimeDirectory, name)))
    await writeFile(join(freshPayload, 'runtime.release.json'), JSON.stringify(runtime)); await writeFile(join(freshPayload, 'server-runtime.zip'), await readFile(runtimeArchive))
    const freshHosts: ReleaseManifest[] = [], hostMetadata: Record<string, { version: string; sha256: string }> = {}
    for (const role of ['control', 'business']) {
      const componentId = `${role}-host`, bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: { 'index.js': Buffer.from('export {}').toString('base64') } })), sha256 = digest(bytes)
      const release = { ...fixtureRelease(componentId, '1.0.0', [], { hostApi: 'server-host-v1', type: 'platform', sha256, size: bytes.length }), serverRuntime: 'server-runtime-v1' as const }
      freshHosts.push(release); hostMetadata[role] = { version: release.version, sha256 }
      await writeFile(join(freshPayload, 'bootstrap', `${componentId}.json`), bytes); await writeFile(join(freshPayload, 'bootstrap', `${componentId}.release.json`), JSON.stringify(release))
    }
    const freshPlugins: ReleaseManifest[] = []
    for (const componentId of bootstrapComponentIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', hostApi: 'server-v2', featureId: componentId, entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export {}', 'contract.js': 'export {}' } }))
      const description = describePlugin(bytes, { artifact: `${componentId}.json`, publisher: 'icode-teams-official' })
      const release = { ...fixtureRelease(componentId), ...description }
      freshPlugins.push(release)
      await writeFile(join(freshPayload, 'bootstrap', `${componentId}.json`), bytes); await writeFile(join(freshPayload, 'bootstrap', `${componentId}.release.json`), JSON.stringify(release))
    }
    await writeFile(join(freshPayload, 'server-install.json'), JSON.stringify({ schemaVersion: 2, version: '1.0.0', image, imageArchive: 'image.tar', imagePlatform: 'linux-x64',
      arm64Image: { image, imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' }, materialsSha256: materials.sha256, runtime: { version: runtime.version, sha256: runtime.sha256 },
      initialization: [...freshHosts, ...freshPlugins].map(item => item.componentId), hosts: hostMetadata }))
    const freshArchive = join(temporary, 'server-install.zip')
    execFileSync('zip', ['-X', '-q', '-r', freshArchive, '.'], { cwd: freshPayload })
    const installation = { ...fixtureRelease('server-install', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-install-v1', sha256: digest(await readFile(freshArchive)), size: (await readFile(freshArchive)).length }), artifact: 'server-install.zip',
      serverInstallation: { runtime: { version: runtime.version, sha256: runtime.sha256 }, materialsSha256: materials.sha256, components: Object.fromEntries([...freshHosts, ...freshPlugins].map(item => [item.componentId, item.version])) } }
    installation.npmArtifact = { ...installation.npmArtifact!, name: '@icode-teams/installation-server-install' }
    const freshSelected = [runtime, installation, cli, ...freshHosts, ...freshPlugins].map(item => ({ ...item, npmArtifact: { ...item.npmArtifact!, registry: publication!.config.registry, name: `@icode-teams/${['server-runtime', 'server-install'].includes(item.componentId) ? 'installation' : 'component'}-${item.componentId}`, ...(['server-runtime', 'server-install'].includes(item.componentId) ? { description: undefined } : {}), tarball: `${publication!.config.registry}${item.componentId}.tgz` } })), freshId = serverReleaseSelectionId(freshSelected)
    const freshCatalog = { ...archiveOnly, releases: Object.fromEntries(freshSelected.map(item => [item.componentId, { [item.version]: item }])) }
    await expose(freshCatalog, next.id)
    await writeFile(join(freshRoot, 'config', `${freshId}.releases.json`), JSON.stringify(freshSelected))
    const freshConfig = join(temporary, 'fresh.env')
    await writeFile(freshConfig, Object.entries({ ...archiveValues, ICODE_STATE_ROOT: freshState, ICODE_DEPLOYMENT_ROOT: freshRoot, ICODE_SERVER_RELEASES_FILE: `/run/icode-instance/${freshId}.releases.json` }).filter(([key]) => !['ICODE_SERVER_RUNTIME_VERSION', 'ICODE_SERVER_RUNTIME_SHA256', 'ICODE_SERVER_INSTALL_MATERIALS'].includes(key)).map(([key, value]) => `${key}=${value}`).join('\n'))
    const freshOptions = { root: freshRoot, state: freshState, systemdDir, environment: 'main' as const, payload: freshPayload, archive: freshArchive, config: freshConfig, release: installation.version }
    const bootstrapCalls = () => calls.filter(call => call[1]?.endsWith('/bootstrap-business-plugins.js')).map(call => call.slice(2))
    checkpoint.deepEqual(bootstrapCalls(), [], 'catalog deployment must never execute an installation bootstrap')
    await installServer(freshOptions, execute)
    checkpoint.deepEqual(bootstrapCalls(), [[]], 'a new installation applies its required plugins')
    for (const host of freshHosts) checkpoint.ok((await readFile(join(freshRoot, 'components', host.componentId, 'identity.env'), 'utf8')).includes(host.sha256))
    await writeFile(join(freshState, 'business', 'retained-business-data'), 'created after first installation')
    await installServer(freshOptions, execute)
    checkpoint.deepEqual(bootstrapCalls(), [[], ['--verify-only']], 'reinstalling a v2 layout checks the live plugins without applying bundled versions')
    checkpoint.equal(await readFile(join(freshState, 'business', 'retained-business-data'), 'utf8'), 'created after first installation')
    await writeFile(runtimeArchive, 'tampered')
    await checkpoint.rejects(installServer(options, execute), /runtime archive checksum mismatch/)
  } finally { await publication?.close(); await rm(temporary, { recursive: true, force: true }) }
})

flowTest('production exposes only its promoted release at Control API boundaries while dev accepts independent releases', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-policy-'))
  const releaseDir = join(root, 'releases')
  const archive = await createArtifactArchive(join(root, 'archive'))
  const addRelease = async (componentId: string, version: string, body = 'bundle') => {
    const bytes = Buffer.from(body)
    const directory = join(releaseDir, componentId, version)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'artifact.json'), bytes)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({
      componentId, version, artifact: 'artifact.json', sha256: createHash('sha256').update(bytes).digest('hex'),
      publisher: 'test', hostApi: ['control-host', 'business-host'].includes(componentId) ? 'server-host-v1' : '4', type: ['control-host', 'business-host'].includes(componentId) ? 'platform' : 'feature',
    }))
  }
  const addBootstrap = async (version: string) => {
    const platforms: Record<string, { files: Record<string, { sha256: string }> }> = {}
    for (const [platform, runtime] of Object.entries({ 'darwin-arm64': 'runtime.tar.gz', 'linux-x64': 'runtime.tar.gz', 'win32-x64': 'runtime.zip' })) {
      const directory = join(releaseDir, 'bootstrap', version, platform)
      await mkdir(directory, { recursive: true })
      platforms[platform] = { files: {} }
      for (const name of ['app.zip', runtime, 'SHA256SUMS.txt']) {
        const bytes = Buffer.from(`${version}:${platform}:${name}`)
        await writeFile(join(directory, name), bytes)
        platforms[platform].files[name] = { sha256: createHash('sha256').update(bytes).digest('hex') }
      }
    }
    await writeFile(join(releaseDir, 'bootstrap', version, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, version, maturity: version.includes('-') ? 'prerelease' : 'stable', source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-09-08T00:00:00.000Z', platforms,
    }))
  }
  await Promise.all([
    addRelease('policy-feature', '1.0.0'), addRelease('policy-feature', '1.1.0-rc.1'),
    addRelease('control-host', '1.1.0-rc.1', JSON.stringify({ componentId: 'control-host', version: '1.1.0-rc.1', files: {} })),
    addRelease('business-host', '1.1.0-rc.1', JSON.stringify({ componentId: 'business-host', version: '1.1.0-rc.1', files: {} })),
    addBootstrap('1.0.0'), addBootstrap('1.1.0-rc.1'),
  ])
  const promoted = await promotedCatalog(root, await localCatalogMetadata(releaseDir), { 'policy-feature': '1.0.0' }, '1.0.0')
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'prod.json'), releaseDir, deploymentEnvironment: 'prod', baselineComponents: [], hostToken: 'host-token', ...archive.options, ...promoted.options }).catch(async error => { await promoted.close(); await archive.close(); throw error })
  const http = controlFlow(flow, () => app)
  const get = <T>(path: string, status: number, headers: Record<string, string> = {}, verify: (assert: Assertions, value: T) => void | Promise<void>) => http.request(path, { headers }, { status }, async (assert: Assertions, response) => {
    assert.equal(response.status, status); const value = await response.json() as T; await verify(assert, value); return value
  })
  const bootstrap = (username: string) => http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'policy-password' }) }, { status: 201 }, async (assert: Assertions, response) => {
    assert.equal(response.status, 201); const value = await response.json() as Session; assert.ok(value.accessToken); return value
  })
  try {
    const session = await bootstrap('policy-admin')
    const headers = { authorization: `Bearer ${session.accessToken}` }
    await get<ReleaseManifest[]>('/api/releases', 200, headers, (assert: Assertions, releases) => assert.deepEqual(releases.map(item => `${item.componentId}@${item.version}`).sort(), ['business-host@1.0.0', 'control-host@1.0.0', 'policy-feature@1.0.0']))
    await http.request('/api/releases/policy-feature/1.1.0-rc.1/manifest', {}, { status: 404 }, async (assert: Assertions, response) => assert.equal(response.status, 404))
    await get<{ version: string }>('/api/bootstrap/release.json', 200, {}, (assert: Assertions, release) => assert.equal(release.version, '1.0.0'))
    await http.request('/api/deployments/preview', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ nodeIds: [], targets: [{ componentId: 'control-host', version: '1.1.0-rc.1' }] }) }, { status: 409 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 409); assert.match((await response.json() as { error: string }).error, /control-host/)
    })
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'test.json'), releaseDir, deploymentEnvironment: 'test', baselineComponents: [], ...archive.options })
    const testSession = await bootstrap('policy-admin')
    await get<ReleaseManifest[]>('/api/releases', 200, { authorization: `Bearer ${testSession.accessToken}` }, (assert: Assertions, releases) => {
      assert.equal(releases.some(item => item.version === '1.1.0-rc.1'), true)
    })
    await http.request('/api/releases/policy-feature/1.1.0-rc.1/manifest', {}, { status: 200 }, async (assert: Assertions, response) => assert.equal(response.status, 200))
    await get<{ version: string }>('/api/bootstrap/release.json', 200, {}, (assert: Assertions, release) => assert.equal(release.version, '1.1.0-rc.1'))
  } finally {
    await app.close()
    await archive.close(); await promoted.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Control applies server config revisions and reports rollback to the prior revision', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-config-'))
  const applied: unknown[] = []
  const businessRuntime = {
    components: () => [{ id: 'config-service', type: 'feature' as const, version: '1.0.0', health: 'healthy' as const, featureId: 'config-service' }],
    revision: async () => { throw new Error('not used') }, operation: async () => { throw new Error('not used') }, executeOperation: async () => { throw new Error('not used') },
    apply: async () => { throw new Error('not used') }, rollback: async () => { throw new Error('not used') }, disable: async () => {}, close: async () => {},
    configure: async (_componentId: string, values: Record<string, string | number | boolean>) => {
      applied.push(values)
      if (values.reject) throw new Error('rejected config')
    },
  }
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), businessRuntime })
  const http = controlFlow(flow, () => app)
  const put = async (values: Record<string, string | number | boolean>, token: string, verify: (assert: Assertions, report: { desiredRevision: number; appliedRevision?: number; error?: string }) => void | Promise<void>) => http.request('/api/config-desired/server/config-service', {
    method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ values }),
  }, { status: 200 }, async (assert: Assertions, response) => { assert.equal(response.status, 200); const value = await response.json() as { report: { desiredRevision: number; appliedRevision?: number; error?: string } }; await verify(assert, value.report); return value })
  try {
    const session = await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'config-owner', password: 'correct-horse' }) }, { status: 201 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 201); const value = await response.json() as Session; assert.ok(value.accessToken); return value
    })
    await put({ intervalMs: 500 }, session.accessToken, (assert: Assertions, report) => {
      assert.deepEqual(report, { componentId: 'config-service', desiredRevision: 1, appliedRevision: 1 })
    })
    await put({ reject: true }, session.accessToken, (assert: Assertions, failed) => {
      assert.equal(failed.desiredRevision, 2)
      assert.equal(failed.appliedRevision, 1)
      assert.match(failed.error!, /rejected config/)
      assert.deepEqual(applied, [{ intervalMs: 500 }, { reject: true }, { intervalMs: 500 }])
    })
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('production rejects unpromoted Hosts while dev independently freezes requested Hosts', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-channel-policy-'))
  const initial = await publishHostCombination(root, '1.0.0', { control: '1.0.0', business: '1.0.0' })
  const target = await publishHostCombination(root, '1.1.0-rc.1', { control: '1.1.0-rc.1', business: '1.1.0-rc.1' }, initial.combination)
  const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
  const keys = ['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'] as const
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  process.env.ICODE_COMPONENT_VERSION = '1.0.0'
  process.env.ICODE_COMPONENT_SHA256 = initial.releases.control.sha256
  const options = { dataFile: join(root, 'prod.json'), releaseDir: join(root, 'releases'), deploymentEnvironment: 'prod' as const, baselineComponents: [], hostToken: 'host-token',
    businessRuntime: businessRuntimeIdentity(initial.releases.business.version, initial.releases.business.sha256), ...archive.options }
  const promoted = await promotedCatalog(root, await localCatalogMetadata(options.releaseDir), { 'control-host': initial.releases.control.version, 'business-host': initial.releases.business.version })
  let control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, ...promoted.options }).catch(async error => { await promoted.close(); await archive.close(); throw error })
  const http = controlFlow(flow, () => control)
  try {
    const admin = await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'policy-password' }) }, { status: 201 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 201)
      return response.json() as Promise<Session>
    })
    await http.request('/api/host/deployment', { headers: { authorization: 'Bearer host-token', 'x-icode-host-updater-contract': '4' } }, { status: 200 }, async (assert: Assertions, response) => assert.equal(await response.json(), null))
    await http.request('/api/deployments/preview', { method: 'POST', headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ nodeIds: [], targets: [{ componentId: 'control-host', version: target.releases.control.version }, { componentId: 'business-host', version: target.releases.business.version }] }) }, { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /control-host/)
    })
    await control.close()
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, dataFile: join(root, 'test.json'), deploymentEnvironment: 'test' })
    const testAdmin = await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'policy-password' }) }, { status: 201 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 201)
      return response.json() as Promise<Session>
    })
    await http.request('/api/host/deployment', { headers: { authorization: 'Bearer host-token', 'x-icode-host-updater-contract': '4' } }, { status: 200 }, async (assert: Assertions, response) => assert.equal(await response.json(), null))
    await http.request('/api/deployments/preview', { method: 'POST', headers: { authorization: `Bearer ${testAdmin.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ nodeIds: [], targets: [{ componentId: 'control-host', version: target.releases.control.version }, { componentId: 'business-host', version: target.releases.business.version }] }) }, { status: 201 }, async (assert: Assertions, response) => {
      const result = await response.json() as StoredDeploymentPreview
      const components = result.plan!.hosts.find(host => host.nodeId === 'server')!.components
      assert.equal(components.find(item => item.release.componentId === 'control-host')!.release.sha256, target.releases.control.sha256)
      assert.equal(components.find(item => item.release.componentId === 'business-host')!.release.sha256, target.releases.business.sha256)
    })
  } finally {
    await control.close(); await archive.close(); await promoted.close()
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('catalog delivery, target conflicts, independent queues and explicit downgrade preserve authorization across restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-frozen-')), releaseDir = join(root, 'releases')
  const archive = await createArtifactArchive(join(root, 'archive'))
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), releaseDir, baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options }
  let app = await createTeamsServer(options)
  const http = controlFlow(flow, () => app)
  const post = <T>(path: string, body: unknown, credential = '') => requestJson<T>(app.url + path, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const releases: ReleaseManifest[] = []
  for (const componentId of ['targeted-feature', 'independent-feature']) for (const version of ['1.0.0', '2.0.0', '2.1.0']) {
    const bytes = Buffer.from(`${componentId}@${version}`), sha256 = createHash('sha256').update(bytes).digest('hex')
    const release = { componentId, version, artifact: 'artifact.json', sha256, publisher: 'fixture', hostApi: '4' }
    const directory = join(releaseDir, componentId, version); await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes); await writeFile(join(directory, 'manifest.json'), JSON.stringify(release)); releases.push(release)
  }
  const installation = (id: string, version: string): ComponentState => { const release = releases.find(item => item.componentId === id && item.version === version)!; return { id, version, type: 'feature', health: 'healthy', installation: { version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } } }
  const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'correct-horse' })
  const nodes: NodeRegistration[] = []
  for (let index = 0; index < 3; index++) nodes.push(await post('/api/nodes/register', { hostname: `simulated-${index}`, platform: 'linux' }, session.accessToken))
  const inventories = nodes.map(() => [installation('targeted-feature', '1.0.0'), installation('independent-feature', '1.0.0')])
  const heartbeat = (index: number, deploymentReceipts: HostPlanReceipt[] = [], extra = {}) => post<HeartbeatResponse>('/api/node/heartbeat', { nodeId: nodes[index].nodeId, hostname: `simulated-${index}`, platform: 'linux', components: inventories[index], deploymentReceipts, ...extra }, nodes[index].credential)
  const awaitInstruction = async (index: number, planId: string, action: DeploymentInstruction['action']) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const instruction = (await heartbeat(index)).deploymentInstructions?.find(item => item.planId === planId && item.action === action)
      if (instruction) return instruction
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`deployment instruction did not appear: ${planId}/${action}`)
  }
  const awaitChildPlan = async (requestId: string) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const snapshot = await requestJson<{ previews: StoredDeploymentPreview[] }>(app.url + '/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } })
      const childPlanId = snapshot.previews.find(item => item.id === requestId)?.childPlanId
      if (childPlanId) return childPlanId
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`queued deployment did not freeze a child plan: ${requestId}`)
  }
  const receipt = (instruction: DeploymentInstruction, phase: HostPlanReceipt['phase'], index: number): HostPlanReceipt => ({ planId: instruction.planId, nodeId: nodes[index].nodeId, preparationId: instruction.preparationId, confirmed: true, phase, installations: Object.fromEntries(hostTransactionComponents(instruction.host).map(item => [item.release.componentId, inventories[index].find(component => component.id === item.release.componentId)?.installation ?? null])) })
  const preview = (targets: Array<{ componentId: string; version: string }>, nodeIds: string[]) => post<StoredDeploymentPreview>('/api/deployments/preview', { targets, nodeIds }, session.accessToken)
  const plan = async (targets: Array<{ componentId: string; version: string }>, nodeIds: string[]) => { const frozen = await preview(targets, nodeIds); await post(`/api/deployments/${frozen.id}/start`, {}, session.accessToken); return frozen }
  const snapshot = (check: (assert: Assertions, executions: StoredDeploymentExecution[]) => Promise<void>) => http.request('/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => check(assert, (await response.json() as { executions: StoredDeploymentExecution[] }).executions))
  try {
    for (let index = 0; index < nodes.length; index++) await heartbeat(index)
    const headers = { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }
    await requestJson(app.url + '/api/config-desired/client/targeted-feature', { method: 'PUT', headers, body: JSON.stringify({ values: { intervalMs: 500 } }) })
    const config = await heartbeat(0)
    await snapshot(async (assert: Assertions) => {
      assert.equal(config.configDesired![0].revision, 1)
      assert.equal((await heartbeat(0, [], { configReports: [{ componentId: 'targeted-feature', desiredRevision: 1, appliedRevision: 1 }] })).configDesired, undefined)
      await assert.rejects(requestJson(app.url + '/api/config-desired/client/targeted-feature', { method: 'PUT', headers, body: JSON.stringify({ values: { apiToken: 'secret' } }) }), /sensitive/)
      const manifest = await requestJson<ReleaseManifest>(app.url + '/api/releases/targeted-feature/2.0.0/manifest')
      assert.equal(new URL(manifest.artifact).origin, archive.options.artifactArchiveOrigin)
      assert.deepEqual(Buffer.from(await (await fetch(manifest.artifact)).arrayBuffer()), Buffer.from('targeted-feature@2.0.0'))
      await assert.rejects(requestJson(app.url + '/api/releases'), /unauthorized/)
      assert.equal((await requestJson<ReleaseManifest[]>(app.url + '/api/releases', { headers })).length, 6)
      assert.equal((await fetch(app.url + '/api/releases/%2e%2e/2.0.0/artifact')).status, 404)
    })
    const first = await plan([{ componentId: 'targeted-feature', version: '2.0.0' }], [nodes[0].nodeId, nodes[1].nodeId])
    const prepared = (await heartbeat(0)).deploymentInstructions!.find(item => item.planId === first.id)!
    await snapshot(async (assert: Assertions, executions) => {
      assert.equal(executions.find(item => item.plan.id === first.id)!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.receivedAt, undefined,
        'server acceptance and returning prepare do not prove the device received it')
      await assert.rejects(heartbeat(0, [], { heldDeployment: { planId: prepared.planId, preparationId: 'f'.repeat(64) } }), /unknown preparation/)
      const rejected = await requestJson<import('../../../../applications/deployment/contracts/deployment-history.js').DeploymentStatus>(app.url + '/api/deployments/' + first.id + '/status', { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(rejected.execution!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.receivedAt, undefined)
      await heartbeat(0, [], { heldDeployment: { planId: prepared.planId, preparationId: prepared.preparationId } })
    })
    let receivedAt: string
    await snapshot(async (assert: Assertions, executions) => {
      const active = executions.find(item => item.plan.id === first.id)!
      const received = active.hosts.find(host => host.nodeId === nodes[0].nodeId)!
      receivedAt = received.receivedAt!
      assert.ok(Number.isFinite(Date.parse(receivedAt)))
      assert.equal(received.phase, 'preparing', 'receive acknowledgement is independent of readiness and completion')
      assert.equal(active.hosts.find(host => host.nodeId === nodes[1].nodeId)!.receivedAt, undefined,
        'the other target remains undelivered without blocking the received device')
      const status = await requestJson<import('../../../../applications/deployment/contracts/deployment-history.js').DeploymentStatus>(app.url + '/api/deployments/' + first.id + '/status', { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(status.execution!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.receivedAt, receivedAt)
    })
    const notTargeted = await heartbeat(2)
    const conflict = await preview([{ componentId: 'targeted-feature', version: '2.1.0' }], [nodes[0].nodeId])
    const independent = await plan([{ componentId: 'independent-feature', version: '2.0.0' }], [nodes[0].nodeId])
    await app.close(); app = await createTeamsServer(options)
    const stale = await heartbeat(0, [receipt(prepared, 'ready', 0)], { heldDeployment: { planId: prepared.planId, preparationId: prepared.preparationId } })
    await snapshot(async (assert: Assertions, executions) => {
      assert.equal(executions.find(item => item.plan.id === first.id)!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.receivedAt, receivedAt, 'repeated held heartbeats and restart retain the original acknowledgement')
      assert.equal(notTargeted.deploymentInstructions?.some(item => item.action === 'prepare'), undefined)
      assert.deepEqual(conflict.operationConflicts?.map(item => [item.componentId, item.activeTargetVersion, item.requestedTargetVersion]), [['targeted-feature', '2.0.0', '2.1.0']])
      assert.equal(conflict.plan, undefined)
      assert.equal(stale.deploymentInstructions!.find(item => item.planId === first.id)!.action, 'execute')
      assert.equal(executions.find(item => item.plan.id === first.id)!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.phase, 'switching')
      assert.equal((await heartbeat(1)).deploymentInstructions!.find(item => item.planId === first.id)!.host.components.find(item => item.release.componentId === 'targeted-feature')!.release.version, '2.0.0')
      assert.equal(executions.some(item => item.requestId === independent.id), false)
    })
    inventories[0] = [installation('targeted-feature', '2.0.0'), installation('independent-feature', '1.0.0')]
    await heartbeat(0, [receipt(stale.deploymentInstructions!.find(item => item.planId === first.id)!, 'completed', 0)])
    const independentPlanId = await awaitChildPlan(independent.id)
    const independentPrepared = await awaitInstruction(0, independentPlanId, 'prepare')
    const independentReady = await heartbeat(0, [receipt(independentPrepared, 'ready', 0)])
    const independentExecute = independentReady.deploymentInstructions!.find(item => item.planId === independentPlanId)
      ?? await awaitInstruction(0, independentPlanId, 'execute')
    inventories[0] = [installation('targeted-feature', '2.0.0'), installation('independent-feature', '2.0.0')]
    await heartbeat(0, [receipt(independentExecute, 'completed', 0)])
    const next = await plan([{ componentId: 'targeted-feature', version: '2.1.0' }], [nodes[0].nodeId])
    const current = await awaitInstruction(0, next.id, 'prepare')
    const nextReady = await heartbeat(0, [receipt(current, 'ready', 0)])
    const execute = nextReady.deploymentInstructions!.find(item => item.planId === next.id) ?? await awaitInstruction(0, next.id, 'execute')
    inventories[0] = [installation('targeted-feature', '2.1.0'), installation('independent-feature', '2.0.0')]
    await heartbeat(0, [receipt(execute, 'completed', 0)])
    const downgrade = await plan([{ componentId: 'targeted-feature', version: '2.0.0' }], [nodes[0].nodeId])
    const downPrepared = (await heartbeat(0)).deploymentInstructions!.find(item => item.planId === downgrade.id)!
    const downExecute = (await heartbeat(0, [receipt(downPrepared, 'ready', 0)])).deploymentInstructions!.find(item => item.planId === downgrade.id)!
    inventories[0][0] = installation('targeted-feature', '2.0.0'); await heartbeat(0, [receipt(downExecute, 'completed', 0)])
    const cancel = await plan([{ componentId: 'targeted-feature', version: '2.1.0' }], [nodes[0].nodeId])
    const cancellation = (await heartbeat(0)).deploymentInstructions!.find(item => item.planId === cancel.id)!
    await post(`/api/deployments/${cancel.id}/withdraw`, {}, session.accessToken)
    const late = await heartbeat(0, [receipt(cancellation, 'ready', 0)], { heldDeployment: { planId: cancellation.planId, preparationId: cancellation.preparationId } })
    await snapshot(async (assert: Assertions, executions) => {
      assert.equal(execute.action, 'execute'); assert.equal(downExecute.action, 'execute')
      assert.equal(downPrepared.host.components.find(item => item.release.componentId === 'targeted-feature')!.baseline!.version, '2.1.0')
      assert.equal(executions.find(item => item.plan.id === downgrade.id)!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.phase, 'completed')
      assert.equal(late.deploymentInstructions!.some(item => item.planId === cancel.id && item.action === 'execute'), false)
      assert.equal(late.deploymentInstructions!.find(item => item.planId === cancellation.planId && item.preparationId === cancellation.preparationId)!.action, 'cancel')
      assert.equal(executions.find(item => item.plan.id === cancel.id)!.hosts.find(host => host.nodeId === nodes[0].nodeId)!.phase, 'revoked')
      const visible = await requestJson<Array<Record<string, unknown>>>(app.url + '/api/nodes', { headers })
      assert.equal(visible.some(node => 'pendingComponentDeliveries' in node), false)
    })
    const stalePreview = await post<StoredDeploymentPreview>('/api/deployments/preview', { targets: [{ componentId: 'targeted-feature', version: '2.1.0' }], nodeIds: [nodes[0].nodeId] }, session.accessToken)
    inventories[0][0] = installation('targeted-feature', '2.1.0')
    await heartbeat(0)
    await http.request(`/api/deployments/${stalePreview.id}/start`, { method: 'POST', headers, body: '{}' }, { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /baseline changed after preview/)
      const actual = await heartbeat(0)
      assert.equal(actual.deploymentInstructions?.some(item => item.planId === stalePreview.id && item.action === 'execute') ?? false, false, 'external reinstall cannot reuse stale frozen authority')
    })
  } finally { await app.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('the catalog rejects tool declarations outside Service feature components', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-tool-host-boundary-'))
  const releaseDir = join(root, 'releases')
  const archive = await createArtifactArchive(join(root, 'archive'))
  const declaredTool = { name: '@fixture/cli', version: '1.0.0', entry: 'scripts/run.js',
    platforms: { 'linux-x64': { tarball: 'fixture-cli.tgz', sha256: 'a'.repeat(64) } } }
  const addRelease = async (componentId: string, hostApi: string, type: 'feature' | 'platform', tools?: unknown) => {
    const bytes = Buffer.from(`${componentId}-bundle`)
    const directory = join(releaseDir, componentId, '1.0.0')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'artifact.json'), bytes)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({
      componentId, version: '1.0.0', artifact: 'artifact.json', sha256: createHash('sha256').update(bytes).digest('hex'),
      publisher: 'test', hostApi, type, ...(tools ? { tools } : {}),
    }))
  }
  await addRelease('client-toolful-feature', '4', 'feature', [declaredTool])
  await addRelease('service-toolful-feature', 'server-v2', 'feature', [declaredTool])
  await addRelease('toolful-host', 'server-host-v1', 'platform', [declaredTool])
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), releaseDir, deploymentEnvironment: 'test', baselineComponents: [], ...archive.options })
  const http = controlFlow(flow, () => app)
  try {
    const session = await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'boundary-owner', password: 'correct-horse' }) }, { status: 201 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 201); return response.json() as Promise<Session>
    })
    const headers = { authorization: `Bearer ${session.accessToken}` }
    for (const componentId of ['client-toolful-feature', 'toolful-host']) {
      await http.request(`/api/releases/${componentId}/1.0.0/manifest`, { headers }, { status: 422 }, async (assert: Assertions, response) => {
        assert.equal(response.status, 422)
        assert.match((await response.json() as { error: string }).error, /declared tools are supported only by Service feature components/)
      })
    }
    await http.request('/api/releases/service-toolful-feature/1.0.0/manifest', { headers }, { status: 200 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 200)
      assert.equal(((await response.json() as ReleaseManifest).tools ?? []).length, 1)
    })
  } finally {
    await app.close()
    await archive.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Host retention reads original full installer payload identities and rejects damaged history before deleting any program', { category: 'harness', reason: 'Exercises the production retention owner with historical server-install.hosts and exact bootstrap payload bytes, without separate descriptions or invented markers, while preserving current and actual previous selections.' }, async () => {
  const roles = ['control', 'business'] as const
  const fixture = async () => {
    const root = await mkdtemp(join(tmpdir(), 'legacy-host-retention-')), state = join(root, 'state')
    await mkdir(state)
    const revisions = []
    for (let index = 1; index <= 5; index++) {
      const version = `1.0.${index}`, deployment = join(root, 'deployments', `legacy-${version}`)
      await mkdir(join(deployment, 'bootstrap'), { recursive: true })
      const hosts: Record<string, { version: string; sha256: string }> = {}
      for (const role of roles) {
        const componentId = `${role}-host`, file = `${role === 'control' ? 'server' : 'business'}/index.js`
        const module = Buffer.from(`export const version = ${JSON.stringify(version)};`)
        const bytes = Buffer.from(JSON.stringify({ componentId, version, files: { [file]: module.toString('base64') } }))
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        hosts[role] = { version, sha256 }
        await writeFile(join(deployment, 'bootstrap', `${componentId}.json`), bytes)
        const archive = join(root, 'components', componentId, 'releases', sha256)
        await mkdir(join(archive, file, '..'), { recursive: true }); await writeFile(join(archive, file), module)
      }
      await writeFile(join(deployment, 'server-install.json'), JSON.stringify({ schemaVersion: 1, version, hosts }))
      revisions.push({ version, deployment, hosts })
    }
    for (const role of roles) {
      const componentId = `${role}-host`, base = join(root, 'components', componentId)
      const current = revisions[3]!.hosts[role]!, previous = revisions[1]!.hosts[role]!
      await symlink(`releases/${current.sha256}`, join(base, 'current'))
      await writeFile(join(base, 'identity.env'), `ICODE_COMPONENT_VERSION=${current.version}\nICODE_COMPONENT_SHA256=${current.sha256}\n`)
      await writeFile(join(base, 'program-selection.json'), JSON.stringify({ schemaVersion: 1, componentId,
        current: { componentId, ...current }, previous: { componentId, ...previous } }))
    }
    return { root, state, revisions }
  }
  for (const damage of [undefined, 'payload-bytes', 'declared-identity', 'missing-payload'] as const) {
    const { root, state, revisions } = await fixture()
    try {
      const before = await Promise.all(roles.map(async role => ({
        archives: (await readdir(join(root, 'components', `${role}-host`, 'releases'))).sort(),
        selection: await readFile(join(root, 'components', `${role}-host`, 'program-selection.json')),
        identity: await readFile(join(root, 'components', `${role}-host`, 'identity.env')),
        current: await readlink(join(root, 'components', `${role}-host`, 'current')),
      })))
      const latest = revisions[4]!, raw = join(latest.deployment, 'bootstrap/control-host.json')
      if (damage === 'payload-bytes') await writeFile(raw, Buffer.concat([await readFile(raw), Buffer.from('\n')]))
      if (damage === 'declared-identity') await writeFile(join(latest.deployment, 'server-install.json'), JSON.stringify({ schemaVersion: 1, version: latest.version,
        hosts: { ...latest.hosts, control: { ...latest.hosts.control, version: '9.0.0' } } }))
      if (damage === 'missing-payload') await rm(raw)
      const prune = () => pruneHostProgramVersions({ root, state, protectedHosts: roles.map(role => ({ componentId: `${role}-host`, ...latest.hosts[role]! })) })
      if (damage) await checkpoint.rejects(prune(), damage === 'missing-payload' ? { code: 'ENOENT' } : /archived Host installation artifact identity differs/)
      else {
        const result = await prune()
        checkpoint.equal(result.removed.length, 4)
        checkpoint.equal(result.retained.length, 6)
        checkpoint.deepEqual(result.deferred, [])
      }
      for (const [index, role] of roles.entries()) {
        const base = join(root, 'components', `${role}-host`)
        checkpoint.deepEqual((await readdir(join(base, 'releases'))).sort(), damage ? before[index]!.archives
          : [revisions[1]!, revisions[3]!, revisions[4]!].map(item => item.hosts[role]!.sha256).sort())
        checkpoint.equal(await readlink(join(base, 'current')), before[index]!.current)
        checkpoint.deepEqual(await readFile(join(base, 'identity.env')), before[index]!.identity)
        checkpoint.deepEqual(await readFile(join(base, 'program-selection.json')), before[index]!.selection, 'actual current and previous selection records stay unchanged')
        for (const revision of [revisions[1]!, revisions[3]!, revisions[4]!]) {
          await checkpoint.rejects(readFile(join(base, 'releases', revision.hosts[role]!.sha256, '.program-release.json')), { code: 'ENOENT' })
          await checkpoint.rejects(readFile(join(revision.deployment, 'bootstrap', `${role}-host.release.json`)), { code: 'ENOENT' })
        }
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})
