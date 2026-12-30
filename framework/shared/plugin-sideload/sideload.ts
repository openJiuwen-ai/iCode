// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { derivePluginHostContracts } from '../../../engineering/release/contracts/client-host-contracts.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { FeatureBundleManifest, PluginScope } from '../plugin-contracts/declarations.js'
import {
  checkedDependencyDeclarations,
  checkedHostIdentity,
  checkedHostOnlyActions,
  checkedRemoteDelegation,
  checkPluginScope,
} from '../plugin-validation/declarations.js'
import { dependencyOrder } from '../plugin-validation/dependency-order.js'
import { findPluginInput, firstExistingPluginInput } from './input-path.js'

const IGNORED_DIR_JSON = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'manifest.json'])

export interface SideloadClientBundle {
  manifest: FeatureBundleManifest
  artifactPath: string
  cleanup?: () => Promise<void>
}

export interface SideloadServerBundle {
  release: ReleaseManifest
  bytes: Buffer
  sourcePath: string
}

interface RawPluginManifest {
  sourceKind?: unknown
  build?: {
    clientEntry?: string
    uiEntry?: string
    serviceEntry?: string
    contractEntry?: string
  }
  client?: Record<string, unknown>
  service?: Record<string, unknown>
}

export function parseSideloadArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--sideload') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        throw new Error('--sideload requires a local plugin directory or artifact path')
      }
      dirs.push(resolve(next))
      i++
      continue
    }
    if (arg.startsWith('--sideload=')) {
      const value = arg.slice('--sideload='.length).trim()
      if (!value) {
        throw new Error('--sideload requires a non-empty local plugin directory or artifact path')
      }
      dirs.push(resolve(value))
    }
  }
  const fromEnv = env.ICODE_SIDELOAD_PLUGINS
  if (fromEnv) {
    for (const entry of fromEnv.split(delimiter)) {
      const trimmed = entry.trim()
      if (trimmed) dirs.push(resolve(trimmed))
    }
  }
  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of dirs) {
    if (!seen.has(dir)) {
      seen.add(dir)
      unique.push(dir)
    }
  }
  return unique
}

const ALLOWED_SIDELOAD_ENVIRONMENTS = new Set(['dev', 'local', 'test'])
const FORBIDDEN_SIDELOAD_ENVIRONMENTS = new Set(['prod', 'production', 'main', 'staging'])

export interface AssertSideloadAllowedOptions {
  installRoot?: string
}

export function assertSideloadAllowed(
  env: NodeJS.ProcessEnv = process.env,
  options: AssertSideloadAllowedOptions = {},
): void {
  if (options.installRoot || env.ICODE_INSTALL_ROOT?.trim()) {
    throw new Error('Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is forbidden in installed client environments')
  }
  const deploymentEnv = env.ICODE_DEPLOYMENT_ENVIRONMENT?.trim().toLowerCase()
  const instancePurpose = env.ICODE_INSTANCE_PURPOSE?.trim().toLowerCase()
  if (
    (deploymentEnv && FORBIDDEN_SIDELOAD_ENVIRONMENTS.has(deploymentEnv))
    || (instancePurpose && FORBIDDEN_SIDELOAD_ENVIRONMENTS.has(instancePurpose))
  ) {
    throw new Error(`Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is forbidden in ${deploymentEnv || instancePurpose} environments`)
  }
  if (deploymentEnv && !ALLOWED_SIDELOAD_ENVIRONMENTS.has(deploymentEnv)) {
    throw new Error(`Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is not allowed for ICODE_DEPLOYMENT_ENVIRONMENT=${deploymentEnv}`)
  }
  if (instancePurpose && !ALLOWED_SIDELOAD_ENVIRONMENTS.has(instancePurpose)) {
    throw new Error(`Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is not allowed for ICODE_INSTANCE_PURPOSE=${instancePurpose}`)
  }
  const explicitlyAllowedByEnv =
    (deploymentEnv !== undefined && ALLOWED_SIDELOAD_ENVIRONMENTS.has(deploymentEnv))
    || (instancePurpose !== undefined && ALLOWED_SIDELOAD_ENVIRONMENTS.has(instancePurpose))
  if (!explicitlyAllowedByEnv) {
    throw new Error('Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) requires an explicit dev, local, or test environment (ICODE_DEPLOYMENT_ENVIRONMENT)')
  }
}

function checkSideloadIdentity(sourceKind: unknown, scope?: PluginScope): void {
  if (sourceKind !== undefined && sourceKind !== 'third-party') {
    throw new Error('sideload only accepts sourceKind third-party')
  }
  checkPluginScope(scope)
  if (scope && scope.layer !== 'business') throw new Error('sideload only accepts business plugin scopes')
}

function checkSideloadComponentId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new Error('invalid sideload component identifier')
}

function checkSideloadFileName(name: string): void {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.toLowerCase() === 'manifest.json' || name.includes('..')) {
    throw new Error(`invalid sideload artifact file name: ${String(name)}`)
  }
}

function metadataHeader(params: {
  version: string
  componentId: string
  pluginId: string
  serviceComponentId: string | null
  databaseSchema: string | null
}): string {
  return [
    `export const version = ${JSON.stringify(params.version)}`,
    `export const componentId = ${JSON.stringify(params.componentId)}`,
    `export const pluginId = ${JSON.stringify(params.pluginId)}`,
    `export const serviceComponentId = ${JSON.stringify(params.serviceComponentId)}`,
    `export const databaseSchema = ${JSON.stringify(params.databaseSchema)}`,
    '',
  ].join('\n')
}

function isPlainPreauthoredJs(entryPath: string, source: string): boolean {
  if (!/\.(?:m?js)$/.test(entryPath)) return false
  return !/(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]/.test(source)
}

async function bundleSideloadEntry(params: {
  entryPath: string
  platform: 'node' | 'browser'
  version: string
  external?: string[]
}): Promise<string> {
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [params.entryPath],
    bundle: true,
    format: 'esm',
    platform: params.platform,
    target: params.platform === 'node' ? 'node22' : 'es2023',
    jsx: 'automatic',
    minify: false,
    keepNames: params.platform === 'node',
    write: false,
    define: {
      BUNDLE_VERSION: JSON.stringify(params.version),
      'process.env.NODE_ENV': '"production"',
    },
    ...(params.external?.length ? { external: params.external } : {}),
    logLevel: 'silent',
  })
  const output = result.outputFiles[0]
  if (!output) {
    throw new Error(`esbuild produced no output for sideload entry ${params.entryPath}`)
  }
  return output.text
}

async function assembleFromSourceManifest(
  pluginDir: string,
  rawManifest: RawPluginManifest,
  role: 'client' | 'service',
): Promise<Record<string, unknown>> {
  const rawDescriptor = rawManifest[role]
  if (!rawDescriptor || typeof rawDescriptor !== 'object' || Array.isArray(rawDescriptor)) {
    throw new Error(`manifest.json in ${pluginDir} does not declare ${role}`)
  }
  const descriptor: Record<string, unknown> = { ...rawDescriptor }
  checkSideloadIdentity(rawManifest.sourceKind)
  checkSideloadIdentity(descriptor.sourceKind, descriptor.pluginScope as PluginScope | undefined)
  descriptor.sourceKind = 'third-party'
  const version = typeof descriptor.version === 'string' && descriptor.version ? descriptor.version : '1.0.0'
  descriptor.version = version
  const componentId = role === 'client' ? descriptor.id : descriptor.componentId
  checkSideloadComponentId(componentId)
  const pluginScope = descriptor.pluginScope as { id?: string } | undefined
  const pluginId = typeof pluginScope?.id === 'string' ? pluginScope.id : componentId
  const serviceComponentId = typeof rawManifest.service?.componentId === 'string' ? rawManifest.service.componentId : null
  const databaseSchema = typeof (descriptor.database as { schema?: unknown } | undefined)?.schema === 'string'
    ? (descriptor.database as { schema: string }).schema
    : null
  const header = metadataHeader({ version, componentId, pluginId, serviceComponentId, databaseSchema })

  const entryOutputName = role === 'client' ? descriptor.business : descriptor.entry
  if (typeof entryOutputName !== 'string' || !entryOutputName) {
    throw new Error(`${role} manifest in ${pluginDir} is missing entry declaration`)
  }
  const contractOutputName = descriptor.contract
  if (typeof contractOutputName !== 'string' || !contractOutputName) {
    throw new Error(`${role} manifest in ${pluginDir} is missing contract declaration`)
  }

  checkSideloadFileName(entryOutputName)
  checkSideloadFileName(contractOutputName)
  const entrySourcePath = await firstExistingPluginInput(
    pluginDir,
    role === 'client'
      ? [
        rawManifest.build?.clientEntry,
        entryOutputName,
        'src/client/index.ts',
        'src/client/index.tsx',
        'src/client/index.js',
        'client.ts',
      ]
      : [
        rawManifest.build?.serviceEntry,
        entryOutputName,
        'src/service/index.ts',
        'src/service/index.js',
        'service.ts',
      ],
  )
  if (!entrySourcePath) {
    throw new Error(`Unable to locate ${role} entry source in ${pluginDir}`)
  }

  const files: Record<string, string> = {}
  const entryRawSource = await readFile(entrySourcePath, 'utf8')
  if (isPlainPreauthoredJs(entrySourcePath, entryRawSource)) {
    files[entryOutputName] = header + entryRawSource
  } else {
    files[entryOutputName] = await bundleSideloadEntry({
      entryPath: entrySourcePath,
      platform: 'node',
      version,
    })
  }

  const contractSourcePath = await firstExistingPluginInput(pluginDir, [
    rawManifest.build?.contractEntry,
    contractOutputName,
    'src/contract.ts',
    'src/contract/index.ts',
    'contract.ts',
  ])
  if (contractSourcePath) {
    const contractRawSource = await readFile(contractSourcePath, 'utf8')
    if (isPlainPreauthoredJs(contractSourcePath, contractRawSource)) {
      files[contractOutputName] = contractRawSource
    } else {
      files[contractOutputName] = await bundleSideloadEntry({
        entryPath: contractSourcePath,
        platform: 'node',
        version,
      })
    }
  } else {
    files[contractOutputName] = header
  }

  if (role === 'client' && (typeof descriptor.ui === 'string' || rawManifest.build?.uiEntry)) {
    const uiOutputName = typeof descriptor.ui === 'string' ? descriptor.ui : 'ui.js'
    checkSideloadFileName(uiOutputName)
    descriptor.ui = uiOutputName
    const uiSourcePath = await firstExistingPluginInput(pluginDir, [
      rawManifest.build?.uiEntry,
      uiOutputName,
      'src/client/ui/index.tsx',
      'src/client/ui/index.ts',
      'src/client/ui/index.jsx',
      'src/client/ui/index.js',
      'ui.tsx',
      'ui.jsx',
    ])
    if (!uiSourcePath) {
      throw new Error(`Unable to locate client UI entry source in ${pluginDir}`)
    }
    const uiCode = await bundleSideloadEntry({
      entryPath: uiSourcePath,
      platform: 'browser',
      version,
    })
    const hasVersionExport = /(?:^|[\n;])\s*export\s+(?:(?:const|let|var)\s+version\b|\{[^}]*\b(?:as\s+)?version\b[^}]*\})/m.test(uiCode)
    const hasTopLevelVersionDecl = /(?:^|\n)\s*(?:const|let|var|function|class)\s+version\b/.test(uiCode)
    files[uiOutputName] = hasVersionExport
      ? uiCode
      : hasTopLevelVersionDecl
        ? `${uiCode}\nconst __icode_sideload_version = ${JSON.stringify(version)};\nexport { __icode_sideload_version as version };\n`
        : `${uiCode}\nexport const version = ${JSON.stringify(version)};\n`
  }

  return role === 'client' ? { manifest: descriptor, files } : { ...descriptor, files }
}

export async function stageSideloadServerFiles(
  componentId: string,
  files: Readonly<Record<string, string>>,
): Promise<{ directory: string; cleanup: () => Promise<void> }> {
  checkSideloadComponentId(componentId)
  const stagedDir = await mkdtemp(join(tmpdir(), `icode-server-sideload-${componentId}-`))
  try {
    for (const [fileName, content] of Object.entries(files)) {
      checkSideloadFileName(fileName)
      if (typeof content !== 'string') throw new Error('invalid sideload server artifact content')
      await writeFile(join(stagedDir, fileName), content, { flag: 'wx', mode: 0o600, flush: true })
    }
    return {
      directory: stagedDir,
      cleanup: () => rm(stagedDir, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(stagedDir, { recursive: true, force: true })
    throw error
  }
}

async function stageClientArtifact(artifact: {
  manifest: FeatureBundleManifest
  files: Record<string, string | Buffer>
}): Promise<SideloadClientBundle> {
  const manifest: FeatureBundleManifest = { ...artifact.manifest }
  checkSideloadComponentId(manifest.id)
  checkSideloadIdentity(manifest.sourceKind, manifest.pluginScope)
  manifest.sourceKind = 'third-party'
  const stagedDir = await mkdtemp(join(tmpdir(), 'icode-sideload-client-'))
  try {
    await writeFile(join(stagedDir, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600, flush: true })
    for (const [fileName, content] of Object.entries(artifact.files)) {
      checkSideloadFileName(fileName)
      if (typeof content !== 'string' && !Buffer.isBuffer(content)) throw new Error('invalid sideload client artifact content')
      await writeFile(join(stagedDir, fileName), content, { flag: 'wx', mode: 0o600, flush: true })
    }
    return {
      manifest,
      artifactPath: stagedDir,
      cleanup: () => rm(stagedDir, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(stagedDir, { recursive: true, force: true })
    throw error
  }
}

function buildServerReleaseBundle(artifact: Record<string, unknown>, sourcePath: string): SideloadServerBundle {
  const normalized: Record<string, unknown> = { ...artifact }
  const componentId = normalized.componentId
  const version = normalized.version
  const hostApi = normalized.hostApi
  if (typeof componentId !== 'string' || typeof version !== 'string' || typeof hostApi !== 'string') {
    throw new Error(`invalid server plugin artifact in ${sourcePath}`)
  }
  checkSideloadComponentId(componentId)
  const scopeObj = normalized.pluginScope as PluginScope | undefined
  checkSideloadIdentity(normalized.sourceKind, scopeObj)
  if (!scopeObj) throw new Error('sideload server plugin requires a business plugin scope')
  const sourceKind = 'third-party'
  normalized.sourceKind = sourceKind
  const hostOnlyActions = checkedHostOnlyActions(normalized.hostOnlyActions)
  const hostIdentity = checkedHostIdentity(normalized.hostIdentity, { sourceKind, pluginScope: scopeObj, hostOnlyActions })
  const remoteDelegation = checkedRemoteDelegation(normalized.remoteDelegation, { sourceKind, pluginScope: scopeObj })
  const hostContracts = derivePluginHostContracts({ hostIdentity, remoteDelegation })
  const bytes = Buffer.from(JSON.stringify(normalized))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const dependencies = checkedDependencyDeclarations(normalized.dependencies, componentId)
  const release: ReleaseManifest = {
    componentId,
    version,
    type: 'feature',
    hostApi,
    sourceKind,
    businessScope: { id: scopeObj.id, role: 'server', owner: 'local-sideload' },
    dependencies,
    ...(normalized.uiApi !== undefined ? { uiApi: String(normalized.uiApi) } : {}),
    ...(normalized.startup !== undefined ? { startup: normalized.startup as 'required' | 'optional' } : {}),
    ...(normalized.runtimePlatform !== undefined ? { runtimePlatform: String(normalized.runtimePlatform) } : {}),
    ...(hostContracts !== undefined ? { hostContracts } : {}),
    publisher: 'local-sideload',
    artifact: 'artifact.json',
    sha256,
    size: bytes.length,
  }
  return { release, bytes, sourcePath }
}

function isClientArtifactObject(value: unknown): value is { manifest: FeatureBundleManifest; files: Record<string, string> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return candidate.manifest !== undefined
    && typeof candidate.manifest === 'object'
    && candidate.manifest !== null
    && candidate.files !== undefined
    && typeof candidate.files === 'object'
    && !Array.isArray(candidate.files)
}

function isServerArtifactObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return candidate.manifest === undefined
    && typeof candidate.componentId === 'string'
    && typeof candidate.entry === 'string'
    && candidate.files !== undefined
    && typeof candidate.files === 'object'
    && !Array.isArray(candidate.files)
}

async function listArtifactJsonFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.json') && !IGNORED_DIR_JSON.has(entry.name) && !entry.name.startsWith('tsconfig'))
    .map(entry => join(dir, entry.name))
    .sort((a, b) => a.localeCompare(b))
}

export async function loadSideloadClientBundles(dirs: readonly string[]): Promise<SideloadClientBundle[]> {
  const results: SideloadClientBundle[] = []
  try {
    for (const rawPath of dirs) {
      const target = resolve(rawPath)
      const targetStat = await lstat(target)
      if (targetStat.isFile()) {
        const parsed = JSON.parse(await readFile(target, 'utf8')) as unknown
        if (isClientArtifactObject(parsed)) {
          results.push(await stageClientArtifact(parsed))
        } else if (!isServerArtifactObject(parsed)) {
          throw new Error(`Unrecognized sideload artifact file: ${target}`)
        }
        continue
      }
      if (!targetStat.isDirectory()) {
        throw new Error(`Sideload target must be a directory or artifact JSON file: ${target}`)
      }
      const manifestPath = await findPluginInput(target, 'manifest.json')
      if (manifestPath) {
        const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
        if (typeof parsed.id === 'string' && typeof parsed.business === 'string' && parsed.client === undefined && parsed.service === undefined) {
          const prebuiltManifest = parsed as unknown as FeatureBundleManifest
          checkSideloadIdentity(prebuiltManifest.sourceKind, prebuiltManifest.pluginScope)
          const fileNames = [
            prebuiltManifest.business,
            ...(prebuiltManifest.contract ? [prebuiltManifest.contract] : []),
            ...(prebuiltManifest.ui ? [prebuiltManifest.ui] : []),
            ...(Array.isArray(prebuiltManifest.assets) ? prebuiltManifest.assets : []),
          ]
          const files: Record<string, Buffer> = {}
          for (const fileName of fileNames) {
            checkSideloadFileName(fileName)
            const file = await findPluginInput(target, fileName)
            if (!file) throw new Error(`missing sideload client artifact file: ${fileName}`)
            files[fileName] = await readFile(file)
          }
          results.push(await stageClientArtifact({ manifest: prebuiltManifest, files }))
          continue
        }
        const sourceManifest = parsed as RawPluginManifest
        if (sourceManifest.client !== undefined) {
          const assembled = await assembleFromSourceManifest(target, sourceManifest, 'client')
          if (!isClientArtifactObject(assembled)) {
            throw new Error(`Failed to assemble client bundle from ${target}`)
          }
          results.push(await stageClientArtifact(assembled))
          continue
        }
        if (sourceManifest.service !== undefined) {
          continue
        }
        throw new Error(`manifest.json in ${target} declares neither client nor service`)
      }

      const searchDir = await findPluginInput(target, 'dist', 'directory') ?? target
      const jsonFiles = await listArtifactJsonFiles(searchDir)
      if (jsonFiles.length === 0) {
        throw new Error(`No plugin artifacts or manifest.json found in sideload directory: ${target}`)
      }
      for (const jsonFile of jsonFiles) {
        const parsed = JSON.parse(await readFile(jsonFile, 'utf8')) as unknown
        if (isClientArtifactObject(parsed)) {
          results.push(await stageClientArtifact(parsed))
        }
      }
    }
    return dependencyOrder(
      results,
      item => item.manifest.id,
      item => (item.manifest.dependencies ?? []).filter(dep => !dep.host || dep.host === 'core').map(dep => dep.componentId),
    )
  } catch (error) {
    for (const item of results) {
      if (item.cleanup) await item.cleanup()
    }
    throw error
  }
}

export async function loadSideloadServerBundles(dirs: readonly string[]): Promise<SideloadServerBundle[]> {
  const results: SideloadServerBundle[] = []
  for (const rawPath of dirs) {
    const target = resolve(rawPath)
    const targetStat = await lstat(target)
    if (targetStat.isFile()) {
      const parsed = JSON.parse(await readFile(target, 'utf8')) as unknown
      if (isServerArtifactObject(parsed)) {
        results.push(buildServerReleaseBundle(parsed, target))
      } else if (!isClientArtifactObject(parsed)) {
        throw new Error(`Unrecognized sideload artifact file: ${target}`)
      }
      continue
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Sideload target must be a directory or artifact JSON file: ${target}`)
    }
    const manifestPath = await findPluginInput(target, 'manifest.json')
    if (manifestPath) {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
      if (typeof parsed.id === 'string' && typeof parsed.business === 'string' && parsed.client === undefined && parsed.service === undefined) {
        continue
      }
      const sourceManifest = parsed as RawPluginManifest
      if (sourceManifest.service !== undefined) {
        const assembled = await assembleFromSourceManifest(target, sourceManifest, 'service')
        results.push(buildServerReleaseBundle(assembled, target))
        continue
      }
      if (sourceManifest.client !== undefined) {
        continue
      }
      throw new Error(`manifest.json in ${target} declares neither client nor service`)
    }

    const searchDir = await findPluginInput(target, 'dist', 'directory') ?? target
    const jsonFiles = await listArtifactJsonFiles(searchDir)
    if (jsonFiles.length === 0) {
      throw new Error(`No plugin artifacts or manifest.json found in sideload directory: ${target}`)
    }
    for (const jsonFile of jsonFiles) {
      const parsed = JSON.parse(await readFile(jsonFile, 'utf8')) as unknown
      if (isServerArtifactObject(parsed)) {
        results.push(buildServerReleaseBundle(parsed, jsonFile))
      }
    }
  }
  return dependencyOrder(
    results,
    item => item.release.componentId,
    item => (item.release.dependencies ?? []).filter(dep => !dep.host || dep.host === 'service').map(dep => dep.componentId),
  )
}
