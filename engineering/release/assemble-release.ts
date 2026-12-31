// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deliveryPolicy } from '../security/delivery-dependencies.js'
import { builtArtifactSources } from './build/artifact-sources.js'
import { checkedBuiltinSkill } from '../../framework/shared/plugin-validation/builtin-skills.js'
import { assembleServerDeploymentArchive } from './src/server-deployment.js'
import { assembleServerRuntimeArchive, unpackServerRuntime, readServerRuntime } from './src/server-runtime.js'
import { releaseHost } from './contracts/release-dependencies.js'
import { describePlugin } from './plugin-release.js'
import { checkReleaseUiMetadata } from './contracts/ui-api.js'
import { checkReleaseClientHostContracts } from './contracts/client-host-contracts.js'
import { checkedDependencyDeclarations } from '../../framework/shared/plugin-validation/declarations.js'
import { checkedClientPlatformBom, clientPlatformIds, isClientPlatformId } from './contracts/client-platform.js'
import { archiveClientArtifact } from './archive-client-artifact.js'
import { checkedClientBootstrapContract, checkedClientInstallPolicy, clientInstallPlatforms } from './contracts/client-install.js'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { copyFile, cp, link, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { sha256 } from './src/releases.js'
import type { ReleaseManifest } from './contracts/releases.js'
import { checkReleaseClientUpdateProtocol } from './contracts/releases.js'
import { checkPluginReleaseMetadata } from './contracts/plugin-release-validation.js'
import { observeLocal } from '../../observability/telemetry/src/observe-local.js'
import type { IncrementalPlan } from './incremental-plan.js'
import { releaseSource } from './release-source.js'
import { checkedDockerImageArchivePlatform } from './src/docker-image-archive.js'

if (process.env.ICODE_RELEASE_ASSEMBLY_ONLY !== '1') throw new Error('local assembler requires the explicit --assemble-only entry point')

async function publishRelease(requested = process.argv.slice(2), environment: NodeJS.ProcessEnv = process.env) {
if (environment.ICODE_RELEASE_BUSINESS_SCOPE !== undefined) throw new Error('ICODE_RELEASE_BUSINESS_SCOPE is no longer supported; publish by component identity')
if (requested[0] === '--plan') {
  if (requested.length !== 2) throw new Error('usage: publish:release -- --plan PLAN_FILE')
  const plan = JSON.parse(await readFile(requested[1], 'utf8')) as IncrementalPlan
  if (plan.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(plan.sourceCommit) || plan.existingCombinationId) throw new Error('invalid incremental publication plan')
  const releaseRoot = resolve(environment.ICODE_RELEASE_DIR ?? '.demo-data/releases')
  const artifactRoot = resolve(environment.ICODE_ARTIFACT_ARCHIVE_DIR ?? resolve(releaseRoot, '..', 'sha256'))
  const installerRoot = resolve(dirname(artifactRoot), 'install')
  if (['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope)) {
    await mkdir(installerRoot, { recursive: true })
    await Promise.all([
      copyFile('dist/archive/chrys-archive-worker.js', `${installerRoot}/chrys-archive-worker.js`),
      copyFile('engineering/release/archive/icode-chrys-archive-worker.service', `${installerRoot}/icode-chrys-archive-worker.service`),
    ])
  }
  const sources = await builtArtifactSources()
  const reused = new Map(plan.reuse.map(item => [item.componentId, item.reuse]))
  const copyReused = async (id: string, target: string) => {
    const member = reused.get(id)
    if (!member) throw new Error(`full package has no fixed release: ${id}`)
    const metadata = JSON.parse(await readFile(`${releaseRoot}/${id}/${member.version}/manifest.json`, 'utf8'))
    if (metadata.componentId !== id || metadata.version !== member.version || metadata.sha256 !== member.sha256 || metadata.source?.commit !== member.source.commit) throw new Error(`reused release metadata mismatch: ${id}`)
    const bytes = await readFile(`${releaseRoot}/${id}/${member.version}/${metadata.artifact}`)
    if (sha256(bytes) !== member.sha256) throw new Error(`reused release artifact checksum mismatch: ${id}`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  for (const item of plan.new.filter(item => !['platform', 'bootstrap', 'server-install', 'server-runtime', 'server-deployment'].includes(item.componentId))) {
    const source = sources[item.componentId]
    if (!source) throw new Error(`unknown planned release component: ${item.componentId}`)
    if (item.componentId === 'control-cli') {
      if (!(await readFile(source, 'utf8')).startsWith('#!/usr/bin/env node\n')) throw new Error('built Control CLI is not executable')
    } else {
      const raw = JSON.parse(await readFile(source, 'utf8'))
      const metadata = raw.manifest ?? raw
      if ((raw.manifest ? metadata.id : metadata.componentId) !== item.componentId || metadata.version !== item.version) throw new Error(`built artifact does not match plan: ${item.componentId}`)
    }
    await publishRelease([item.version, source, item.componentId], {
      ...environment, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit,
      ICODE_RELEASE_STRICT_IDENTITY: '1',
      ...(['control-host', 'business-host'].includes(item.componentId) ? { ICODE_RELEASE_HOST_API: 'server-host-v1', ICODE_RELEASE_TYPE: 'platform' } : {}),
      ...(item.componentId === 'control-cli' ? { ICODE_RELEASE_HOST_API: 'operator-cli-v1', ICODE_RELEASE_TYPE: 'platform', ICODE_RELEASE_ARTIFACT_NAME: 'icode-teams-control.js' } : {}),
    })
  }
  if (plan.new.some(item => item.componentId === 'platform')) {
    for (const id of clientPlatformIds) if (reused.has(id)) await copyReused(id, `dist/components/${id}/artifact.json`)
    await publishRelease([plan.deliveryVersion, 'dist/platform/bom.json', 'platform-bom'], {
      ...environment, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit,
    })
    await mkdir(installerRoot, { recursive: true })
    await Promise.all(['install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1'].map(name => copyFile(`framework/client/installation/src/${name}`, `${installerRoot}/${name}`)))
  }
  if (plan.new.some(item => item.componentId === 'bootstrap')) {
    execFileSync('sh', ['engineering/release/publish-bootstrap.sh', plan.deliveryVersion], {
      stdio: 'inherit', env: { ...environment, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit },
    })
  }
  const deploymentPlan = plan.new.find(item => item.componentId === 'server-deployment')
  if (deploymentPlan) {
    const work = await mkdtemp(join(tmpdir(), 'server-deployment-'))
    try {
      const archive = join(work, 'server-deployment.zip')
      await assembleServerDeploymentArchive(join(work, 'payload'), archive, deploymentPlan.version, {
        'compose.yaml': 'operations/applications/deployment/install/server/compose.yaml',
        'icode-teams-updater@.service': 'operations/applications/deployment/install/server/icode-teams-updater@.service',
        'server-updater.js': 'dist/server-deployment/server-updater.js',
        'install-server.js': 'dist/server-deployment/install-server.js',
        'install-updater.js': 'dist/server-deployment/install-updater.js',
      })
      await publishRelease([deploymentPlan.version, archive, 'server-deployment'], { ...environment,
        ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit,
        ICODE_RELEASE_HOST_API: 'server-deployment-v1', ICODE_RELEASE_TYPE: 'infrastructure',
        ICODE_RELEASE_SERVER_RUNTIME: 'server-runtime-v1', ICODE_RELEASE_ARTIFACT_NAME: 'server-deployment.zip' })
    } finally { await rm(work, { recursive: true, force: true }) }
  }
  const runtimePlan = [...plan.new, ...plan.reuse].find(item => item.componentId === 'server-runtime')
  const installPlan = plan.new.find(item => item.componentId === 'server-install')
  if (plan.new.some(item => item.componentId === 'server-runtime') || installPlan) {
    if (!runtimePlan) throw new Error('server installation requires a planned infrastructure runtime')
    const work = await mkdtemp(join(tmpdir(), 'icode-runtime-'))
    try {
      if (runtimePlan.reuse) {
        await copyReused('server-runtime', join(work, 'runtime.zip'))
        unpackServerRuntime(join(work, 'runtime.zip'), join(work, 'runtime'))
      } else {
        await assembleServerRuntimeArchive(join(work, 'runtime'), join(work, 'runtime.zip'), runtimePlan.version, {
          x64: { image: environment.ICODE_SERVER_IMAGE!, archive: environment.ICODE_SERVER_IMAGE_ARCHIVE! },
          arm64: { image: environment.ICODE_SERVER_ARM64_IMAGE!, archive: environment.ICODE_SERVER_ARM64_IMAGE_ARCHIVE! },
        })
        execFileSync(process.execPath, ['--import', 'tsx', process.argv[1], runtimePlan.version, join(work, 'runtime.zip'), 'server-runtime'], {
          stdio: 'inherit', env: { ...environment, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit,
            ICODE_RELEASE_HOST_API: 'server-runtime-v1', ICODE_RELEASE_TYPE: 'infrastructure', ICODE_RELEASE_ARTIFACT_NAME: 'server-runtime.zip' },
        })
      }
      const runtime = await readServerRuntime(join(work, 'runtime'), runtimePlan.version)
      if (installPlan) {
        const serverIds = [...plan.new, ...plan.reuse].filter(item => !['platform', 'bootstrap', 'server-install', 'server-runtime', 'server-deployment'].includes(item.componentId)).filter(item => ['control-host', 'business-host'].includes(item.componentId)
          || releaseHost(JSON.parse(requireSourceMetadata(item.componentId)).hostApi) === 'service').map(item => item.componentId)
        function requireSourceMetadata(id: string): string {
          const item = [...plan.new, ...plan.reuse].find(item => item.componentId === id)!
          return readFileSync(`${releaseRoot}/${id}/${item.version}/manifest.json`, 'utf8')
        }
        const initialization = join(work, 'initialization')
        await mkdir(initialization)
        for (const id of serverIds) {
          const item = [...plan.new, ...plan.reuse].find(item => item.componentId === id)!
          const metadata = JSON.parse(requireSourceMetadata(id)) as ReleaseManifest
          const directory = `${releaseRoot}/${id}/${item.version}`
          const bytes = await readFile(`${directory}/${metadata.artifact}`)
          if (sha256(bytes) !== metadata.sha256) throw new Error(`initialization checksum mismatch: ${id}`)
          await writeFile(join(initialization, `${id}.json`), bytes)
          await writeFile(join(initialization, `${id}.release.json`), JSON.stringify(metadata))
          for (const tool of metadata.tools ?? []) for (const entry of Object.values(tool.platforms)) {
            await mkdir(join(initialization, 'tools', id), { recursive: true })
            await copyFile(join(directory, 'tools', entry.tarball), join(initialization, 'tools', id, entry.tarball))
          }
        }
        const runtimeMetadata = JSON.parse(await readFile(`${releaseRoot}/server-runtime/${runtimePlan.version}/manifest.json`, 'utf8'))
        execFileSync(process.execPath, ['--import', 'tsx', process.argv[1], '--server-full', installPlan.version, runtime.images.x64.image,
          '--image-archive', join(work, 'runtime/image.tar'), '--arm64-image', runtime.images.arm64.image,
          '--arm64-image-archive', join(work, 'runtime/image-arm64.tar'), '--skip-build'], {
          stdio: 'inherit', env: { ...environment, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit,
            ICODE_SERVER_INITIALIZATION: initialization, ICODE_SERVER_INITIALIZATION_IDS: JSON.stringify(serverIds),
            ICODE_SERVER_RUNTIME_ARCHIVE: join(work, 'runtime.zip'), ICODE_SERVER_INSTALL_MATERIALS: installPlan.materialsSha256!,
            ICODE_SERVER_RUNTIME_RELEASE: JSON.stringify(runtimeMetadata), ICODE_SERVER_RUNTIME_METADATA: JSON.stringify(runtime) },
        })
      }
    } finally { await rm(work, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify({ ok: true, new: plan.new.length, reused: plan.reuse.length, releaseRoot, artifactRoot }))
  return
}
if (requested[0] === '--client-full' || requested[0] === '--components' || requested[0] === '--server-full') {
  const scope = requested[0].slice(2)
  const version = requested[1]
  const image = scope === 'server-full' ? requested[2] : undefined
  const skipBuild = requested.includes('--skip-build')
  const imageArchiveIndex = requested.indexOf('--image-archive')
  const imageArchive = imageArchiveIndex >= 0 ? requested[imageArchiveIndex + 1] : undefined
  const arm64ImageIndex = requested.indexOf('--arm64-image')
  const arm64ImageArchiveIndex = requested.indexOf('--arm64-image-archive')
  const arm64Image = arm64ImageIndex >= 0 ? requested[arm64ImageIndex + 1] : undefined
  const arm64ImageArchive = arm64ImageArchiveIndex >= 0 ? requested[arm64ImageArchiveIndex + 1] : undefined
  if (Boolean(arm64Image) !== Boolean(arm64ImageArchive)) throw new Error('ARM64 image and archive must be supplied together')
  const expectedLength = scope === 'server-full' ? 3 + (skipBuild ? 1 : 0) + (imageArchive ? 2 : 0) + (arm64Image ? 4 : 0) : 2 + (skipBuild ? 1 : 0)
  if (!version || requested.length !== expectedLength || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)
    || arm64Image !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(arm64Image)
    || scope === 'server-full' && !/^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(image!)) {
    throw new Error('usage: npm run publish:release -- --client-full|--components VERSION [--skip-build] | --server-full VERSION IMAGE@sha256:DIGEST [--image-archive FILE] [--arm64-image IMAGE@sha256:DIGEST --arm64-image-archive FILE] [--skip-build]')
  }
  if (scope === 'server-full' && environment.ICODE_RELEASE_PUBLISH === '1' && !imageArchive) throw new Error('published server-full releases require --image-archive')
  if (scope === 'server-full' && environment.ICODE_RELEASE_PUBLISH === '1' && !arm64Image) throw new Error('published server-full releases require an ARM64 image and archive')
  const releaseRoot = resolve(environment.ICODE_RELEASE_DIR ?? '.demo-data/releases')
  const artifactRoot = resolve(environment.ICODE_ARTIFACT_ARCHIVE_DIR ?? resolve(releaseRoot, '..', 'sha256'))
  const buildEnv = { ...environment, ICODE_PLATFORM_VERSION: version, ICODE_SAMPLE_VERSION: version, ICODE_AGENT_MANAGEMENT_VERSION: version, ICODE_SCHEDULED_TASKS_VERSION: version, ICODE_TEAM_COLLABORATION_VERSION: version, ICODE_ACCOUNT_VERSION: version, ICODE_TEAM_GROUPS_VERSION: version, ICODE_AUTH_VERSION: version, ICODE_DATA_ACCESS_VERSION: version, ICODE_REQUIREMENT_INTAKE_VERSION: version, ICODE_ENVIRONMENT_MANAGEMENT_VERSION: version, ICODE_CLIENT_CONFIGURATION_VERSION: version }
  if (!skipBuild) execFileSync('npm', ['run', 'package', '--', '--quiet'], { stdio: 'inherit', env: buildEnv })
  const invoke = (source: string, componentId: string, extraEnv: NodeJS.ProcessEnv = {}, componentVersion = version) => execFileSync(process.execPath, ['--import', 'tsx', process.argv[1], componentVersion, source, componentId], {
    stdio: 'inherit', env: { ...buildEnv, ...extraEnv },
  })
  const installerRoot = resolve(dirname(artifactRoot), 'install')
  await mkdir(installerRoot, { recursive: true })
  await Promise.all([
    copyFile('dist/archive/chrys-archive-worker.js', `${installerRoot}/chrys-archive-worker.js`),
    copyFile('engineering/release/archive/icode-chrys-archive-worker.service', `${installerRoot}/icode-chrys-archive-worker.service`),
  ])
  if (scope === 'client-full') {
    const bom = checkedClientPlatformBom(JSON.parse(await readFile('dist/platform/bom.json', 'utf8')))
    if (bom.version !== version) throw new Error('product version does not match the built client BOM')
    for (const component of bom.components) {
      const artifact = JSON.parse(await readFile(`dist/components/${component.componentId}/artifact.json`, 'utf8'))
      if (artifact.componentId !== component.componentId || artifact.version !== component.version) throw new Error('built client artifact does not match BOM')
    }
    for (const component of bom.components) invoke(`dist/components/${component.componentId}/artifact.json`, component.componentId, {}, component.version)
    invoke('dist/platform/bom.json', 'platform-bom')
    execFileSync('sh', ['engineering/release/publish-bootstrap.sh', version], { stdio: 'inherit', env: buildEnv })
    await Promise.all(['install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1'].map(name => copyFile(`framework/client/installation/src/${name}`, `${installerRoot}/${name}`)))
    console.log(JSON.stringify({ ok: true, scope, version, releaseRoot, artifactRoot, installerRoot }))
  } else if (scope === 'components') {
    const invoke = async (source: string, componentId: string, extraEnv: NodeJS.ProcessEnv = {}, componentVersion = version) => {
      const componentEnvironment: NodeJS.ProcessEnv = { ...buildEnv, ...extraEnv }
      const publicationRoot = resolve(componentEnvironment.ICODE_RELEASE_DIR ?? '.demo-data/releases', '..')
      await observeLocal(publicationRoot, 'release.publish.component', {}, async operation => {
        await publishRelease([componentVersion, source, componentId], componentEnvironment)
        operation.event('release.publish.completed', { mode: 'component' })
      })
    }
    for (const [componentId, source] of Object.entries(await builtArtifactSources())) {
      if (componentId === 'control-cli') {
        await invoke(source, componentId, { ICODE_RELEASE_HOST_API: 'operator-cli-v1', ICODE_RELEASE_TYPE: 'platform', ICODE_RELEASE_ARTIFACT_NAME: 'icode-teams-control.js' })
        continue
      }
      const artifact = JSON.parse(await readFile(source, 'utf8'))
      const metadata = artifact.manifest ?? artifact
      if (typeof metadata.version !== 'string') throw new Error(`built component version is missing: ${componentId}`)
      await invoke(source, componentId, ['control-host', 'business-host'].includes(componentId)
        ? { ICODE_RELEASE_HOST_API: 'server-host-v1', ICODE_RELEASE_TYPE: 'platform' } : {}, metadata.version)
    }
    console.log(JSON.stringify({ ok: true, scope, version, releaseRoot, artifactRoot }))
  } else {
    const work = await mkdtemp(resolve(tmpdir(), 'icode-server-release-'))
    const bundle = `${work}/server-install-${version}.zip`
    try {
      await mkdir(`${work}/payload/bootstrap`, { recursive: true })
      const initialization = environment.ICODE_SERVER_INITIALIZATION
      const runtimeRelease = JSON.parse(environment.ICODE_SERVER_RUNTIME_RELEASE ?? 'null') as ReleaseManifest | null
      const runtime = JSON.parse(environment.ICODE_SERVER_RUNTIME_METADATA ?? 'null')
      if (!initialization || !runtimeRelease || !runtime) throw new Error('server-full requires a frozen runtime and explicit initialization plan; use --plan')
      const initializationIds = JSON.parse(environment.ICODE_SERVER_INITIALIZATION_IDS!) as string[]
      await cp(initialization, `${work}/payload/bootstrap`, { recursive: true })
      await Promise.all([
        ...['compose.yaml', 'icode-teams-updater@.service'].map(name => copyFile(`operations/applications/deployment/install/server/${name}`, `${work}/payload/${name}`)),
        ...['server-updater.js', 'install-server.js', 'install-updater.js', 'bootstrap-business-plugins.js'].map(name => copyFile(`dist/deploy/${name}`, `${work}/payload/${name}`)),
      ])
      await writeFile(`${work}/payload/runtime.release.json`, JSON.stringify(runtimeRelease))
      await writeFile(`${work}/payload/runtime.json`, JSON.stringify(runtime))
      const hosts = Object.fromEntries(await Promise.all(['control', 'business'].map(async role => {
        const bytes = await readFile(`${work}/payload/bootstrap/${role}-host.json`)
        const artifact = JSON.parse(bytes.toString('utf8')) as { componentId: string; version: string }
        if (artifact.componentId !== `${role}-host` || typeof artifact.version !== 'string') throw new Error(`invalid ${role} Host bootstrap artifact`)
        return [role, { version: artifact.version, sha256: sha256(bytes) }]
      })))
      const imagePlatform = imageArchive ? await checkedDockerImageArchivePlatform(resolve(imageArchive), 'linux-x64') : undefined
      if (arm64ImageArchive) await checkedDockerImageArchivePlatform(resolve(arm64ImageArchive), 'linux-arm64')
      const materialsSha256 = environment.ICODE_SERVER_INSTALL_MATERIALS
      if (!/^[a-f0-9]{64}$/.test(materialsSha256 ?? '')) throw new Error('installation materials input identity is missing')
      const install = { schemaVersion: 2, version, materialsSha256, runtime: { version: runtimeRelease.version, sha256: runtimeRelease.sha256 }, initialization: initializationIds, image, hosts, updaterSha256: sha256(await readFile(`${work}/payload/server-updater.js`)), ...(imageArchive ? { imageArchive: 'image.tar', imagePlatform } : {}),
        ...(arm64Image ? { arm64Image: { image: arm64Image, imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' } } : {}) }
      await writeFile(`${work}/payload/server-install.json`, JSON.stringify(install))
      await copyFile(environment.ICODE_SERVER_RUNTIME_ARCHIVE!, `${work}/payload/server-runtime.zip`)
      const epoch = new Date(0)
      for (const entry of await readdir(`${work}/payload`, { recursive: true })) await utimes(`${work}/payload/${entry}`, epoch, epoch)
      execFileSync('zip', ['-X', '-q', '-r', bundle, '.'], { cwd: `${work}/payload` })
      invoke(bundle, 'server-install', { ICODE_RELEASE_HOST_API: 'server-install-v1', ICODE_RELEASE_TYPE: 'infrastructure', ICODE_RELEASE_ARTIFACT_NAME: 'server-install.zip',
        ICODE_RELEASE_SERVER_INSTALLATION: JSON.stringify({ runtime: install.runtime, materialsSha256, components: Object.fromEntries(await Promise.all(initializationIds.map(async id => [id, JSON.parse(await readFile(`${initialization}/${id}.release.json`, 'utf8')).version]))) }), })
      await copyFile('operations/applications/deployment/install/server/deploy-server-stack.sh', `${installerRoot}/server.sh`)
      console.log(JSON.stringify({ ok: true, scope, version, image, releaseRoot, artifactRoot, installerRoot }))
    } finally { await rm(work, { recursive: true, force: true }) }
  }
  return
}

const [version, sourceArgument, componentArgument] = requested
if (!version || !sourceArgument || !componentArgument || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('usage: npm run publish:release -- <version> <artifact.json> <componentId>')

const componentId = componentArgument
const source = resolve(sourceArgument)
const releaseRoot = resolve(environment.ICODE_RELEASE_DIR ?? '.demo-data/releases')
const artifactRoot = resolve(environment.ICODE_ARTIFACT_ARCHIVE_DIR ?? resolve(releaseRoot, '..', 'sha256'))
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const sourceRef = environment.ICODE_GIT_REF ?? git('rev-parse', '--abbrev-ref', 'HEAD')
const sourceCommit = environment.ICODE_GIT_COMMIT ?? git('rev-parse', 'HEAD')
const frozenSource = releaseSource(sourceRef, sourceCommit)
const builtAt = environment.ICODE_BUILD_TIME ?? git('show', '-s', '--format=%cI', sourceCommit)
const maturity = version.includes('-') ? 'prerelease' : 'stable'
if (!/^[a-f0-9]{40}$/.test(sourceCommit) || !sourceRef || !Number.isFinite(Date.parse(builtAt))) throw new Error('valid Git ref, commit and build time are required')
if (environment.ICODE_RELEASE_PUBLISH === '1' && maturity === 'stable' && !['main', 'refs/heads/main'].includes(sourceRef)) throw new Error('stable releases must be published from main')

const writeImmutable = async (directory: string, files: Record<string, Buffer | string>) => {
  const temporary = `${directory}.upload-${randomUUID()}`
  await mkdir(resolve(directory, '..'), { recursive: true })
  await mkdir(temporary)
  try {
    for (const [name, value] of Object.entries(files)) await writeFile(`${temporary}/${name}`, value)
    try { await rename(temporary, directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      for (const [name, value] of Object.entries(files)) {
        const existing = await readFile(`${directory}/${name}`)
        const expected = Buffer.isBuffer(value) ? value : Buffer.from(value)
        if (!existing.equals(expected)) throw new Error(`release is immutable: ${directory}`)
      }
    }
  } finally { await rm(temporary, { recursive: true, force: true }) }
}
if (componentId === 'platform-bom') {
  const bom = JSON.parse(await readFile(source, 'utf8')) as { product?: unknown, version?: unknown, components?: unknown, bootstrap?: unknown }
  if (bom.product !== 'icode-teams-client' || bom.version !== version || !Array.isArray(bom.components)) throw new Error('invalid platform BOM')
  checkedClientPlatformBom(bom)
  checkedClientBootstrapContract(bom.bootstrap)
  const directory = `${releaseRoot}/platform/${version}`
  await writeImmutable(directory, { 'bom.json': JSON.stringify(bom, null, 2) })
  console.log(JSON.stringify({ ok: true, componentId, version, releaseDir: directory }))
  return
}
let artifact = await readFile(source)
let packed: Record<string, any> | undefined
if (environment.ICODE_RELEASE_HOST_API === 'server-host-v1') packed = JSON.parse(artifact.toString('utf8'))
if (!environment.ICODE_RELEASE_HOST_API) {
  packed = JSON.parse(artifact.toString('utf8'))
  const plugin = packed!.manifest ?? (['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(packed!.hostApi) ? packed : undefined)
  if (plugin && ((packed!.manifest ? plugin.id : plugin.componentId) !== componentId || plugin.version !== version)) throw new Error('plugin publication identity must match its built artifact')
  if (isClientPlatformId(componentId)) {
    if (packed!.componentId !== componentId || packed!.version !== version) throw new Error('client component identity or version does not match its built artifact')
  } else if (packed!.componentId && !plugin) {
    if (environment.ICODE_RELEASE_STRICT_IDENTITY === '1' && packed!.version !== version) throw new Error('component publication identity must match its built artifact')
    if (environment.ICODE_RELEASE_STRICT_IDENTITY !== '1') artifact = Buffer.from(JSON.stringify({ ...packed, version }))
  }
}
if (packed?.files && !packed.manifest && (!packed.hostApi || ['component-v1', 'server-host-v1'].includes(packed.hostApi))) {
  deliveryPolicy(resolve(import.meta.dirname, '../..')).checkArtifact(packed.files)
}
if (packed?.hostApi === 'skill-v1') {
  const skill = checkedBuiltinSkill(packed)
  if (skill.componentId !== componentId || skill.version !== version) throw new Error('Skill publication identity differs from artifact')
}
const digest = sha256(artifact)
await mkdir(artifactRoot, { recursive: true })
const blob = `${artifactRoot}/${digest}`
try { await writeFile(blob, artifact, { flag: 'wx', mode: 0o644 }) } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  if (sha256(await readFile(blob)) !== digest) throw new Error(`corrupt artifact archive entry: ${digest}`)
}
let hostApi = '2'
let dependencies: ReleaseManifest['dependencies']
const bundle = packed?.manifest
hostApi = environment.ICODE_RELEASE_HOST_API ?? packed?.hostApi ?? (packed?.componentId ? 'component-v1' : bundle?.hostApi ?? hostApi)
dependencies = bundle ? bundle.dependencies : packed?.dependencies
dependencies = checkedDependencyDeclarations(dependencies, componentId)
const directory = `${releaseRoot}/${componentId}/${version}`
const manifest: ReleaseManifest = bundle || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(hostApi)
  ? describePlugin(artifact, { artifact: environment.ICODE_RELEASE_ARTIFACT_NAME ?? 'artifact.json',
    publisher: environment.ICODE_RELEASE_PUBLISHER ?? bundle?.publisher ?? packed?.publisher ?? 'icode-teams-official',
    maturity, source: frozenSource, builtAt })
  : {
  size: artifact.byteLength,
  componentId, version, maturity, source: frozenSource, builtAt,
  type: (environment.ICODE_RELEASE_TYPE ?? (packed?.hostApi === 'skill-v1' ? 'skill' : componentId.startsWith('client-') ? 'platform' : 'feature')) as ReleaseManifest['type'],
  dependencies,
  ...(packed?.hostApi === 'skill-v1' ? { clientInstall: { default: false, platforms: [...clientInstallPlatforms], capabilities: [] } } : {}),
  ...(environment.ICODE_RELEASE_SERVER_INSTALLATION ? { serverInstallation: JSON.parse(environment.ICODE_RELEASE_SERVER_INSTALLATION) } : {}),
  ...(environment.ICODE_RELEASE_SERVER_RUNTIME || packed?.serverRuntime ? { serverRuntime: environment.ICODE_RELEASE_SERVER_RUNTIME ?? packed?.serverRuntime } : {}),
  ...(packed?.supportedUiApis === undefined ? {} : { supportedUiApis: packed.supportedUiApis }),
  ...(packed?.clientUpdateProtocol === undefined ? {} : { clientUpdateProtocol: packed.clientUpdateProtocol }),
  ...(packed?.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: packed.clientHostContractVersion }),
  ...(packed?.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: packed.windowsEnvHelperProtocol }),
  ...(packed?.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: packed.requiresWindowsEnvHelperProtocol }),
  artifact: environment.ICODE_RELEASE_ARTIFACT_NAME ?? 'artifact.json',
  sha256: digest,
  publisher: environment.ICODE_RELEASE_PUBLISHER ?? bundle?.publisher ?? packed?.publisher ?? 'icode-teams-official',
  hostApi,
}
checkReleaseUiMetadata(manifest)
checkReleaseClientUpdateProtocol(manifest)
checkReleaseClientHostContracts(manifest)
if (bundle || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(hostApi)) checkPluginReleaseMetadata(bundle ?? packed!, manifest)

if (manifest.clientInstall !== undefined || isClientPlatformId(componentId)) {
  if (!['component-v1', '2', '3', '4', '5', '6', 'skill-v1'].includes(hostApi)) throw new Error('server artifacts cannot enter the public client archive')
  await archiveClientArtifact(resolve(artifactRoot, '..', 'client-sha256'), artifact, digest)
}

const toolFiles: Array<{ name: string; bytes: Buffer }> = []
for (const tool of manifest.tools ?? []) for (const platform of Object.values(tool.platforms)) {
  const bytes = await readFile(resolve(dirname(source), 'tools', platform.tarball))
  if (sha256(bytes) !== platform.sha256) throw new Error(`tool payload digest mismatch: ${componentId} ${tool.name} ${platform.tarball}`)
  if (toolFiles.some(file => file.name === platform.tarball)) continue
  toolFiles.push({ name: platform.tarball, bytes })
}

const temporary = `${directory}.upload-${randomUUID()}`
await mkdir(resolve(directory, '..'), { recursive: true })
await mkdir(temporary)
try {
  await link(blob, `${temporary}/${manifest.artifact}`)
  await writeFile(`${temporary}/manifest.json`, JSON.stringify(manifest, null, 2))
  for (const file of toolFiles) {
    await mkdir(dirname(join(temporary, 'tools', file.name)), { recursive: true })
    await writeFile(join(temporary, 'tools', file.name), file.bytes)
  }
  try { await rename(temporary, directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
    if (sha256(await readFile(`${directory}/${manifest.artifact}`)) !== digest
      || (await readFile(`${directory}/manifest.json`, 'utf8')) !== JSON.stringify(manifest, null, 2)) throw new Error(`release is immutable: ${componentId}@${version}`)
    for (const file of toolFiles) if (!file.bytes.equals(await readFile(join(directory, 'tools', file.name)))) throw new Error(`release is immutable: ${componentId}@${version}`)
  }
} finally { await rm(temporary, { recursive: true, force: true }) }
console.log(JSON.stringify({ ok: true, componentId, version, releaseDir: directory }))
}

const publicationRoot = resolve(process.env.ICODE_RELEASE_DIR ?? '.demo-data/releases', '..')
const publicationName = process.argv.slice(2)[0]?.startsWith('--') ? 'release.publish.batch' : 'release.publish.component'
await observeLocal(publicationRoot, publicationName, {}, async operation => {
  await publishRelease()
  operation.event('release.publish.completed', { mode: publicationName.endsWith('.batch') ? 'batch' : 'component' })
})
