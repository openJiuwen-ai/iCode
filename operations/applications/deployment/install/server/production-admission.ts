// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertArchivedServerReleases, checkedServerReleases, serverReleaseSelectionId } from '../../../../../engineering/release/src/server-release-selection.js'
import { assertServerDeploymentRelease, readServerDeployment } from '../../../../../engineering/release/src/server-deployment.js'
import { assertServerInstallationSet, assertServerRuntimeSet } from '../../../../../engineering/release/src/server-runtime.js'
import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { checkedMainCandidate, assertCandidateRelease, assertCurrentMainCandidate } from '../../../../../engineering/release/src/main-candidate.js'
import { assertEnvironmentCandidate } from '../../../../../engineering/release/src/environment-releases.js'
import { fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { exportNpmArtifact, exportNpmToolPayload, npmReleaseExportFile } from '../../../../../engineering/release/src/npm-artifact-export.js'
import { hostToolPlatform, installDeclaredTools, installToolBlob } from '../../src/service-tools.js'
import type { BootstrapReleasePolicy } from './bootstrap-candidates.js'

interface ProductionRegistryInput { root: string; values: Record<string, string>; observe: ObserveService }
async function registryConfig({ root, values, observe }: ProductionRegistryInput) {
  return { registry: values.ICODE_NPM_REGISTRY, cache: join(root, 'npm-admission-cache'), ...(values.ICODE_PRODUCTION_ARCHIVE ? { productionArchive: values.ICODE_PRODUCTION_ARCHIVE } : {}),
    token: (await readFile(values.ICODE_NPM_TOKEN_FILE, 'utf8')).trim(), observe }
}

export async function productionBootstrapPolicy(candidate: { components: Array<{ release: ReleaseManifest }> }, input: ProductionRegistryInput): Promise<BootstrapReleasePolicy> {
  const config = await registryConfig(input), exports = join(config.cache, 'exports')
  return {
    admit: release => assertProductionMember(candidate, release),
    resolve: async componentId => {
      const release = candidate.components.find(item => item.release.componentId === componentId)?.release
      if (!release || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi)) throw new Error(`production installation member is outside promoted release: ${componentId}`)
      const file = await exportNpmArtifact(config, npmReleaseExportFile(release), exports)
      return { release, bytes: await readFile(file) }
    },
    prepareTools: async (release, directory, dataDir) => {
      const platform = hostToolPlatform()
      for (const tool of release.tools ?? []) {
        const payload = tool.platforms[platform]
        if (!payload || !release.npmArtifact) throw new Error(`promoted tool payload is unavailable: ${tool.name}/${platform}`)
        const file = await exportNpmToolPayload(config, { npmArtifact: release.npmArtifact, tarball: payload.tarball, sha256: payload.sha256 }, exports)
        await installToolBlob(dataDir, { name: tool.name, version: tool.version, platform, sha256: payload.sha256 }, await readFile(file))
      }
      await installDeclaredTools(dataDir, directory, release.tools ?? [], { componentId: release.componentId, componentVersion: release.version })
    },
  }
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}
async function archiveDigest(archive: string, file: string): Promise<string> {
  const child = spawn('unzip', ['-p', archive, file], { stdio: ['ignore', 'pipe', 'inherit'] })
  const completion = new Promise<void>((accept, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? accept() : reject(new Error('cannot verify admitted server archive entry')))
  })
  const hash = createHash('sha256')
  await Promise.all([completion, (async () => { for await (const bytes of child.stdout) hash.update(bytes) })()])
  return hash.digest('hex')
}
export function assertProductionMember(candidate: { components: Array<{ release: ReleaseManifest }> }, release: ReleaseManifest) {
  const selected = candidate.components.find(m => m.release.componentId === release.componentId)?.release
  if (!selected || selected.version !== release.version || selected.sha256 !== release.sha256 || selected.hostApi !== release.hostApi
    || !isDeepStrictEqual(selected.dependencies ?? [], release.dependencies ?? [])) throw new Error(`production installation member is outside promoted release: ${release.componentId}`)
}

async function verifyArchivePayload(archive: string, payload: string) {
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim().split('\n')
  if (new Set(entries).size !== entries.length || entries.some(p => p.startsWith('/') || p.includes('\\') || p.split('/').some(part => part === '..'))) throw new Error('invalid server archive inventory')
  for (const directory of entries.filter(p => p.endsWith('/'))) if (!(await lstat(join(payload, directory.slice(0, -1)))).isDirectory()) throw new Error('server payload directory differs from archive')
  const files = entries.filter(p => !p.endsWith('/'))
  const actual = (await readdir(payload, { recursive: true })).filter(p => !entries.includes(p + '/'))
  if (actual.length !== files.length || actual.some(p => !files.includes(p))) throw new Error('server payload inventory differs from archive')
  for (const file of files) if (!(await lstat(join(payload, file))).isFile() || await fileDigest(join(payload, file)) !== await archiveDigest(archive, file)) throw new Error(`server payload differs from archive: ${file}`)
}

export async function archivedServerPublication(input: ProductionRegistryInput) {
  const match = /^\/run\/icode-instance\/([a-f0-9]{64})\.releases\.json$/.exec(input.values.ICODE_SERVER_RELEASES_FILE ?? '')
  if (!match || !(input.values.ICODE_INSTANCE_PURPOSE === 'prod' && input.values.ICODE_DEPLOYMENT_ENVIRONMENT === 'prod' && input.values.ICODE_PRODUCTION_ARCHIVE || ['dev', 'main'].includes(input.values.ICODE_INSTANCE_PURPOSE) && input.values.ICODE_DEPLOYMENT_ENVIRONMENT === 'test') || input.values.ICODE_MAIN_CANDIDATE_FILE) throw new Error('invalid archived server environment binding')
  const releases = checkedServerReleases(JSON.parse(await readFile(join(input.root, 'config', `${match[1]}.releases.json`), 'utf8')))
  if (releases.some(item => item.npmArtifact?.registry !== input.values.ICODE_NPM_REGISTRY) || serverReleaseSelectionId(releases) !== match[1] || input.values.ICODE_INSTANCE_PURPOSE === 'main' && releases.some(item => item.version.includes('-'))) throw new Error('archived server release binding differs')
  const catalog = await fetchNpmReleaseCatalog(await registryConfig(input), undefined, { includeCurrent: false, releases: releases.map(({ componentId, version }) => ({ componentId, version })) })
  if (!catalog) throw new Error('archived server publication is unavailable')
  assertArchivedServerReleases(releases, catalog.catalog)
  return releases
}

export async function assertArchivedServerInstall(input: ProductionRegistryInput & { version: string; archive?: string; payload: string }) {
  const releases = await archivedServerPublication(input)
  const release = releases.find(item => item.componentId === 'server-install' && item.version === input.version)
  if (!release?.serverInstallation || !input.archive || await fileDigest(input.archive) !== release.sha256) throw new Error('server installation archive differs from frozen publication')
  await verifyArchivePayload(input.archive, input.payload)
  const runtime = releases.find(item => item.componentId === 'server-runtime')!
  if (release.serverInstallation.runtime.version !== runtime.version || release.serverInstallation.runtime.sha256 !== runtime.sha256) throw new Error('server initialization runtime differs from frozen publication')
  return releases
}

export async function assertProductionServerInstall(input: { root: string; values: Record<string, string>; version: string; payload: string; archive?: string; observe: ObserveService }) {
  const { values } = input
  const match = /^\/run\/icode-instance\/([a-f0-9]{64})\.json$/.exec(values.ICODE_MAIN_CANDIDATE_FILE ?? '')
  if (!['main', 'prod'].includes(values.ICODE_INSTANCE_PURPOSE) || !match || !input.archive) throw new Error('prod installation requires a promoted release binding and original archive')
  const candidate = checkedMainCandidate(JSON.parse(await readFile(join(input.root, 'config', `${match[1]}.json`), 'utf8')))
  assertCurrentMainCandidate(candidate)
  if (candidate.id !== match[1]) throw new Error('prod candidate binding differs')
  const catalog = await fetchNpmReleaseCatalog(await registryConfig(input), undefined, { mainCandidateIds: [candidate.id], promotionIds: [candidate.id] })
  if (!catalog) throw new Error('prod requires the shared publication catalog')
  assertEnvironmentCandidate(candidate, catalog.catalog, values.ICODE_INSTANCE_PURPOSE as 'main' | 'prod')
  const release = candidate.components.find(m => m.release.componentId === 'server-install')?.release
  if (!release || release.version !== input.version || await fileDigest(input.archive) !== release.sha256) throw new Error('prod server archive differs from promoted release')
  const entries = execFileSync('unzip', ['-Z1', input.archive], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim().split('\n')
  if (new Set(entries).size !== entries.length || entries.some(p => p.startsWith('/') || p.includes('\\') || p.split('/').some(part => part === '..'))) throw new Error('invalid promoted server archive inventory')
  for (const directory of entries.filter(p => p.endsWith('/'))) if (!(await lstat(join(input.payload, directory.slice(0, -1)))).isDirectory()) throw new Error('server payload directory differs from promoted archive')
  const files = entries.filter(p => !p.endsWith('/'))
  const actual = (await readdir(input.payload, { recursive: true })).filter(p => !entries.includes(p + '/'))
  if (actual.length !== files.length || actual.some(p => !files.includes(p))) throw new Error('server payload inventory differs from promoted archive')
  for (const file of files) {
    if (!(await lstat(join(input.payload, file))).isFile() || await fileDigest(join(input.payload, file)) !== await archiveDigest(input.archive, file)) throw new Error(`server payload differs from promoted archive: ${file}`)
  }
  assertServerInstallationSet(candidate.components.map(item => item.release))
  const installation = JSON.parse(await readFile(join(input.payload, 'server-install.json'), 'utf8'))
  if (!isDeepStrictEqual(installation.runtime, release.serverInstallation!.runtime) || installation.materialsSha256 !== release.serverInstallation!.materialsSha256
    || !isDeepStrictEqual([...installation.initialization].sort(), Object.keys(release.serverInstallation!.components).sort())) throw new Error('installation plan differs from admitted candidate')
  for (const id of installation.initialization) {
    const member = JSON.parse(await readFile(join(input.payload, 'bootstrap', `${id}.release.json`), 'utf8')) as ReleaseManifest
    assertProductionMember(candidate, member)
    if (await fileDigest(join(input.payload, 'bootstrap', `${id}.json`)) !== member.sha256) throw new Error('initialization artifact differs from admitted candidate')
  }
  const runtime = JSON.parse(await readFile(join(input.payload, 'runtime.release.json'), 'utf8')) as ReleaseManifest
  const selectedRuntime = candidate.components.find(item => item.release.componentId === 'server-runtime')?.release
  const { npmArtifact: _runtimeRef, ...selectedDescription } = selectedRuntime ?? {}
  const { npmArtifact: _embeddedRef, ...embeddedDescription } = runtime
  if (!selectedRuntime || !isDeepStrictEqual(embeddedDescription, selectedDescription)) throw new Error('installation runtime differs from admitted candidate')
  return candidate
}

export async function assertCatalogServerUpdate(input: ProductionRegistryInput & {
  payload: string; archive: string; runtimeArchive?: string; retainRuntime?: true; runtimeRelease: ReleaseManifest; materialsRelease: ReleaseManifest;
  hosts?: Array<{ release: ReleaseManifest; artifact: string }>;
}) {
  const { values } = input
  if (input.hosts !== undefined && (!Array.isArray(input.hosts) || !input.hosts.length || input.hosts.length > 2
    || new Set(input.hosts.map(host => host.release.componentId)).size !== input.hosts.length)) throw new Error('unique server Host inputs required')
  for (const host of input.hosts ?? []) if (!['control-host', 'business-host'].includes(host.release.componentId) || host.release.hostApi !== 'server-host-v1'
    || host.release.serverRuntime !== 'server-runtime-v1' || !(await lstat(host.artifact)).isFile()
    || await fileDigest(host.artifact) !== host.release.sha256) throw new Error('server Host artifact identity differs')
  if (values.ICODE_SERVER_RELEASES_FILE) {
    const releases = await archivedServerPublication(input)
    for (const release of [input.materialsRelease, input.runtimeRelease, ...(input.hosts ?? []).map(host => host.release)]) {
      if (!isDeepStrictEqual(releases.find(item => item.componentId === release.componentId), release)) throw new Error('server infrastructure differs from frozen publication')
    }
    assertServerRuntimeSet(releases); assertServerDeploymentRelease(input.materialsRelease)
    if (await fileDigest(input.archive) !== input.materialsRelease.sha256 || input.runtimeArchive !== undefined && await fileDigest(input.runtimeArchive) !== input.runtimeRelease.sha256) throw new Error('server infrastructure archive identity differs')
    await verifyArchivePayload(input.archive, input.payload)
    await readServerDeployment(input.payload, input.materialsRelease.version)
    return undefined
  }
  const match = /^\/run\/icode-instance\/([a-f0-9]{64})\.json$/.exec(values.ICODE_MAIN_CANDIDATE_FILE ?? '')
  if (values.ICODE_INSTANCE_PURPOSE !== 'main' || !match || !input.archive || !input.runtimeArchive || input.retainRuntime) throw new Error('catalog server update requires a fixed MAIN candidate')
  const candidate = checkedMainCandidate(JSON.parse(await readFile(join(input.root, 'config', `${match[1]}.json`), 'utf8')))
  assertCurrentMainCandidate(candidate)
  if (candidate.id !== match[1] || candidate.combination.scope !== 'catalog') throw new Error('catalog update candidate binding differs')
  const catalog = await fetchNpmReleaseCatalog(await registryConfig(input), undefined, { mainCandidateIds: [candidate.id] })
  if (!catalog) throw new Error('catalog update requires the shared publication catalog')
  assertEnvironmentCandidate(candidate, catalog.catalog, 'main')
  assertServerRuntimeSet(candidate.components.map(item => item.release))
  assertServerDeploymentRelease(input.materialsRelease)
  assertCandidateRelease(candidate, input.materialsRelease); assertCandidateRelease(candidate, input.runtimeRelease)
  for (const host of input.hosts ?? []) assertCandidateRelease(candidate, host.release)
  if (await fileDigest(input.archive) !== input.materialsRelease.sha256 || input.runtimeArchive !== undefined && await fileDigest(input.runtimeArchive) !== input.runtimeRelease.sha256) throw new Error('catalog infrastructure archive identity differs')
  const metadata = await readServerDeployment(input.payload, input.materialsRelease.version)
  const files = [...Object.keys(metadata.files), 'server-deployment.json'].sort()
  const entries = execFileSync('unzip', ['-Z1', input.archive], { encoding: 'utf8', maxBuffer: 16 * 1024 }).trim().split('\n').sort()
  if (!isDeepStrictEqual(files, entries) || !isDeepStrictEqual((await readdir(input.payload)).sort(), files)) throw new Error('catalog deployment materials inventory differs')
  for (const file of files) if (await fileDigest(join(input.payload, file)) !== await archiveDigest(input.archive, file)) throw new Error(`catalog deployment material differs from archive: ${file}`)
  return candidate
}
