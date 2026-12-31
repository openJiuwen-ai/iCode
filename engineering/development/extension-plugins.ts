// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type {
  BundleArtifact,
  ComponentDependency,
  FeatureBundleManifest,
  HostIdentityDeclaration,
  PluginScope,
  RemoteDelegationDeclaration,
} from '../../framework/shared/plugin-contracts/declarations.js'
import {
  checkedDependencyDeclarations,
  checkedHostIdentity,
  checkedHostOnlyActions,
  checkedRemoteDelegation,
  checkPluginScope,
} from '../../framework/shared/plugin-validation/declarations.js'
import { dependencyOrder } from '../../framework/shared/plugin-validation/dependency-order.js'
import { derivePluginHostContracts } from '../release/contracts/client-host-contracts.js'
import type { ReleaseManifest } from '../release/contracts/releases.js'
import { sha256 } from '../release/src/releases.js'
import { pluginPackInput, type PluginPackInput } from '../release/build/plugin.js'

const COMPONENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const ARTIFACT_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CLIENT_HOST_APIS = new Set(['2', '3', '4', '5', '6'])
const SERVER_HOST_APIS = new Set(['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'])

export interface DevCliOptions {
  extensionsDir?: string
  buildExtensions: boolean
}

export interface ServerPluginArtifact {
  componentId: string
  featureId: string
  version: string
  hostApi: string
  entry: string
  contract: string
  pluginScope?: PluginScope
  sourceKind?: 'teams' | 'third-party'
  startup?: 'required' | 'optional'
  runtimePlatform?: string
  uiApi?: string
  dependencies?: ComponentDependency[]
  tools?: ReleaseManifest['tools']
  hostOnlyActions?: string[]
  hostIdentity?: HostIdentityDeclaration
  remoteDelegation?: RemoteDelegationDeclaration
  files: Record<string, string>
  [key: string]: unknown
}

export interface ValidatedClientArtifact {
  role: 'client'
  componentId: string
  version: string
  file: string
  dependencies: ComponentDependency[]
  artifact: BundleArtifact
}

export interface ValidatedServerArtifact {
  role: 'server'
  componentId: string
  version: string
  file: string
  dependencies: ComponentDependency[]
  artifact: ServerPluginArtifact
}

export type ValidatedPluginArtifact = ValidatedClientArtifact | ValidatedServerArtifact

export type DevPluginCliInput =
  | { mode: 'pack'; once: boolean; input: PluginPackInput }
  | { mode: 'artifact'; once: boolean; artifactPath: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validateArtifactFiles(
  files: unknown,
  filePath: string,
  disallowManifestFile: boolean,
): Record<string, string> {
  if (!isPlainObject(files)) {
    throw new Error(`Plugin artifact ${filePath} must contain a files object`)
  }
  for (const [name, content] of Object.entries(files)) {
    if (
      !ARTIFACT_FILE_PATTERN.test(name)
      || name.includes('..')
      || (disallowManifestFile && name === 'manifest.json')
      || typeof content !== 'string'
    ) {
      throw new Error(`Plugin artifact ${filePath} has invalid file entry: ${name}`)
    }
  }
  return files as Record<string, string>
}

export function parseDevArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DevCliOptions {
  let cliExtensionsDir: string | undefined
  let cliNoBuild = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--extensions') {
      if (cliExtensionsDir !== undefined) {
        throw new Error('--extensions cannot be specified more than once')
      }
      const next = argv[index + 1]
      if (!next || next.startsWith('--') || !next.trim()) {
        throw new Error('--extensions requires a directory path')
      }
      cliExtensionsDir = next.trim()
      index++
      continue
    }
    if (arg.startsWith('--extensions=')) {
      if (cliExtensionsDir !== undefined) {
        throw new Error('--extensions cannot be specified more than once')
      }
      const value = arg.slice('--extensions='.length).trim()
      if (!value) {
        throw new Error('--extensions requires a directory path')
      }
      cliExtensionsDir = value
      continue
    }
    if (arg === '--no-build-extensions') {
      if (cliNoBuild) {
        throw new Error('--no-build-extensions cannot be specified more than once')
      }
      cliNoBuild = true
      continue
    }
    throw new Error(`Unknown dev option: ${arg}`)
  }

  const rawEnvDir = env.ICODE_DEV_EXTENSIONS_DIR?.trim()
  const rawExtensionsDir = cliExtensionsDir ?? (rawEnvDir || undefined)
  let buildExtensions = !cliNoBuild
  const rawEnvNoBuild = env.ICODE_DEV_NO_BUILD_EXTENSIONS?.trim()
  if (rawEnvNoBuild !== undefined && rawEnvNoBuild !== '') {
    if (rawEnvNoBuild === '1') {
      buildExtensions = false
    } else if (rawEnvNoBuild !== '0') {
      throw new Error(`Invalid ICODE_DEV_NO_BUILD_EXTENSIONS value: ${env.ICODE_DEV_NO_BUILD_EXTENSIONS} (expected 0 or 1)`)
    }
  }
  if (!buildExtensions && !rawExtensionsDir) {
    throw new Error('--no-build-extensions requires --extensions <dir> or ICODE_DEV_EXTENSIONS_DIR')
  }
  return {
    ...(rawExtensionsDir ? { extensionsDir: resolve(rawExtensionsDir) } : {}),
    buildExtensions,
  }
}

export function parseDevPluginArgs(argv: readonly string[]): DevPluginCliInput {
  const usage = 'usage: npm run dev:plugin -- (--plugin PACK_MODULE --export FUNCTION | --artifact ARTIFACT_JSON) [--once]'
  let once = false
  const rest: string[] = []
  for (const arg of argv) {
    if (arg === '--once') {
      if (once) throw new Error(usage)
      once = true
    } else {
      rest.push(arg)
    }
  }
  const hasArtifact = rest.some(arg => arg === '--artifact' || arg.startsWith('--artifact='))
  if (hasArtifact) {
    let artifactValue: string | undefined
    if (rest.length === 1 && rest[0]!.startsWith('--artifact=')) {
      artifactValue = rest[0]!.slice('--artifact='.length).trim()
    } else if (rest.length === 2 && rest[0] === '--artifact' && !rest[1]!.startsWith('--')) {
      artifactValue = rest[1]!.trim()
    } else {
      throw new Error(usage)
    }
    if (!artifactValue) throw new Error(usage)
    return { mode: 'artifact', once, artifactPath: resolve(artifactValue) }
  }
  if (rest.length !== 4 || rest.some((arg, index) => index % 2 === 0 && !['--plugin', '--export'].includes(arg))) {
    throw new Error(usage)
  }
  return { mode: 'pack', once, input: pluginPackInput(rest) }
}

export async function assertExtensionsDirectory(extensionsDir: string): Promise<string> {
  const resolved = resolve(extensionsDir)
  let info
  try {
    info = await stat(resolved)
  } catch (error) {
    throw new Error(`Extensions directory does not exist or cannot be accessed: ${resolved}`, { cause: error })
  }
  if (!info.isDirectory()) {
    throw new Error(`Extensions path is not a directory: ${resolved}`)
  }
  return resolved
}

export async function buildExtensionPlugins(
  extensionsDir: string,
  options: { devTag?: string } = {},
): Promise<void> {
  const resolved = await assertExtensionsDirectory(extensionsDir)
  const packageJsonPath = join(resolved, 'package.json')
  let pkg: unknown
  try {
    pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
  } catch (error) {
    throw new Error(`Extensions repository is missing a valid package.json: ${packageJsonPath}`, { cause: error })
  }
  if (!isPlainObject(pkg) || !isPlainObject(pkg.scripts) || typeof pkg.scripts.package !== 'string' || !pkg.scripts.package.trim()) {
    throw new Error(`Extensions repository package.json must define a "package" script: ${packageJsonPath}`)
  }
  const npmCommand = process.platform === 'win32'
    ? [process.execPath, join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : ['npm']
  await new Promise<void>((resolveBuild, rejectBuild) => {
    const child = spawn(npmCommand[0]!, [...npmCommand.slice(1), 'run', 'package'], {
      cwd: resolved,
      env: {
        ...process.env,
        ...(options.devTag ? { ICODE_DEV_SOURCE_TAG: options.devTag } : {}),
      },
      stdio: 'inherit',
    })
    child.once('error', error => {
      rejectBuild(new Error(`Failed to start extension package build in ${resolved}: ${error.message}`, { cause: error }))
    })
    child.once('exit', (code, signal) => {
      if (code === 0 && signal === null) {
        resolveBuild()
        return
      }
      rejectBuild(new Error(`Extension package build failed in ${resolved} (${signal ? `signal ${signal}` : `exit code ${String(code)}`})`))
    })
  })
}

export function parsePluginArtifact(rawText: string, filePath: string): ValidatedPluginArtifact {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(`Invalid JSON in plugin artifact ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Plugin artifact ${filePath} must be a JSON object`)
  }
  if (parsed.manifest !== undefined) {
    if (!isPlainObject(parsed.manifest)) {
      throw new Error(`Client plugin artifact ${filePath} must contain a manifest object`)
    }
    const manifest = parsed.manifest as unknown as FeatureBundleManifest
    const files = validateArtifactFiles(parsed.files, filePath, true)
    if (typeof manifest.id !== 'string' || !COMPONENT_ID_PATTERN.test(manifest.id)) {
      throw new Error(`Client plugin artifact ${filePath} has invalid manifest.id`)
    }
    if (typeof manifest.version !== 'string' || !SEMVER_PATTERN.test(manifest.version)) {
      throw new Error(`Client plugin artifact ${filePath} has invalid manifest.version`)
    }
    if (typeof manifest.hostApi !== 'string' || !CLIENT_HOST_APIS.has(manifest.hostApi)) {
      throw new Error(`Client plugin artifact ${filePath} has unsupported manifest.hostApi: ${String(manifest.hostApi)}`)
    }
    if (typeof manifest.business !== 'string' || !Object.hasOwn(files, manifest.business)) {
      throw new Error(`Client plugin artifact ${filePath} is missing business entry in files`)
    }
    if (typeof manifest.contract !== 'string' || !Object.hasOwn(files, manifest.contract)) {
      throw new Error(`Client plugin artifact ${filePath} is missing contract entry in files`)
    }
    if (manifest.ui !== undefined && (typeof manifest.ui !== 'string' || !Object.hasOwn(files, manifest.ui))) {
      throw new Error(`Client plugin artifact ${filePath} is missing declared ui entry in files`)
    }
    if (manifest.assets !== undefined) {
      if (!Array.isArray(manifest.assets) || manifest.assets.some(asset => typeof asset !== 'string' || !Object.hasOwn(files, asset))) {
        throw new Error(`Client plugin artifact ${filePath} has missing or invalid declared assets in files`)
      }
    }
    if (manifest.sourceKind !== undefined && manifest.sourceKind !== 'teams' && manifest.sourceKind !== 'third-party') {
      throw new Error(`Client plugin artifact ${filePath} has invalid manifest.sourceKind: ${String(manifest.sourceKind)}`)
    }
    if (manifest.hostApi === '6' && manifest.sourceKind === undefined) {
      throw new Error(`Client plugin artifact ${filePath} with hostApi 6 requires manifest.sourceKind`)
    }
    checkPluginScope(manifest.pluginScope)
    const dependencies = checkedDependencyDeclarations(manifest.dependencies, manifest.id)
    return {
      role: 'client',
      componentId: manifest.id,
      version: manifest.version,
      file: filePath,
      dependencies,
      artifact: parsed as unknown as BundleArtifact,
    }
  }

  const files = validateArtifactFiles(parsed.files, filePath, false)
  const server = parsed as unknown as ServerPluginArtifact
  if (typeof server.componentId !== 'string' || !COMPONENT_ID_PATTERN.test(server.componentId)) {
    throw new Error(`Server plugin artifact ${filePath} has invalid componentId`)
  }
  if (typeof server.featureId !== 'string' || !COMPONENT_ID_PATTERN.test(server.featureId)) {
    throw new Error(`Server plugin artifact ${filePath} has invalid featureId`)
  }
  if (typeof server.version !== 'string' || !SEMVER_PATTERN.test(server.version)) {
    throw new Error(`Server plugin artifact ${filePath} has invalid version`)
  }
  if (typeof server.hostApi !== 'string' || !SERVER_HOST_APIS.has(server.hostApi)) {
    throw new Error(`Server plugin artifact ${filePath} has unsupported hostApi: ${String(server.hostApi)}`)
  }
  if (typeof server.entry !== 'string' || !Object.hasOwn(files, server.entry)) {
    throw new Error(`Server plugin artifact ${filePath} is missing entry in files`)
  }
  if (typeof server.contract !== 'string' || !Object.hasOwn(files, server.contract)) {
    throw new Error(`Server plugin artifact ${filePath} is missing contract in files`)
  }
  if (server.sourceKind !== undefined && server.sourceKind !== 'teams' && server.sourceKind !== 'third-party') {
    throw new Error(`Server plugin artifact ${filePath} has invalid sourceKind: ${String(server.sourceKind)}`)
  }
  checkPluginScope(server.pluginScope)
  const dependencies = checkedDependencyDeclarations(server.dependencies, server.componentId)
  return {
    role: 'server',
    componentId: server.componentId,
    version: server.version,
    file: filePath,
    dependencies,
    artifact: server,
  }
}

export function buildServerReleaseManifest(
  artifact: ServerPluginArtifact,
  bytes: Buffer,
  publisher = 'local-development',
): ReleaseManifest {
  const hostOnlyActions = checkedHostOnlyActions(artifact.hostOnlyActions)
  const hostIdentity = checkedHostIdentity(artifact.hostIdentity, {
    sourceKind: artifact.sourceKind,
    pluginScope: artifact.pluginScope,
    hostOnlyActions,
  })
  const remoteDelegation = checkedRemoteDelegation(artifact.remoteDelegation, {
    sourceKind: artifact.sourceKind,
    pluginScope: artifact.pluginScope,
  })
  const hostContracts = derivePluginHostContracts({ hostIdentity, remoteDelegation })
  return {
    componentId: artifact.componentId,
    version: artifact.version,
    type: 'feature',
    artifact: 'artifact.json',
    sha256: sha256(bytes),
    publisher,
    hostApi: artifact.hostApi,
    ...(artifact.dependencies ? { dependencies: artifact.dependencies } : {}),
    ...(artifact.sourceKind !== undefined ? { sourceKind: artifact.sourceKind } : {}),
    ...(artifact.startup !== undefined ? { startup: artifact.startup } : {}),
    ...(artifact.runtimePlatform !== undefined ? { runtimePlatform: artifact.runtimePlatform } : {}),
    ...(artifact.uiApi !== undefined ? { uiApi: artifact.uiApi } : {}),
    ...(artifact.tools !== undefined ? { tools: artifact.tools } : {}),
    ...(hostContracts !== undefined ? { hostContracts } : {}),
  }
}

export async function discoverExtensionArtifacts(
  extensionsDir: string,
  options: { existingComponentIds?: ReadonlySet<string> } = {},
): Promise<{ server: ValidatedServerArtifact[]; client: ValidatedClientArtifact[] }> {
  const resolved = await assertExtensionsDirectory(extensionsDir)
  const distDir = join(resolved, 'dist')
  let distInfo
  try {
    distInfo = await stat(distDir)
  } catch (error) {
    throw new Error(`Extension dist directory does not exist or cannot be accessed: ${distDir}`, { cause: error })
  }
  if (!distInfo.isDirectory()) {
    throw new Error(`Extension dist path is not a directory: ${distDir}`)
  }
  const entries = (await readdir(distDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => join(distDir, entry.name))
    .sort((left, right) => left.localeCompare(right))
  if (entries.length === 0) {
    throw new Error(`No extension plugin artifacts (*.json) found in ${distDir}`)
  }

  const server: ValidatedServerArtifact[] = []
  const client: ValidatedClientArtifact[] = []
  const seen = new Set<string>()
  for (const filePath of entries) {
    const parsed = parsePluginArtifact(await readFile(filePath, 'utf8'), filePath)
    if (seen.has(parsed.componentId)) {
      throw new Error(`Duplicate extension componentId: ${parsed.componentId}`)
    }
    if (options.existingComponentIds?.has(parsed.componentId)) {
      throw new Error(`Extension componentId collides with built-in plugin: ${parsed.componentId}`)
    }
    seen.add(parsed.componentId)
    if (parsed.role === 'server') server.push(parsed)
    else client.push(parsed)
  }

  return {
    server: dependencyOrder(
      server,
      item => item.componentId,
      item => item.dependencies.filter(dep => !dep.host || dep.host === 'service').map(dep => dep.componentId),
    ),
    client: dependencyOrder(
      client,
      item => item.componentId,
      item => item.dependencies.filter(dep => !dep.host || dep.host === 'core').map(dep => dep.componentId),
    ),
  }
}

export async function stageExtensionPlugins(
  extensionsDir: string,
  stagingDir: string,
  options: {
    build?: boolean
    devTag?: string
    existingComponentIds?: ReadonlySet<string>
  } = {},
): Promise<{ server: string[]; client: string[] }> {
  const resolved = await assertExtensionsDirectory(extensionsDir)
  if (options.build !== false) {
    await buildExtensionPlugins(resolved, { devTag: options.devTag })
  }
  const discovered = await discoverExtensionArtifacts(resolved, {
    existingComponentIds: options.existingComponentIds,
  })
  const resolvedStagingDir = resolve(stagingDir)
  await mkdir(resolvedStagingDir, { recursive: true })
  const stageList = async (items: readonly ValidatedPluginArtifact[]): Promise<string[]> => {
    const paths: string[] = []
    for (const item of items) {
      const target = join(resolvedStagingDir, `${item.componentId}.json`)
      await copyFile(item.file, target)
      paths.push(target)
    }
    return paths
  }
  return {
    server: await stageList(discovered.server),
    client: await stageList(discovered.client),
  }
}
