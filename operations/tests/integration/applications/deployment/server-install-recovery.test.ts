// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { createHash } from 'node:crypto'
import { deploymentFields, loadDeploymentState } from '../../../../applications/deployment/src/delivery/deployment-checkpoint.js'
import { execFile } from 'node:child_process'
import fs, { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile, symlink, readlink, lstat, utimes, copyFile, truncate, link } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { mainTaskJournal } from '../../../../applications/deployment/src/main-task-journal.js'
import { recoverServerInstall, serverInstallStatus } from '../../../../applications/deployment/install/server/install-recovery.js'
import { assertServerStateCapacity, captureServerState, copyServerState, restoreServerState, serverStateScope, verifyServerStateSnapshot } from '../../../../applications/deployment/install/server/server-state.js'
import { createFileCommitter } from '../../../../../console/src/state.js'
import type { Store } from '../../../../../console/src/types.js'
import { storeDeploymentReleaseSnapshot } from '../../../../applications/deployment/src/delivery/deployment-history.js'
import { pruneHostProgramVersions } from '../../../../applications/deployment/src/program-retention.js'
import { affectedServerRoles } from '../../../../applications/deployment/install/server/server-roles.js'
import { build } from 'esbuild'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'

const exec = promisify(execFile)

async function staleSocket(directory: string, target: string) {
  const socket = createServer(), bound = join(directory, 'bound.sock')
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(bound, resolve) })
  try { await rename(bound, target) }
  finally { await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve())) }
  checkpoint.equal((await lstat(target)).isSocket(), true)
}

async function persistedControl(directory: string) {
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'server.json')
  const store: Store = { users: [], sessions: [], automationTokens: [], nodes: [], configDesired: [], serverConfigReports: [], operationBatches: [],
    rollouts: [], featureRollouts: [], serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [] }
  const committer = createFileCommitter(file, undefined, store)
  storeDeploymentReleaseSnapshot(store, 'a'.repeat(64), [], [], '2026-11-09T00:00:00Z')
  await committer.commit({ store, operationsChanged: true })
  store.clientUpdates = []
  storeDeploymentReleaseSnapshot(store, 'b'.repeat(64), [], [], '2026-11-10T00:00:00Z')
  await committer.commit({ store, operationsChanged: true })
  await committer.close()
  await writeFile(file + '.nodes.json', '[]', { mode: 0o600 })
  await mkdir(join(directory, 'keys'))
  await writeFile(join(directory, 'keys', 'control.token'), 'original private management credential', { mode: 0o600 })
  await mkdir(file + '.deployment-records')
  await writeFile(join(file + '.deployment-records', 'retained-record.json'), 'retained immutable archive bytes')
  return file
}

async function treeFiles(directory: string, prefix = ''): Promise<Array<{ path: string; bytes: Buffer; mode: number }>> {
  const files = []
  for (const name of (await fs.readdir(directory)).sort()) {
    const path = join(directory, name), relative = prefix ? `${prefix}/${name}` : name, info = await lstat(path)
    if (info.isDirectory()) files.push(...await treeFiles(path, relative))
    else if (info.isFile()) files.push({ path: relative, bytes: await readFile(path), mode: info.mode & 0o777 })
  }
  return files
}

async function hostProgram(root: string, componentId: 'control-host' | 'business-host', version: string) {
  const code = `export const version = ${JSON.stringify(version)}`
  const sha256 = createHash('sha256').update(JSON.stringify({ componentId, version, files: { 'index.js': Buffer.from(code).toString('base64') } })).digest('hex')
  const identity = { componentId, version, sha256 }, path = join(root, 'components', componentId, 'releases', sha256)
  await mkdir(path, { recursive: true }); await writeFile(join(path, 'index.js'), code)
  await writeFile(join(path, '.program-release.json'), JSON.stringify(identity))
  const release = { ...fixtureRelease(componentId, version, [], { type: 'platform', hostApi: 'server-host-v1', sha256 }), serverRuntime: 'server-runtime-v1' as const }
  return { identity, path, release, environment: `ICODE_COMPONENT_VERSION=${version}\nICODE_COMPONENT_SHA256=${sha256}\n` }
}

caseTest('server role selection projects the actual packaged Compose inputs and distinguishes Host identity from publication selection', { category: 'unit', reason: 'Runs production role selection against the complete shipped Compose template with every required environment input, including actual per-service storage, proxy and runtime references.' }, async () => {
  const compose = await readFile('operations/applications/deployment/install/server/compose.yaml', 'utf8')
  const values: Record<string, string> = Object.fromEntries([...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?required\}/g)].map(match => [match[1]!, `fixture-${match[1]}`]))
  Object.assign(values, { ICODE_TEAMS_IMAGE: `registry.example/teams@sha256:${'a'.repeat(64)}`, ICODE_SERVER_RUNTIME_SHA256: 'a'.repeat(64),
    ICODE_DEPLOYMENT_ROOT: '/opt/icode-teams/test', ICODE_STATE_ROOT: '/var/lib/icode-teams/test', ICODE_PLUGIN_POLICY: '{"defaults":[],"disabled":[],"config":{}}',
    ICODE_PG_URL: 'postgresql://fixture@127.0.0.1/business', ICODE_OBJECT_STORAGE_CONFIG_FILE: '/run/config/original-storage.json', ICODE_GITHUB_PROXY_URL: 'http://127.0.0.1:18080' })
  const select = (nextValues: Record<string, string>, changedHosts: Array<'control' | 'business'> = [], nextCompose = compose) => affectedServerRoles({
    previousCompose: compose, nextCompose, previousValues: values, nextValues, changedHosts, initialize: false,
  })
  checkpoint.deepEqual(select({ ...values }), [])
  const initialized = (patch: Record<string, string>) => affectedServerRoles({
    previousCompose: compose, nextCompose: compose, previousValues: values, nextValues: { ...values, ...patch }, changedHosts: [], initialize: true,
  })
  const unhealthyControl = { ICODE_CONTROL_URL: 'http://127.0.0.1:1' }
  checkpoint.deepEqual(initialized(unhealthyControl), ['business'], 'a probe URL alone does not select retained Control for restart')
  checkpoint.deepEqual(initialized({ ...unhealthyControl, ICODE_CONTROL_MEMORY_LIMIT: '640m' }), ['control', 'business'],
    'the installer must run the failing Control probe during the acceptance rollback scenario')
  checkpoint.deepEqual(select({ ...values, ICODE_SERVER_RELEASES_FILE: '/run/icode-instance/new.releases.json', ICODE_TEAMS_VERSION: '99.0.0', ICODE_SERVER_INSTALL_MATERIALS: 'b'.repeat(64) }), [], 'aggregate publication identity does not restart either process')
  checkpoint.deepEqual(select({ ...values, ICODE_NPM_CATALOG_VERSION: 'new-catalog', ICODE_SERVER_RELEASES_FILE: '/run/icode-instance/new.releases.json' }, ['control']), ['control'])
  for (const key of ['ICODE_NPM_REGISTRY', 'ICODE_PLUGIN_MARKET_REGISTRY', 'ICODE_NPM_CATALOG_VERSION', 'ICODE_CLIENT_PRODUCT_RELEASE_ID', 'ICODE_MAIN_CANDIDATE_FILE']) checkpoint.deepEqual(select({ ...values, [key]: 'changed' }), ['control'], key)
  for (const key of ['ICODE_PG_URL', 'ICODE_OBJECT_STORAGE_CONFIG_FILE', 'ICODE_GITHUB_PROXY_URL']) checkpoint.deepEqual(select({ ...values, [key]: 'changed' }), ['business'], key)
  checkpoint.deepEqual(select({ ...values }, ['business']), ['business'], 'same env_file path still changes role when the frozen Business Host identity changes')
  for (const key of ['ICODE_TEAMS_IMAGE', 'ICODE_SERVER_RUNTIME_SHA256', 'ICODE_STATE_ROOT', 'ICODE_DEPLOYMENT_ROOT', 'ICODE_BUSINESS_TOKEN']) checkpoint.deepEqual(select({ ...values, [key]: 'changed' }), ['control', 'business'], key)
  const changedControlIdentityPath = compose.replace('/components/control-host/identity.env', '/components/control-host/rebound-identity.env')
  checkpoint.notEqual(changedControlIdentityPath, compose)
  checkpoint.deepEqual(select({ ...values }, [], changedControlIdentityPath), ['control'])
  const incomplete = { ...values }; delete incomplete.ICODE_TEAMS_IMAGE
  checkpoint.throws(() => select(incomplete), /required Compose configuration is missing/)
})

caseTest('the server Nginx template verifies artifact and release routes with separate signing keys the renderer reads from separate files', { category: 'unit', reason: 'Reads the shipped ingress template and renderer: Control signs artifact downloads with its own key file while the Chrys archive signs releases with another, so a shared placeholder or a single rendered key would verify one route with the wrong secret.' }, async () => {
  const template = await readFile('operations/applications/deployment/install/server/nginx.conf', 'utf8')
  const block = (marker: string) => {
    const start = template.indexOf(marker)
    checkpoint.ok(start >= 0, marker)
    return template.slice(start, start + 400)
  }
  const occurrences = (text: string, fragment: string) => text.split(fragment).length - 1
  checkpoint.equal(occurrences(template, '__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__'), 1, 'one artifact placeholder')
  checkpoint.equal(occurrences(template, '__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__'), 1, 'one release placeholder')
  const artifacts = block('location ~ "^/artifacts/sha256/')
  checkpoint.match(artifacts, /secure_link_md5 "\$secure_link_expires\$\{uri\}__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__"/)
  checkpoint.equal(occurrences(artifacts, '__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__'), 0, 'artifact route never verifies with the archive key')
  const releases = block('location ~ "^/releases/')
  checkpoint.match(releases, /secure_link_md5 "\$secure_link_expires\$\{uri\}__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__"/)
  checkpoint.equal(occurrences(releases, '__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__'), 0, 'release route never verifies with the artifact key')
  const renderer = await readFile('operations/applications/deployment/install/server/deploy-nginx.sh', 'utf8')
  checkpoint.match(renderer, /artifact_key=\$\(read_key \/opt\/icode-teams\/shared-secrets\/artifact-archive-signing-key\)/)
  checkpoint.match(renderer, /chrys_key=\$\(read_key \/opt\/icode-teams\/shared-secrets\/chrys-archive-signing-key\)/)
  checkpoint.match(renderer, /sed -e "s\/__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__\/\$artifact_key\/" -e "s\/__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__\/\$chrys_key\/"/)
  checkpoint.match(renderer, /test -s "\$1" \|\| \{ echo "missing signing key: \$1" >&2; exit 1; \}/)
  checkpoint.match(renderer, /test "\$\{#value\}" -ge 43 \|\| \{ echo "invalid signing key: \$1" >&2; exit 1; \}/)
  for (const file of ['server-stack.prod.env.example', 'server-stack.test.env.example']) {
    const stack = await readFile(`operations/applications/deployment/install/server/${file}`, 'utf8')
    const value = (name: string) => stack.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1] ?? ''
    checkpoint.match(value('ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE'), /\/artifact-archive-signing-key$/, `${file} provisions the artifact key Control signs downloads with`)
    checkpoint.match(value('ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE'), /\/chrys-archive-signing-key$/, `${file} provisions the archive key releases are verified with`)
    checkpoint.notEqual(value('ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE'), value('ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE'), `${file} never points both secrets at one key material`)
  }
})

caseTest('the 18089 ingress forwards the Chrys archive prefix to the worker listening beside it', { category: 'unit', reason: 'Reads the shipped site template the deploy script installs together with the worker port: the catalog route has to live in that one file, otherwise a standalone snippet nobody includes leaves every device with a 404 catalog.' }, async () => {
  const template = await readFile('operations/applications/deployment/install/server/nginx.conf', 'utf8')
  const occurrences = template.split('location ^~ /internal/chrys-archive/').length - 1
  checkpoint.equal(occurrences, 1, 'one archive route in the deployed site file')
  const site = template.slice(template.indexOf('listen 18089 ssl;'))
  checkpoint.ok(site.length > 0, 'the archive origin is the artifact ingress')
  const start = site.indexOf('location ^~ /internal/chrys-archive/')
  checkpoint.ok(start >= 0, 'the artifact ingress owns the archive catalog')
  const route = site.slice(start, site.indexOf('}', start) + 1)
  const workerPort = (await readFile('engineering/release/archive/artifact-worker.env.example', 'utf8')).match(/^ICODE_CHRYS_ARCHIVE_SERVICE_PORT=(\d+)$/m)?.[1]
  checkpoint.ok(workerPort, 'the worker declares the port it listens on')
  checkpoint.match(route, new RegExp(`proxy_pass http://127\\.0\\.0\\.1:${workerPort};`))
  checkpoint.match(route, /proxy_set_header Authorization \$http_authorization;/)
  checkpoint.equal(route.split('client_max_body_size').length - 1, 1)
  checkpoint.match(route, /client_max_body_size 1k;/)
  checkpoint.match(route, /proxy_read_timeout 10m;/)
})

caseTest('the server Nginx template rejects /metrics on both public Control ingress blocks', { category: 'unit', reason: 'Reads the shipped site template: public Control proxies must not forward the Prometheus scrape endpoint.' }, async () => {
  const template = await readFile('operations/applications/deployment/install/server/nginx.conf', 'utf8')
  for (const port of [18087, 18088]) {
    const start = template.indexOf(`listen ${port} ssl;`)
    checkpoint.ok(start >= 0, `port ${port} block present`)
    const next = template.indexOf('\nserver {', start)
    const block = template.slice(start, next < 0 ? template.length : next)
    const exact = block.indexOf('location = /metrics { return 404; }')
    const prefix = block.indexOf('location ^~ /metrics/ { return 404; }')
    const fallback = block.indexOf('location / {')
    checkpoint.ok(exact >= 0 && prefix >= 0, `port ${port} rejects /metrics`)
    checkpoint.ok(exact < fallback && prefix < fallback, `port ${port} rejects /metrics before the Control fallback`)
    checkpoint.equal(block.slice(exact, prefix).includes('proxy_pass'), false, `port ${port} never proxies /metrics`)
  }
  const deploy = await readFile('operations/applications/deployment/install/server/deploy-nginx.sh', 'utf8')
  checkpoint.match(deploy, /for port in 18087 18088; do/)
  checkpoint.match(deploy, /test "\$code" = 404/)
})

caseTest('Host program retention keeps three trusted versions per component including current and target without using directory timestamps', { category: 'harness', reason: 'Creates real immutable Host program directories and installed symlinks, then calls production retention; version metadata and protected references determine selection while business state remains unchanged.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'host-program-retention-')), root = join(directory, 'root'), state = join(directory, 'state')
  try {
    await mkdir(root); await mkdir(state)
    const versions = await Promise.all(['1.0.0', '1.0.1', '1.0.2', '1.0.10', '1.1.0'].map(version => hostProgram(root, 'control-host', version)))
    await symlink(`releases/${versions[0]!.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    await writeFile(join(root, 'components', 'control-host', 'identity.env'), versions[0]!.environment)
    await utimes(versions[1]!.path, new Date('2099-01-01Z'), new Date('2099-01-01Z'))
    await mkdir(join(state, 'business')); await writeFile(join(state, 'business', 'data'), 'private durable business data')
    const inode = (await lstat(join(state, 'business', 'data'))).ino
    const result = await pruneHostProgramVersions({ root, state, protectedHosts: [versions[4]!.identity] })
    checkpoint.deepEqual(result.retained.sort(), [versions[0]!.path, versions[3]!.path, versions[4]!.path].sort())
    checkpoint.deepEqual(result.removed.sort(), [versions[1]!.path, versions[2]!.path].sort())
    checkpoint.deepEqual(result.deferred, [])
    checkpoint.equal(await readlink(join(root, 'components', 'control-host', 'current')), `releases/${versions[0]!.identity.sha256}`)
    checkpoint.equal((await lstat(join(state, 'business', 'data'))).ino, inode)
    checkpoint.equal(await readFile(join(state, 'business', 'data'), 'utf8'), 'private durable business data')
    const again = await pruneHostProgramVersions({ root, state, protectedHosts: [versions[4]!.identity] })
    checkpoint.deepEqual(again.removed, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('Host retention protects unfinished installation and updater references above three versions until those original records settle', { category: 'harness', reason: 'Exercises production retention with real frozen schema3 installation and updater records; protected versions may exceed the steady limit without deleting recoverable programs.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'host-pending-retention-')), root = join(directory, 'root'), state = join(directory, 'state')
  try {
    await mkdir(root); await mkdir(state)
    const versions = await Promise.all(['1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4'].map(version => hostProgram(root, 'control-host', version)))
    await symlink(`releases/${versions[0]!.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    await writeFile(join(root, 'components', 'control-host', 'identity.env'), versions[0]!.environment)
    const pending = join(state, '.server-install-original'); await mkdir(pending, { mode: 0o700 })
    const journal = await mainTaskJournal(pending)
    await journal.save('recovery', { schemaVersion: 3, root, state, environment: 'test', systemdDir: join(directory, 'systemd'), release: '1.0.0',
      affectedRoles: ['control'], stateScopes: [serverStateScope('control')], previousComponents: { control: { current: `releases/${versions[1]!.identity.sha256}`, identity: Buffer.from(versions[1]!.environment).toString('base64') }, business: {} } })
    const updates = join(root, 'host-update-operations'); await mkdir(updates)
    const deployment: HostDeploymentState = { id: 'original', contractVersion: 3, status: 'ready', createdAt: '2026-11-10T00:00:00Z',
      coordinated: { planId: 'a'.repeat(64), preparationId: 'b'.repeat(64), action: 'prepare' },
      components: [{ componentId: 'control-host', from: versions[2]!.release, to: versions[3]!.release }] }
    const previous = { 'control-host': { target: `releases/${versions[2]!.identity.sha256}`, identity: versions[2]!.environment } }
    const intent = createHash('sha256').update(JSON.stringify({ planId: deployment.coordinated!.planId, preparationId: deployment.coordinated!.preparationId,
      components: deployment.components.map(item => ({ componentId: item.componentId, from: item.from.sha256, to: item.to.sha256 })) })).digest('hex')
    await writeFile(join(updates, 'original.json'), JSON.stringify({ phase: 'ready', deployment, previous, intent, preparedDigests: { 'control-host': versions[3]!.identity.sha256 } }))
    const result = await pruneHostProgramVersions({ root, state, protectedHosts: [versions[4]!.identity] })
    checkpoint.deepEqual(result.removed, [])
    checkpoint.deepEqual(result.deferred, [{ componentId: 'control-host', protectedVersions: 5, limit: 3 }])
    checkpoint.equal((await fs.readdir(join(root, 'components', 'control-host', 'releases'))).length, 5)
    await rm(pending, { recursive: true })
    await rm(join(root, 'components', 'control-host', 'current')); await symlink(`releases/${versions[3]!.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    await writeFile(join(root, 'components', 'control-host', 'identity.env'), versions[3]!.environment)
    await writeFile(join(updates, 'original.json'), JSON.stringify({ phase: 'completed', deployment: { ...deployment, status: 'completed' }, previous, intent, preparedDigests: { 'control-host': versions[3]!.identity.sha256 } }))
    await writeFile(join(root, 'components', 'control-host', 'program-selection.json'), JSON.stringify({ schemaVersion: 1, componentId: 'control-host', current: versions[3]!.identity, previous: versions[0]!.identity }))
    const settled = await pruneHostProgramVersions({ root, state, protectedHosts: [versions[4]!.identity] })
    checkpoint.equal(settled.retained.length, 4)
    checkpoint.deepEqual(settled.deferred, [{ componentId: 'control-host', protectedVersions: 4, limit: 3 }])
    checkpoint.deepEqual(settled.retained.sort(), [versions[0]!.path, versions[2]!.path, versions[3]!.path, versions[4]!.path].sort(), 'a matching installer selector and a completed updater may prove different previous versions after returning to the same current target; both remain protected')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('Host retention validates every retained metadata file and redirected program tree before deleting any version', { category: 'harness', reason: 'Real corrupt metadata and symlinked program trees must reject the complete deletion plan without changing the installed identity or unrelated bytes.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'host-invalid-retention-')), root = join(directory, 'root'), state = join(directory, 'state')
  try {
    await mkdir(root); await mkdir(state)
    const versions = await Promise.all(['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map(version => hostProgram(root, 'control-host', version)))
    await symlink(`releases/${versions[3]!.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    await writeFile(join(root, 'components', 'control-host', 'identity.env'), versions[3]!.environment)
    const original = await fs.readdir(join(root, 'components', 'control-host', 'releases'))
    const file = join(versions[0]!.path, '.program-release.json'), bytes = await readFile(file)
    for (const invalid of ['{', JSON.stringify({ ...versions[0]!.identity, version: 'not-a-version' }), JSON.stringify({ ...versions[0]!.identity, sha256: '0'.repeat(64) })]) {
      await writeFile(file, invalid)
      await checkpoint.rejects(pruneHostProgramVersions({ root, state, protectedHosts: [] }))
      checkpoint.deepEqual(await fs.readdir(join(root, 'components', 'control-host', 'releases')), original)
      checkpoint.equal(await readFile(join(root, 'components', 'control-host', 'identity.env'), 'utf8'), versions[3]!.environment)
    }
    await writeFile(file, bytes)
    const outside = join(directory, 'unrelated'); await mkdir(outside); await writeFile(join(outside, 'private'), 'unrelated private bytes')
    await symlink(outside, join(versions[0]!.path, 'redirected'))
    await checkpoint.rejects(pruneHostProgramVersions({ root, state, protectedHosts: [] }), /redirected|nonregular/)
    checkpoint.deepEqual(await fs.readdir(join(root, 'components', 'control-host', 'releases')), original)
    checkpoint.equal(await readFile(join(outside, 'private'), 'utf8'), 'unrelated private bytes')
    await rm(join(versions[0]!.path, 'redirected'))
    const selector = join(root, 'components', 'control-host', 'program-selection.json')
    const valid = { schemaVersion: 1, componentId: 'control-host', current: versions[3]!.identity, previous: versions[0]!.identity }
    for (const invalid of ['{', JSON.stringify({ ...valid, previous: valid.current }), JSON.stringify({ ...valid, extra: true }), JSON.stringify({ ...valid, current: { ...valid.current, componentId: 'business-host' } })]) {
      await writeFile(selector, invalid)
      await checkpoint.rejects(pruneHostProgramVersions({ root, state, protectedHosts: [] }))
      checkpoint.deepEqual(await fs.readdir(join(root, 'components', 'control-host', 'releases')), original, 'bad selectors reject before deleting any revision')
    }
    await writeFile(selector, JSON.stringify({ ...valid, current: versions[1]!.identity }))
    const stale = await pruneHostProgramVersions({ root, state, protectedHosts: [] })
    checkpoint.deepEqual(stale.removed, [versions[0]!.path], 'a stale selector is historical metadata and cannot pin an unrelated previous for the actual current Host')
    checkpoint.equal(await readlink(join(root, 'components', 'control-host', 'current')), `releases/${versions[3]!.identity.sha256}`)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('Host retention reports real deletion permission failures without changing current metadata', { category: 'harness', reason: 'Runs the bundled production retention module as an unprivileged OS user against readable metadata and nonwritable history directories; a real EACCES must remain explicit.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'host-retention-permissions-')), root = join(directory, 'root'), state = join(directory, 'state'), programRoot = join(root, 'components', 'control-host', 'releases')
  try {
    await chmod(directory, 0o755); await mkdir(root); await mkdir(state)
    const versions = await Promise.all(['1.0.0', '1.0.1', '1.0.2', '1.0.3'].map(version => hostProgram(root, 'control-host', version)))
    await symlink(`releases/${versions[3]!.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    const identity = join(root, 'components', 'control-host', 'identity.env'); await writeFile(identity, versions[3]!.environment)
    await chmod(programRoot, 0o555)
    const entry = join(directory, 'retention.cjs')
    await build({ entryPoints: ['operations/applications/deployment/src/program-retention.ts'], outfile: entry, bundle: true, platform: 'node', format: 'cjs', target: 'node24' })
    const script = `const { pruneHostProgramVersions }=require(process.argv[1]); (async()=>{ try { await pruneHostProgramVersions(JSON.parse(process.argv[2])); throw Error('unexpected-success'); } catch(error) { if(error.code!=='EACCES') throw error; process.stdout.write(error.code); } })().catch(error=>{console.error(error);process.exitCode=1;});`
    const before = await readFile(identity), current = await readlink(join(root, 'components', 'control-host', 'current'))
    const result = await exec(process.execPath, ['-e', script, entry, JSON.stringify({ root, state, protectedHosts: [] })], { ...(process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {}), timeout: 15_000 })
    checkpoint.equal(result.stdout, 'EACCES')
    checkpoint.deepEqual(await readFile(identity), before)
    checkpoint.equal(await readlink(join(root, 'components', 'control-host', 'current')), current)
    checkpoint.equal((await fs.readdir(programRoot)).length, 4)
  } finally {
    try { await chmod(programRoot, 0o755) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('server state capacity budgets complete staging and rollback before accepting available blocks and inodes', { category: 'harness', reason: 'Measures real directories, sparse files, hard links, an external symlink and a stale socket; controlled filesystem availability proves both disk and inode exhaustion reject without copying.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'server-state-capacity-')), state = join(directory, 'state')
  try {
    await mkdir(join(state, 'control'), { recursive: true }); await mkdir(join(state, 'business'))
    const source = join(state, 'control', 'private.json'), sparse = join(state, 'business', 'large-sparse')
    await writeFile(source, 'private state'); await writeFile(sparse, ''); await truncate(sparse, 32 * 1024 * 1024)
    await link(source, join(state, 'business', 'hard-link'))
    await symlink(join(directory, 'external-not-copied'), join(state, 'business', 'external-link'))
    await staleSocket(directory, join(state, 'business', 'stale.sock'))
    const budget = await assertServerStateCapacity(state)
    checkpoint.equal(budget.copyInodes, '6', 'each copied path counts, sockets and linked targets do not')
    checkpoint.ok(BigInt(budget.copyBytes) >= 32n * 1024n * 1024n, 'logical sparse length is budgeted instead of its allocated source blocks')
    checkpoint.ok(BigInt(budget.requiredBytes) >= 2n * BigInt(budget.copyBytes) + 256n * 1024n * 1024n)
    checkpoint.ok(BigInt(budget.requiredInodes) >= 2n * BigInt(budget.copyInodes) + 1024n)
    const actual = await fs.statfs(state, { bigint: true })
    for (const unavailable of [{ bavail: 0n }, { ffree: 0n }]) {
      const mock = t.mock.method(fs, 'statfs', async () => ({ ...actual, ...unavailable }))
      try { await checkpoint.rejects(assertServerStateCapacity(state), /insufficient server state capacity before stopping writers/) }
      finally { mock.mock.restore() }
    }
    const missingAccounting = t.mock.method(fs, 'statfs', async () => ({ ...actual, files: 0n }))
    try { await checkpoint.rejects(assertServerStateCapacity(state), /filesystem capacity is unavailable/) }
    finally { missingAccounting.mock.restore() }
    await exec('mkfifo', [join(state, 'business', 'unsupported-fifo')])
    await checkpoint.rejects(assertServerStateCapacity(state), { code: 'ERR_FS_CP_FIFO_PIPE' })
    await rm(join(state, 'business', 'unsupported-fifo'))
    await rename(join(state, 'control'), join(directory, 'redirected-control'))
    await symlink(join(directory, 'redirected-control'), join(state, 'control'))
    await checkpoint.rejects(assertServerStateCapacity(state), /real directories on the transaction filesystem/)
    checkpoint.equal(await readFile(join(directory, 'redirected-control', 'private.json'), 'utf8'), 'private state')
    checkpoint.deepEqual((await fs.readdir(state)).sort(), ['business', 'control'], 'preflight creates no transaction or state copy')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('server state capacity ignores vanished transient child entries while failing on missing roots and non-ENOENT errors', { category: 'harness', reason: 'Simulates deterministic live-writer atomic rename races (*.tmp -> final and vanished child directory) during pre-stop capacity accounting while proving missing role roots and EACCES/ENOTDIR/FIFO errors still fail explicitly.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'server-state-capacity-race-')), state = join(directory, 'state')
  const controlDir = join(state, 'control'), businessDir = join(state, 'business')
  try {
    await mkdir(controlDir, { recursive: true }); await mkdir(businessDir)
    const nodesFile = join(controlDir, 'server.json.nodes.json')
    const tmpFile = join(controlDir, 'server.json.nodes.json.tmp')
    const transientDir = join(controlDir, 'transient-dir')
    await writeFile(nodesFile, '{"nodes":[]}')
    await writeFile(tmpFile, '{"nodes":[{"id":"node-1"}]}')
    await mkdir(transientDir)
    await writeFile(join(transientDir, 'pending.tmp'), 'ephemeral')
    await writeFile(join(businessDir, 'live.json'), '{}')

    const realReaddir = fs.readdir.bind(fs)
    let renamedTmp = false, removedTransientDir = false
    const raceReaddir = t.mock.method(fs, 'readdir', (async (target: Parameters<typeof fs.readdir>[0], options?: Parameters<typeof fs.readdir>[1]) => {
      const resolved = String(target)
      if (resolved === transientDir && !removedTransientDir) {
        removedTransientDir = true
        await rm(transientDir, { recursive: true, force: true })
        return realReaddir(target, options as never)
      }
      const entries = await realReaddir(target, options as never)
      if (resolved === controlDir && !renamedTmp) {
        renamedTmp = true
        await rename(tmpFile, nodesFile)
      }
      return entries
    }) as typeof fs.readdir)
    try {
      const budget = await assertServerStateCapacity(state, [serverStateScope('control')])
      checkpoint.equal(renamedTmp, true)
      checkpoint.equal(removedTransientDir, true)
      checkpoint.ok(BigInt(budget.copyBytes) > 0n)
      checkpoint.ok(BigInt(budget.copyInodes) >= 1n)
    } finally { raceReaddir.mock.restore() }

    await writeFile(tmpFile, '{"nodes":[{"id":"node-2"}]}')
    let unlinkedTmp = false
    const unscopedRace = t.mock.method(fs, 'readdir', (async (target: Parameters<typeof fs.readdir>[0], options?: Parameters<typeof fs.readdir>[1]) => {
      const entries = await realReaddir(target, options as never)
      if (String(target) === controlDir && !unlinkedTmp) {
        unlinkedTmp = true
        await rm(tmpFile)
      }
      return entries
    }) as typeof fs.readdir)
    try {
      const budget = await assertServerStateCapacity(state)
      checkpoint.equal(unlinkedTmp, true)
      checkpoint.ok(BigInt(budget.copyBytes) > 0n)
    } finally { unscopedRace.mock.restore() }

    const realLstat = fs.lstat.bind(fs)
    const eaccesMock = t.mock.method(fs, 'lstat', (async (target: Parameters<typeof fs.lstat>[0], options?: Parameters<typeof fs.lstat>[1]) => {
      if (String(target) === nodesFile) throw Object.assign(new Error(`EACCES: permission denied, lstat '${nodesFile}'`), { code: 'EACCES' })
      return realLstat(target, options as never)
    }) as typeof fs.lstat)
    try {
      await checkpoint.rejects(assertServerStateCapacity(state, [serverStateScope('control')]), { code: 'EACCES' })
    } finally { eaccesMock.mock.restore() }

    const subDir = join(controlDir, 'nested')
    await mkdir(subDir)
    const enotdirMock = t.mock.method(fs, 'readdir', (async (target: Parameters<typeof fs.readdir>[0], options?: Parameters<typeof fs.readdir>[1]) => {
      if (String(target) === subDir) throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${subDir}'`), { code: 'ENOTDIR' })
      return realReaddir(target, options as never)
    }) as typeof fs.readdir)
    try {
      await checkpoint.rejects(assertServerStateCapacity(state, [serverStateScope('control')]), { code: 'ENOTDIR' })
    } finally { enotdirMock.mock.restore() }
    await rm(subDir, { recursive: true, force: true })

    await exec('mkfifo', [join(controlDir, 'unsupported-fifo')])
    try {
      await checkpoint.rejects(assertServerStateCapacity(state, [serverStateScope('control')]), { code: 'ERR_FS_CP_FIFO_PIPE' })
    } finally { await rm(join(controlDir, 'unsupported-fifo')) }

    let removedRoleRoot = false
    const vanishedRootMock = t.mock.method(fs, 'readdir', (async (target: Parameters<typeof fs.readdir>[0], options?: Parameters<typeof fs.readdir>[1]) => {
      if (String(target) === controlDir && !removedRoleRoot) {
        removedRoleRoot = true
        await rm(controlDir, { recursive: true, force: true })
      }
      return realReaddir(target, options as never)
    }) as typeof fs.readdir)
    try {
      await checkpoint.rejects(assertServerStateCapacity(state), { code: 'ENOENT' })
      checkpoint.equal(removedRoleRoot, true)
    } finally { vanishedRootMock.mock.restore() }

    await checkpoint.rejects(assertServerStateCapacity(state, [serverStateScope('control')]), { code: 'ENOENT' })
    await checkpoint.rejects(assertServerStateCapacity(state), { code: 'ENOENT' })
    await checkpoint.rejects(assertServerStateCapacity(join(directory, 'missing-state')), { code: 'ENOENT' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('server state copy omits only Unix socket inodes while preserving credentials and rejecting other filesystem errors', { category: 'harness', reason: 'Uses a real stale Unix socket, regular files, a symlink, FIFO and unprivileged file reads to verify the shared installation and recovery copy contract.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'server-state-copy-')), source = join(directory, 'source'), destination = join(directory, 'copied')
  try {
    await mkdir(join(source, 'lark-cli', 'events', 'cli_real'), { recursive: true })
    await mkdir(join(source, 'lark-cli-data'))
    const socket = join(source, 'lark-cli', 'events', 'cli_real', 'bus.sock')
    await staleSocket(directory, socket)
    const credentials = join(source, 'lark-cli-data', 'credentials.json'), ordinary = join(source, 'lark-cli', 'bus.sock')
    const bytes = Buffer.from([0, 1, 255, 42]), time = new Date('2026-10-01T12:00:00Z')
    await writeFile(credentials, bytes, { mode: 0o600 }); await utimes(credentials, time, time)
    await writeFile(ordinary, 'persistent data despite the socket filename')
    await symlink(credentials, join(source, 'credentials-link'))
    await copyServerState(source, destination)
    checkpoint.deepEqual(await readFile(join(destination, 'lark-cli-data', 'credentials.json')), bytes)
    checkpoint.equal((await lstat(join(destination, 'lark-cli-data', 'credentials.json'))).mode & 0o777, 0o600)
    checkpoint.equal((await lstat(join(destination, 'lark-cli-data', 'credentials.json'))).mtimeMs, time.getTime())
    checkpoint.equal(await readFile(join(destination, 'lark-cli', 'bus.sock'), 'utf8'), 'persistent data despite the socket filename')
    checkpoint.equal(await readlink(join(destination, 'credentials-link')), credentials)
    await checkpoint.rejects(lstat(join(destination, 'lark-cli', 'events', 'cli_real', 'bus.sock')), { code: 'ENOENT' })
    checkpoint.equal((await lstat(socket)).isSocket(), true, 'copying never deletes the source IPC endpoint')
    await checkpoint.rejects(copyServerState(join(directory, 'missing'), join(directory, 'missing-copy')), { code: 'ENOENT' })
    await checkpoint.rejects(copyServerState(credentials, join(directory, 'file-root')), /source must be a directory/)
    await exec('mkfifo', [join(source, 'unsupported-fifo')])
    await checkpoint.rejects(copyServerState(source, join(directory, 'fifo-copy')), { code: 'ERR_FS_CP_FIFO_PIPE' })
    await rm(join(source, 'unsupported-fifo'))
    await chmod(directory, 0o755); await chmod(source, 0o755)
    const writable = join(directory, 'writable'); await mkdir(writable, { mode: 0o777 }); await chmod(writable, 0o777)
    await chmod(credentials, 0)
    const entryFile = join(directory, 'server-state.ts')
    await copyFile(new URL('../../../../applications/deployment/install/server/server-state.ts', import.meta.url), entryFile)
    const entry = pathToFileURL(entryFile).href
    const script = `import { copyServerState } from ${JSON.stringify(entry)}; try { await copyServerState(process.argv[1], process.argv[2]); process.stdout.write('unexpected-success'); } catch (error) { process.stdout.write(error.code); }`
    const result = await exec(process.execPath, ['--input-type=module', '-e', script, source, join(writable, 'permission-copy')],
      { ...(process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {}), timeout: 15_000 })
    checkpoint.equal(result.stdout, 'EACCES', 'an unreadable credential must fail instead of being skipped')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('Control upgrade snapshot retains both committed checkpoints immutable snapshots nodes and credentials while excluding disposable caches', { category: 'harness', reason: 'Uses the production Control committer to create both checkpoint slots and immutable catalogs, then measures and captures real files with large disposable caches outside the recovery scope.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'control-upgrade-snapshot-')), source = join(directory, 'control'), snapshot = join(directory, 'snapshot')
  try {
    const file = await persistedControl(source), retained = await treeFiles(source)
    for (const name of ['server.json.operations.0.json', 'server.json.operations.1.json', 'server.json.deployments.0.json', 'server.json.deployments.1.json', 'server.json.nodes.json', 'keys/control.token']) {
      checkpoint.ok(retained.some(item => item.path === name), `the production fixture must actually contain ${name}`)
    }
    const root = JSON.parse(await readFile(file, 'utf8'))
    checkpoint.ok(root.operationSnapshot && root.deploymentSnapshot, 'the small Control root must reference its actual split checkpoints')
    checkpoint.equal((await fs.readdir(file + '.release-snapshots')).length, 2)
    for (const name of ['npm-cache', 'deployment-artifacts', 'deployment-tools', 'logs']) {
      await mkdir(join(source, name)); await writeFile(join(source, name, 'disposable'), ''); await truncate(join(source, name, 'disposable'), 16 * 1024 * 1024)
    }
    for (const name of ['server.json.bak', 'server.json.bak-original']) await writeFile(join(source, name), 'manual backup kept outside the transaction')
    const result = await captureServerState(source, snapshot, serverStateScope('control'))
    await verifyServerStateSnapshot(snapshot, result)
    checkpoint.deepEqual(await treeFiles(snapshot), retained, 'the bounded snapshot contains all persistent bytes and none of the disposable roots')
    for (const name of ['npm-cache', 'deployment-artifacts', 'deployment-tools', 'logs', 'server.json.bak', 'server.json.bak-original']) {
      await checkpoint.rejects(lstat(join(snapshot, name)), { code: 'ENOENT' })
      checkpoint.ok(await lstat(join(source, name)), 'snapshotting never cleans the live cache or manual backup')
    }
    await writeFile(join(snapshot, 'keys', 'control.token'), 'damaged backup credential')
    await checkpoint.rejects(verifyServerStateSnapshot(snapshot, result), /snapshot integrity mismatch/)
    checkpoint.equal(await readFile(join(source, 'keys', 'control.token'), 'utf8'), 'original private management credential')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('scoped capacity ignores untouched Business data and Control caches but rejects selected persistent exhaustion before copying', { category: 'harness', reason: 'Measures actual scoped persistent files under controlled filesystem availability; real sparse data and an unsupported FIFO in the untouched Business role must not enter a Control-only pre-stop budget.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'server-scoped-capacity-')), state = join(directory, 'state')
  try {
    await persistedControl(join(state, 'control'))
    await mkdir(join(state, 'control', 'npm-cache')); await mkdir(join(state, 'business', 'objects'), { recursive: true })
    for (const file of [join(state, 'control', 'npm-cache', 'archive'), join(state, 'business', 'objects', 'persistent')]) {
      await writeFile(file, ''); await truncate(file, 128 * 1024 * 1024)
    }
    await exec('mkfifo', [join(state, 'business', 'unselected-fifo')])
    const actual = await fs.statfs(state, { bigint: true })
    const limited = t.mock.method(fs, 'statfs', async () => ({ ...actual, bavail: 300n * 1024n * 1024n / actual.bsize }))
    try {
      const budget = await assertServerStateCapacity(state, [serverStateScope('control')])
      checkpoint.ok(BigInt(budget.copyBytes) < 1024n * 1024n)
      checkpoint.ok(BigInt(budget.requiredBytes) < 300n * 1024n * 1024n)
      await checkpoint.rejects(assertServerStateCapacity(state), { code: 'ERR_FS_CP_FIFO_PIPE' }, 'the old full-copy helper retains its strict unsupported-file contract')
      await writeFile(join(state, 'control', 'required-state'), ''); await truncate(join(state, 'control', 'required-state'), 32 * 1024 * 1024)
      await checkpoint.rejects(assertServerStateCapacity(state, [serverStateScope('control')]), /insufficient server state capacity before stopping writers/)
    } finally { limited.mock.restore() }
    checkpoint.deepEqual((await fs.readdir(state)).sort(), ['business', 'control'], 'pre-stop accounting never creates or copies transaction state')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('Business upgrade snapshots restore active operations and deployment metadata without rewinding data objects authentication or program revisions', { category: 'harness', reason: 'Captures and restores the production Business metadata scope on a real filesystem, including a metadata directory absent before the upgrade; unrelated durable data and program inodes remain original.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'business-upgrade-snapshot-')), source = join(directory, 'business'), snapshot = join(directory, 'snapshot'), staging = join(directory, 'restore')
  const originalUmask = process.umask(0o022)
  try {
    for (const name of ['server-components/operations', 'server-components/plugin/1.0.0', 'objects', 'auth', 'data']) await mkdir(join(source, name), { recursive: true })
    await writeFile(join(source, 'server-components', 'active.json'), '[{"componentId":"plugin","version":"1.0.0"}]')
    await writeFile(join(source, 'server-components', 'operations', 'original.json'), '{"original-operation":"retained"}')
    for (const name of ['server-components/plugin/1.0.0/program.js', 'objects/body', 'auth/login.json', 'data/business.json']) await writeFile(join(source, name), `original ${name}`)
    const durable = await Promise.all(['', 'server-components/plugin/1.0.0/program.js', 'objects/body', 'auth/login.json', 'data/business.json'].map(async name => {
      const path = join(source, name), info = await lstat(path)
      return { name, ino: info.ino, bytes: info.isFile() ? await readFile(path) : undefined }
    }))
    const result = await captureServerState(source, snapshot, serverStateScope('business'))
    checkpoint.deepEqual((await treeFiles(snapshot)).map(item => item.path), ['server-components/active.json', 'server-components/operations/original.json'])
    await writeFile(join(source, 'server-components', 'active.json'), '[{"componentId":"plugin","version":"2.0.0"}]')
    await rm(join(source, 'server-components', 'operations', 'original.json')); await writeFile(join(source, 'server-components', 'operations', 'candidate.json'), '{"candidate":"uncommitted"}')
    await mkdir(join(source, 'server-components', 'deployments')); await writeFile(join(source, 'server-components', 'deployments', 'candidate.json'), '{"candidate":"pending"}')
    process.umask(0o077)
    await restoreServerState(snapshot, source, result, staging)
    checkpoint.equal(await readFile(join(source, 'server-components', 'active.json'), 'utf8'), '[{"componentId":"plugin","version":"1.0.0"}]')
    checkpoint.deepEqual(await fs.readdir(join(source, 'server-components', 'operations')), ['original.json'])
    await checkpoint.rejects(lstat(join(source, 'server-components', 'deployments')), { code: 'ENOENT' }, 'metadata absent in the baseline must not survive from a failed candidate')
    for (const item of durable) {
      const path = join(source, item.name)
      checkpoint.equal((await lstat(path)).ino, item.ino)
      if (item.bytes) checkpoint.deepEqual(await readFile(path), item.bytes)
    }
    await verifyServerStateSnapshot(snapshot, result)
  } finally { process.umask(originalUmask); await rm(directory, { recursive: true, force: true }) }
})

caseTest('scoped metadata recovery verifies immutable backup before touching live files and resumes after another real rename failure', { category: 'harness', reason: 'Injects one real restore rename failure after a partial metadata restore, then resumes from the same production snapshot; corrupt backup and live caches must remain untouched.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'scoped-metadata-recovery-')), source = join(directory, 'control'), snapshot = join(directory, 'snapshot'), staging = join(directory, 'restore')
  try {
    await persistedControl(source)
    const original = await treeFiles(source), rootInode = (await lstat(source)).ino
    await mkdir(join(source, 'npm-cache')); await writeFile(join(source, 'npm-cache', 'current'), 'cache created outside metadata recovery')
    const cacheInode = (await lstat(join(source, 'npm-cache', 'current'))).ino
    const result = await captureServerState(source, snapshot, serverStateScope('control'))
    const relocated = join(directory, 'relocated-snapshot'), unrelated = join(directory, 'unrelated-control')
    await fs.cp(snapshot, relocated, { recursive: true }); await mkdir(unrelated); await writeFile(join(unrelated, 'private'), 'unrelated live state')
    await checkpoint.rejects(verifyServerStateSnapshot(relocated, result), /snapshot directory identity differs/)
    await checkpoint.rejects(restoreServerState(snapshot, unrelated, result, staging), /snapshot restoration identity differs/)
    checkpoint.equal(await readFile(join(unrelated, 'private'), 'utf8'), 'unrelated live state')
    const saved = await readFile(join(snapshot, 'server.json'))
    await writeFile(join(snapshot, 'server.json'), 'corrupt snapshot')
    await writeFile(join(source, 'server.json'), 'candidate metadata')
    await checkpoint.rejects(restoreServerState(snapshot, source, result, staging), /snapshot integrity mismatch/)
    checkpoint.equal(await readFile(join(source, 'server.json'), 'utf8'), 'candidate metadata', 'corrupt recovery input is rejected before replacing live metadata')
    await writeFile(join(snapshot, 'server.json'), saved)
    const realRename = fs.rename
    let interrupted = false
    const fault = t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      if (!interrupted && String(from) === join(staging, 'server.json')) { interrupted = true; throw Object.assign(new Error('second scoped restore interruption'), { code: 'EIO' }) }
      return realRename(from, to)
    })
    try { await checkpoint.rejects(restoreServerState(snapshot, source, result, staging), /second scoped restore interruption/) }
    finally { fault.mock.restore() }
    checkpoint.equal(interrupted, true, 'the failure must occur inside the actual scoped restore')
    await verifyServerStateSnapshot(snapshot, result)
    await restoreServerState(snapshot, source, result, staging)
    for (const item of original) {
      checkpoint.deepEqual(await readFile(join(source, item.path)), item.bytes)
      checkpoint.equal((await lstat(join(source, item.path))).mode & 0o777, item.mode)
    }
    checkpoint.equal((await lstat(source)).ino, rootInode)
    checkpoint.equal((await lstat(join(source, 'npm-cache', 'current'))).ino, cacheInode)
    checkpoint.equal(await readFile(join(source, 'npm-cache', 'current'), 'utf8'), 'cache created outside metadata recovery')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('server installation recovery preserves original snapshots across a second failure and excludes an active installer', { category: 'harness', reason: 'Exercises real private filesystem journals, kernel locking and restore operations with controlled service commands; does not claim a Docker host recovery.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'main-server-recovery-')), root = join(directory, 'root'), state = join(directory, 'state'), systemdDir = join(directory, 'systemd')
  const transaction = '.server-install-original', pending = join(state, transaction)
  const b64 = (value: string) => Buffer.from(value).toString('base64')
  try {
    await mkdir(root); await mkdir(state); await mkdir(systemdDir)
    await mkdir(pending, { mode: 0o700 })
    const journal = await mainTaskJournal(pending)
    for (const role of ['control', 'business']) {
      await mkdir(join(state, role)); await writeFile(join(state, role, 'value'), 'partially switched')
      await mkdir(join(pending, `previous-${role}`)); await writeFile(join(pending, `previous-${role}`, 'value'), `original ${role}`)
      await mkdir(join(root, 'components', `${role}-host`), { recursive: true })
      await symlink('releases/new', join(root, 'components', `${role}-host`, 'current'))
      await writeFile(join(root, 'components', `${role}-host`, 'identity.env'), 'new identity')
    }
    const originalBusiness = join(pending, 'previous-business'), socket = join(originalBusiness, 'bus.sock')
    await staleSocket(directory, socket)
    await writeFile(join(originalBusiness, 'credentials.json'), 'original private credential', { mode: 0o600 })
    await writeFile(join(originalBusiness, 'ordinary.sock'), 'ordinary persistent file')
    await mkdir(join(root, 'deployments', 'old'), { recursive: true }); await mkdir(join(root, 'deployments', 'new'))
    await writeFile(join(root, 'deployments', 'old', 'compose.yaml'), 'old compose'); await writeFile(join(root, 'deployments', 'new', 'compose.yaml'), 'new compose')
    await symlink('deployments/new', join(root, 'current')); await writeFile(join(root, 'stack.env'), 'new config')
    await writeFile(join(systemdDir, 'icode-teams-updater@.service'), 'new unit')
    await journal.save('recovery', { schemaVersion: 2, root, state, systemdDir, environment: 'test', release: '2.0.0', candidateId: 'a'.repeat(64), previousCurrent: 'deployments/old', previousCompose: join(root, 'current', 'compose.yaml'), previousConfig: b64('ICODE_CONTROL_MEMORY_LIMIT=1g\n'), previousUnit: b64('old unit'),
      previousComponents: Object.fromEntries(['control', 'business'].map(role => [role, { current: 'releases/old', identity: b64(`old ${role}`) }])) })
    await journal.save('phase', { phase: 'switching' }); await journal.save('previous-services', { previousServices: ['control', 'business'], updaterWasActive: true })
    const input = { root, state, systemdDir, environment: 'test' as const, transaction }
    const status = await serverInstallStatus(root, state)
    checkpoint.equal(status.transactions[0]!.candidateId, 'a'.repeat(64)); checkpoint.equal(status.transactions[0]!.phase, 'switching')
    const unlock = await acquireFileLock(join(root, '.server-install.lock'))
    try { await checkpoint.rejects(recoverServerInstall(input, async () => { throw new Error('must not run while locked') }), /lock failed/) } finally { await unlock() }
    const original = await journal.read<Record<string, unknown>>('recovery')
    await journal.save('recovery', { ...original, previousUnit: 'corrupt/base64' })
    let mutations = 0
    await checkpoint.rejects(recoverServerInstall(input, async () => { mutations++ }), /invalid original recovery bytes/)
    checkpoint.equal(mutations, 0)
    await journal.save('recovery', original)
    await exec('mkfifo', [join(originalBusiness, 'unsupported-fifo')])
    await checkpoint.rejects(recoverServerInstall(input, async () => {}), { code: 'ERR_FS_CP_FIFO_PIPE' })
    checkpoint.equal((await lstat(socket)).isSocket(), true)
    checkpoint.equal(await readFile(join(originalBusiness, 'credentials.json'), 'utf8'), 'original private credential')
    checkpoint.equal(await readFile(join(state, 'business', 'value'), 'utf8'), 'partially switched')
    await rm(join(originalBusiness, 'unsupported-fifo'))
    await checkpoint.rejects(recoverServerInstall(input, async (program, args) => { if (program === 'systemctl' && args[0] === 'daemon-reload') throw new Error('second interruption') }), /second interruption/)
    for (const role of ['control', 'business']) checkpoint.equal(await readFile(join(pending, `previous-${role}`, 'value'), 'utf8'), `original ${role}`)
    checkpoint.equal((await serverInstallStatus(root, state)).transactions[0]!.phase, 'restoring')
    checkpoint.equal((await lstat(socket)).isSocket(), true, 'interrupted recovery retains the original socket-bearing snapshot')
    const calls: string[][] = [], environmentCalls: NodeJS.ProcessEnv[] = []
    const previousMemory = process.env.ICODE_CONTROL_MEMORY_LIMIT, previousInherited = process.env.ICODE_TEST_INHERITED
    process.env.ICODE_CONTROL_MEMORY_LIMIT = '512m'; process.env.ICODE_TEST_INHERITED = 'kept'
    try {
      checkpoint.equal((await recoverServerInstall(input, async (program, args, _cwd, childEnv) => {
        calls.push([program, ...args])
        if (program === 'docker' && args[0] === 'compose' && childEnv) environmentCalls.push(childEnv)
        if (program === 'chown' && process.getuid?.() === 0) await exec(program, args)
      })).status, 'restored')
    } finally {
      if (previousMemory === undefined) delete process.env.ICODE_CONTROL_MEMORY_LIMIT; else process.env.ICODE_CONTROL_MEMORY_LIMIT = previousMemory
      if (previousInherited === undefined) delete process.env.ICODE_TEST_INHERITED; else process.env.ICODE_TEST_INHERITED = previousInherited
    }
    checkpoint.equal(await readFile(join(root, 'stack.env'), 'utf8'), 'ICODE_CONTROL_MEMORY_LIMIT=1g\n')
    checkpoint.ok(environmentCalls.length > 0 && environmentCalls.every(env => env.ICODE_CONTROL_MEMORY_LIMIT === undefined && env.ICODE_TEST_INHERITED === 'kept'), 'recovery compose commands drop stack.env keys from the inherited environment')
    checkpoint.equal(await readlink(join(root, 'current')), 'deployments/old')
    for (const role of ['control', 'business']) checkpoint.equal(await readFile(join(state, role, 'value'), 'utf8'), `original ${role}`)
    checkpoint.equal(await readFile(join(state, 'business', 'credentials.json'), 'utf8'), 'original private credential')
    checkpoint.equal((await lstat(join(state, 'business', 'credentials.json'))).mode & 0o777, 0o600)
    checkpoint.equal(await readFile(join(state, 'business', 'ordinary.sock'), 'utf8'), 'ordinary persistent file')
    await checkpoint.rejects(lstat(join(state, 'business', 'bus.sock')), { code: 'ENOENT' })
    checkpoint.ok(calls.some(call => call.includes('--force-recreate')))
    checkpoint.ok(calls.some(call => call[0] === 'chown' && call.includes('1000:1000')))
    if (process.getuid?.() === 0) checkpoint.equal((await lstat(join(state, 'business', 'value'))).uid, 1000)
    checkpoint.deepEqual((await serverInstallStatus(root, state)).transactions, [])
    await mkdir(pending, { mode: 0o700 }); await writeFile(join(pending, 'recovery.json'), JSON.stringify({ root, state }))
    checkpoint.equal((await serverInstallStatus(root, state)).transactions[0]!.recoverySupported, false)
    await checkpoint.rejects(recoverServerInstall(input, async () => { throw new Error('legacy recovery must not mutate') }), /identity is incomplete/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('explicit installation cancellation binds the original hold, rejects active server work and survives interrupted recovery', { category: 'harness', reason: 'Exercises the real recovery and committed checkpoint decoder against private files, ownership failures, server/client work and kernel-lock retention; service commands are controlled.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'server-hold-recovery-')), root = join(directory, 'root'), state = join(directory, 'state'), systemdDir = join(directory, 'systemd')
  const transaction = '.server-install-original', pending = join(state, transaction), candidateId = 'a'.repeat(64)
  const hold = { candidateId, createdBy: 'original-owner', createdAt: '2026-10-25T15:29:27.558Z' }
  const input = { root, state, systemdDir, environment: 'test' as const, transaction, cancelHold: { candidateId, createdBy: hold.createdBy } }
  try {
    await mkdir(root); await mkdir(state); await mkdir(systemdDir); await mkdir(pending, { mode: 0o700 })
    await mkdir(join(root, 'deployments', 'old'), { recursive: true })
    await writeFile(join(root, 'deployments', 'old', 'compose.yaml'), 'original compose')
    await symlink('deployments/old', join(root, 'current')); await writeFile(join(root, 'stack.env'), 'original config')
    for (const role of ['control', 'business']) { await mkdir(join(state, role)); await mkdir(join(pending, `previous-${role}`)); await writeFile(join(pending, `previous-${role}`, 'value'), `original ${role}`) }
    const journal = await mainTaskJournal(pending)
    const record = { schemaVersion: 2, root, state, systemdDir, environment: 'test', release: '1.0.0', candidateId, previousCurrent: 'deployments/old', previousCompose: join(root, 'current', 'compose.yaml'), previousConfig: Buffer.from('original config').toString('base64'), previousComponents: { control: {}, business: {} } }
    await journal.save('recovery', record); await journal.save('phase', { phase: 'restoring' }); await journal.save('previous-services', { previousServices: ['control', 'business'], updaterWasActive: false })
    const snapshot = join(pending, 'previous-control', 'server.json'), live = join(state, 'control', 'server.json')
    const history = Object.fromEntries(deploymentFields.map(key => [key, []])) as Record<string, unknown[]>
    history.deployments = [{ plan: { hosts: [{ nodeId: 'old-client', role: 'client' }] }, hosts: [{ nodeId: 'old-client', phase: 'preparing' }] }]
    const saveState = async (value = hold) => {
      const bytes = JSON.stringify(history), reference = { slot: 0, sha256: createHash('sha256').update(bytes).digest('hex') }
      for (const file of [snapshot, live]) { await writeFile(file + '.deployments.0.json', bytes); await writeFile(file, JSON.stringify({ mainDeploymentHold: value, deploymentSnapshot: reference, retained: 'private state' })) }
    }
    await saveState()
    let commands = 0
    const forbidden = async () => { commands++; throw new Error('must reject before stopping writers') }
    await checkpoint.rejects(recoverServerInstall({ ...input, transaction: '.server-install-foreign' }, forbidden), { code: 'ENOENT' })
    await journal.save('recovery', { ...record, candidateId: undefined })
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /original recorded installation/)
    await journal.save('recovery', record)
    await checkpoint.rejects(recoverServerInstall({ ...input, cancelHold: { candidateId, createdBy: 'foreign-owner' } }, forbidden), /original recovery snapshot/)
    await writeFile(live, JSON.stringify({ retained: 'private state' }))
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /hold is missing/)
    await saveState({ ...hold, createdBy: 'foreign-owner' })
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /original recovery snapshot/)
    await saveState()
    await writeFile(live + '.deployments.0.json', '{}')
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /integrity check failed/)
    history.deployments!.push({ plan: { hosts: [{ nodeId: 'server', role: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'switching' }] })
    await saveState()
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /active or queued server/)
    history.deployments!.pop()
    history.deploymentPreviews = [{ authorizedAt: hold.createdAt, desiredTargets: [{ nodeId: 'server', targets: [{ componentId: 'business-host', version: '1.0.0' }] }] }]
    await saveState()
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /active or queued server/)
    checkpoint.equal(commands, 0)
    history.deploymentPreviews = []; await saveState()
    const original = await readFile(snapshot)
    const execute = async (program: string, args: string[]) => {
      if (program === 'docker' && args.includes('up')) {
        await checkpoint.rejects(acquireFileLock(join(root, '.server-install.lock')), /lock failed/)
        checkpoint.equal(JSON.parse(await readFile(live, 'utf8')).mainDeploymentHold, undefined)
        checkpoint.deepEqual(await readFile(snapshot), original, 'the original recovery snapshot is never altered')
      }
    }
    await checkpoint.rejects(recoverServerInstall(input, async (program, args) => { await execute(program, args); if (program === 'docker' && args.includes('up')) throw new Error('second recovery interrupted') }), /second recovery interrupted/)
    checkpoint.equal((await serverInstallStatus(root, state)).transactions[0]!.phase, 'restoring')
    checkpoint.equal(JSON.parse(await readFile(live, 'utf8')).mainDeploymentHold, undefined)
    const restored = JSON.parse(await readFile(live, 'utf8'))
    await writeFile(live, JSON.stringify({ ...restored, mainDeploymentHold: { ...hold, createdBy: 'foreign-owner' } }))
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /owned by another task/)
    await writeFile(live, JSON.stringify(restored))
    checkpoint.equal((await recoverServerInstall(input, execute)).status, 'restored')
    checkpoint.equal(JSON.parse(await readFile(live, 'utf8')).retained, 'private state')
    checkpoint.equal(await readFile(join(state, 'business', 'value'), 'utf8'), 'original business')
    checkpoint.deepEqual((await serverInstallStatus(root, state)).transactions, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('schema3 Control-only installation recovery rejects mismatched snapshots before stopping and resumes its original snapshot after a second interruption', { category: 'harness', reason: 'Runs the production recovery entry against real private journals, frozen Control checkpoints and actual files; a controlled service-command failure interrupts restoration without touching the unselected Business tree or caches.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scoped-server-install-recovery-')), root = join(directory, 'root'), state = join(directory, 'state'), systemdDir = join(directory, 'systemd')
  const transaction = '.server-install-original', pending = join(state, transaction), source = join(state, 'control'), backup = join(pending, 'previous-control')
  const b64 = (value: string) => Buffer.from(value).toString('base64')
  try {
    await mkdir(root); await mkdir(state); await mkdir(systemdDir); await mkdir(pending, { mode: 0o700 })
    await persistedControl(source)
    const original = await treeFiles(source), controlInode = (await lstat(source)).ino
    await mkdir(join(source, 'npm-cache')); await writeFile(join(source, 'npm-cache', 'current'), 'unselected rebuildable cache')
    for (const name of ['plugins/account/data', 'objects', 'server-components/operations', 'npm-cache']) await mkdir(join(state, 'business', name), { recursive: true })
    const businessNames = ['plugins/account/data/login.json', 'objects/object.bin', 'server-components/active.json', 'server-components/operations/original.json', 'npm-cache/current']
    for (const name of businessNames) await writeFile(join(state, 'business', name), `unselected original ${name}`)
    const retained = await Promise.all([join(state, 'business'), ...businessNames.map(name => join(state, 'business', name)), join(source, 'npm-cache', 'current')].map(async path => {
      const info = await lstat(path)
      return { path, ino: info.ino, bytes: info.isFile() ? await readFile(path) : undefined, mode: info.mode & 0o777 }
    }))
    const previousComponents: Record<string, { current: string; identity: string }> = {}
    for (const role of ['control', 'business'] as const) {
      const old = await hostProgram(root, `${role}-host`, '1.0.0'), selected = await hostProgram(root, `${role}-host`, '1.0.1')
      await symlink(`releases/${selected.identity.sha256}`, join(root, 'components', `${role}-host`, 'current'))
      await writeFile(join(root, 'components', `${role}-host`, 'identity.env'), selected.environment)
      previousComponents[role] = { current: `releases/${old.identity.sha256}`, identity: b64(old.environment) }
    }
    const businessLink = join(root, 'components', 'business-host', 'current'), businessLinkTarget = await readlink(businessLink), businessLinkInode = (await lstat(businessLink)).ino
    for (const name of ['old', 'new']) { await mkdir(join(root, 'deployments', name), { recursive: true }); await writeFile(join(root, 'deployments', name, 'compose.yaml'), `${name} Compose`) }
    await symlink('deployments/new', join(root, 'current')); await writeFile(join(root, 'stack.env'), 'new config')
    await writeFile(join(systemdDir, 'icode-teams-updater@.service'), 'new updater unit')
    const scope = serverStateScope('control'), snapshot = await captureServerState(source, backup, scope), originalBackup = await treeFiles(backup)
    const journal = await mainTaskJournal(pending)
    await journal.save('recovery', { schemaVersion: 3, root, state, systemdDir, environment: 'test', release: '2.0.0', candidateId: 'a'.repeat(64),
      affectedRoles: ['control'], stateScopes: [scope], previousComponents, previousCurrent: 'deployments/old', previousCompose: join(root, 'current', 'compose.yaml'), previousConfig: b64('old config'), previousUnit: b64('old updater unit') })
    await journal.save('state-snapshot-control', snapshot); await journal.save('snapshot-set', { roles: ['control'] })
    await journal.save('previous-services', { previousServices: ['control'], updaterWasActive: true }); await journal.save('phase', { phase: 'switching' })
    const input = { root, state, systemdDir, environment: 'test' as const, transaction }
    await writeFile(join(source, 'server.json'), '{"candidate":"uncommitted Control state"}')
    const candidateRoot = await readFile(join(source, 'server.json')), savedRoot = await readFile(join(backup, 'server.json'))
    let commands = 0
    const forbidden = async () => { commands++; throw new Error('invalid snapshot must reject before stopping a writer') }
    await writeFile(join(backup, 'server.json'), 'damaged original snapshot')
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /snapshot integrity mismatch/)
    checkpoint.equal(commands, 0); checkpoint.deepEqual(await readFile(join(source, 'server.json')), candidateRoot)
    await writeFile(join(backup, 'server.json'), savedRoot)
    await journal.save('state-snapshot-control', { ...snapshot, scope: serverStateScope('business') })
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /snapshot scope differs/)
    checkpoint.equal(commands, 0); checkpoint.deepEqual(await readFile(join(source, 'server.json')), candidateRoot)
    await journal.save('state-snapshot-control', { ...snapshot, source: join(directory, 'unrelated-control') })
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /snapshot scope differs/)
    checkpoint.equal(commands, 0); checkpoint.deepEqual(await readFile(join(source, 'server.json')), candidateRoot)
    await journal.save('state-snapshot-control', snapshot)
    const calls: string[][] = []
    let interrupted = false
    await checkpoint.rejects(recoverServerInstall(input, async (program, args) => {
      calls.push([program, ...args])
      if (!interrupted && program === 'systemctl' && args[0] === 'daemon-reload') { interrupted = true; throw new Error('second Control-only recovery interruption') }
    }), /second Control-only recovery interruption/)
    checkpoint.equal(interrupted, true)
    await verifyServerStateSnapshot(backup, snapshot)
    checkpoint.deepEqual(await treeFiles(backup), originalBackup, 'the first interrupted recovery keeps the original immutable snapshot')
    checkpoint.equal((await serverInstallStatus(root, state)).transactions[0]!.phase, 'restoring')
    checkpoint.equal((await recoverServerInstall(input, async (program, args) => { calls.push([program, ...args]) })).status, 'restored')
    for (const item of original) { checkpoint.deepEqual(await readFile(join(source, item.path)), item.bytes); checkpoint.equal((await lstat(join(source, item.path))).mode & 0o777, item.mode) }
    checkpoint.equal((await lstat(source)).ino, controlInode)
    for (const item of retained) { checkpoint.equal((await lstat(item.path)).ino, item.ino); checkpoint.equal((await lstat(item.path)).mode & 0o777, item.mode); if (item.bytes) checkpoint.deepEqual(await readFile(item.path), item.bytes) }
    checkpoint.equal(await readlink(businessLink), businessLinkTarget); checkpoint.equal((await lstat(businessLink)).ino, businessLinkInode)
    checkpoint.equal(await readFile(join(root, 'stack.env'), 'utf8'), 'old config'); checkpoint.equal(await readlink(join(root, 'current')), 'deployments/old')
    const hostCalls = calls.filter(call => call[0] === 'docker' && (call.includes('stop') || call.includes('up')))
    checkpoint.ok(hostCalls.some(call => call.includes('up') && call.includes('control') && call.includes('--no-deps')))
    checkpoint.ok(hostCalls.every(call => !call.includes('business')), 'an unselected Business service is never stopped or recreated')
    checkpoint.deepEqual((await serverInstallStatus(root, state)).transactions, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('schema3 explicit hold cancellation resumes only its recorded original and pre-restore checkpoint bytes after a partial restore', { category: 'harness', reason: 'Interrupts a real checkpoint-file rename after server.json has been restored, proves the live checkpoint is temporarily inconsistent, rejects unknown bytes and a foreign hold before stopping, then completes the same production recovery without touching Business data.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'scoped-hold-checkpoint-recovery-')), root = join(directory, 'root'), state = join(directory, 'state'), systemdDir = join(directory, 'systemd')
  const transaction = '.server-install-original', pending = join(state, transaction), source = join(state, 'control'), backup = join(pending, 'previous-control'), file = join(source, 'server.json')
  const candidateId = 'a'.repeat(64), hold = { candidateId, createdBy: 'original-owner', createdAt: '2026-11-10T00:00:00Z' }
  const b64 = (value: string) => Buffer.from(value).toString('base64')
  try {
    await mkdir(root); await mkdir(state); await mkdir(systemdDir); await mkdir(pending, { mode: 0o700 })
    await persistedControl(source)
    const originalRoot = { ...JSON.parse(await readFile(file, 'utf8')), mainDeploymentHold: hold }
    await writeFile(file, JSON.stringify(originalRoot), { mode: 0o600 })
    await mkdir(join(state, 'business')); const business = join(state, 'business', 'data'); await writeFile(business, 'unselected Business data')
    const businessInode = (await lstat(business)).ino, controlInode = (await lstat(source)).ino
    for (const version of ['old', 'new']) { await mkdir(join(root, 'deployments', version), { recursive: true }); await writeFile(join(root, 'deployments', version, 'compose.yaml'), `${version} Compose`) }
    await symlink('deployments/new', join(root, 'current')); await writeFile(join(root, 'stack.env'), 'new config')
    const old = await hostProgram(root, 'control-host', '1.0.0'), selected = await hostProgram(root, 'control-host', '1.0.1')
    await symlink(`releases/${selected.identity.sha256}`, join(root, 'components', 'control-host', 'current'))
    await writeFile(join(root, 'components', 'control-host', 'identity.env'), selected.environment)
    const selectionFile = join(root, 'components', 'control-host', 'program-selection.json')
    const oldSelection = JSON.stringify({ schemaVersion: 1, componentId: 'control-host', current: old.identity, previous: null }, null, 2) + '\n'
    await writeFile(selectionFile, JSON.stringify({ schemaVersion: 1, componentId: 'control-host', current: selected.identity, previous: old.identity }))
    const scope = serverStateScope('control'), snapshot = await captureServerState(source, backup, scope), originalBackup = await treeFiles(backup)
    const slotName = `server.json.deployments.${originalRoot.deploymentSnapshot.slot}.json`, slot = join(source, slotName)
    const candidateHistory = JSON.parse(await readFile(slot, 'utf8'))
    candidateHistory.clientUpdates = []; candidateHistory.deploymentAuditRecords = [{ id: 'candidate-idle-audit' }]
    const candidateBytes = Buffer.from(JSON.stringify(candidateHistory))
    await writeFile(slot, candidateBytes)
    await writeFile(file, JSON.stringify({ ...originalRoot, deploymentSnapshot: { ...originalRoot.deploymentSnapshot, sha256: createHash('sha256').update(candidateBytes).digest('hex') } }))
    await loadDeploymentState(file, JSON.parse(await readFile(file, 'utf8')))
    const journal = await mainTaskJournal(pending)
    await journal.save('recovery', { schemaVersion: 3, root, state, systemdDir, environment: 'test', release: '2.0.0', candidateId,
      affectedRoles: ['control'], stateScopes: [scope], previousComponents: { control: { current: `releases/${old.identity.sha256}`, identity: b64(old.environment), selection: b64(oldSelection) }, business: {} },
      previousCurrent: 'deployments/old', previousCompose: join(root, 'current', 'compose.yaml'), previousConfig: b64('old config') })
    await journal.save('state-snapshot-control', snapshot); await journal.save('snapshot-set', { roles: ['control'] })
    await journal.save('previous-services', { previousServices: ['control'], updaterWasActive: false }); await journal.save('phase', { phase: 'switching' })
    const input = { root, state, systemdDir, environment: 'test' as const, transaction, cancelHold: { candidateId, createdBy: hold.createdBy } }
    const originalRename = fs.rename
    let interrupted = false
    const fault = t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      if (!interrupted && String(from) === join(pending, 'restored-control', slotName)) { interrupted = true; throw new Error('partial checkpoint restore interrupted') }
      return originalRename(from, to)
    })
    try { await checkpoint.rejects(recoverServerInstall(input, async () => {}), /partial checkpoint restore interrupted/) }
    finally { fault.mock.restore() }
    checkpoint.equal(interrupted, true)
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), originalRoot)
    await checkpoint.rejects(loadDeploymentState(file, JSON.parse(await readFile(file, 'utf8'))), /integrity check failed/)
    checkpoint.equal((await journal.read<{ status: string }>('hold-cancellation-checkpoints'))!.status, 'restoring')
    await verifyServerStateSnapshot(backup, snapshot); checkpoint.deepEqual(await treeFiles(backup), originalBackup)
    let commands = 0
    const forbidden = async () => { commands++; throw new Error('unknown recovery state must reject before stopping') }
    await writeFile(slot, 'unknown corrupt checkpoint bytes')
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /checkpoint contains unknown bytes/)
    checkpoint.equal(commands, 0)
    await writeFile(slot, candidateBytes)
    await writeFile(file, JSON.stringify({ ...originalRoot, mainDeploymentHold: { ...hold, createdBy: 'foreign-owner' } }))
    await checkpoint.rejects(recoverServerInstall(input, forbidden), /owned by another task/)
    checkpoint.equal(commands, 0)
    await writeFile(file, JSON.stringify(originalRoot))
    const calls: string[][] = []
    const result = await recoverServerInstall(input, async (program, args) => {
      calls.push([program, ...args])
      if (program === 'docker' && args.includes('up')) {
        checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).mainDeploymentHold, undefined)
        await loadDeploymentState(file, JSON.parse(await readFile(file, 'utf8')))
        checkpoint.equal((await journal.read<{ status: string }>('hold-cancellation-checkpoints'))!.status, 'restored')
        checkpoint.equal((await journal.read<{ phase: string }>('phase'))!.phase, 'restoring', 'the restore subjournal never skips original Host restart and health checks')
      }
    })
    checkpoint.equal(result.status, 'restored')
    checkpoint.equal(await readFile(selectionFile, 'utf8'), oldSelection, 'explicit recovery restores the original durable selector bytes')
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), Object.fromEntries(Object.entries(originalRoot).filter(([key]) => key !== 'mainDeploymentHold')))
    checkpoint.equal((await lstat(source)).ino, controlInode); checkpoint.equal((await lstat(business)).ino, businessInode)
    checkpoint.equal(await readFile(business, 'utf8'), 'unselected Business data')
    checkpoint.ok(calls.some(call => call[0] === 'docker' && call.includes('up') && call.includes('control') && call.includes('--no-deps')))
    checkpoint.ok(calls.filter(call => call[0] === 'docker').every(call => !call.includes('business')))
    checkpoint.deepEqual((await serverInstallStatus(root, state)).transactions, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
