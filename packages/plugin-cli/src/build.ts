// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { validatePluginArtifact } from '../../../engineering/release/build/plugin.js'
import { findPluginInput, firstExistingPluginInput } from '../../../framework/shared/plugin-sideload/input-path.js'

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const UI_PEER_EXTERNALS = [
  'react',
  'react/*',
  'react-dom',
  'react-dom/*',
  'antd',
  'antd/*',
  '@ant-design/icons',
  '@ant-design/icons/*',
]

export interface BuildPluginOptions {
  pluginDir: string
  manifestFile?: string
  outDir?: string
  version?: string
  role?: 'client' | 'server' | 'all'
  sourceKind?: 'teams' | 'third-party'
  externalPeerDeps?: boolean
}

export interface BuiltPluginArtifact {
  role: 'client' | 'server'
  componentId: string
  version: string
  file: string
  artifact: Record<string, unknown>
}

interface RawPluginManifest {
  build?: {
    clientEntry?: string
    uiEntry?: string
    serviceEntry?: string
    contractEntry?: string
  }
  client?: Record<string, unknown>
  service?: Record<string, unknown>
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

async function bundleEntry(params: {
  entryPath: string
  platform: 'node' | 'browser'
  version: string
  external?: string[]
  banner?: string
}): Promise<string> {
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [params.entryPath],
    bundle: true,
    format: 'esm',
    platform: params.platform,
    target: params.platform === 'node' ? 'node22' : 'es2023',
    jsx: 'automatic',
    minify: true,
    keepNames: params.platform === 'node',
    ...(params.platform === 'browser' ? { legalComments: 'eof' as const } : {}),
    write: false,
    define: {
      BUNDLE_VERSION: JSON.stringify(params.version),
      'process.env.NODE_ENV': '"production"',
    },
    ...(params.external?.length ? { external: params.external } : {}),
    ...(params.banner ? { banner: { js: params.banner } } : {}),
    logLevel: 'silent',
  })
  const output = result.outputFiles[0]
  if (!output) {
    throw new Error(`esbuild produced no output for ${params.entryPath}`)
  }
  return output.text
}

function shouldExternalizeUiPeers(explicit: boolean | undefined): boolean {
  return explicit === true
}

async function buildSingleRole(
  pluginDir: string,
  manifest: RawPluginManifest,
  role: 'client' | 'service',
  options: BuildPluginOptions,
): Promise<BuiltPluginArtifact> {
  const rawDescriptor = manifest[role]
  if (!rawDescriptor || typeof rawDescriptor !== 'object' || Array.isArray(rawDescriptor)) {
    throw new Error(`manifest.json does not declare a ${role} block`)
  }
  const descriptor: Record<string, unknown> = { ...rawDescriptor }
  const version = options.version ?? (typeof descriptor.version === 'string' ? descriptor.version : undefined)
  if (!version || !SEMVER.test(version)) {
    throw new Error(`Expected semver version for ${role}, got: ${String(version)}`)
  }
  descriptor.version = version

  const componentId = role === 'client' ? descriptor.id : descriptor.componentId
  if (typeof componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId)) {
    throw new Error(`${role} manifest requires a valid component identifier`)
  }
  const pluginScope = descriptor.pluginScope as { id?: string } | undefined
  const pluginId = typeof pluginScope?.id === 'string' ? pluginScope.id : componentId
  const serviceComponentId = typeof manifest.service?.componentId === 'string' ? manifest.service.componentId : null
  const databaseSchema = typeof (descriptor.database as { schema?: unknown } | undefined)?.schema === 'string'
    ? (descriptor.database as { schema: string }).schema
    : null
  const header = metadataHeader({ version, componentId, pluginId, serviceComponentId, databaseSchema })

  const entryOutputName = role === 'client' ? descriptor.business : descriptor.entry
  if (typeof entryOutputName !== 'string' || !entryOutputName) {
    throw new Error(`${role} manifest requires ${role === 'client' ? 'business' : 'entry'} filename`)
  }
  const contractOutputName = descriptor.contract
  if (typeof contractOutputName !== 'string' || !contractOutputName) {
    throw new Error(`${role} manifest requires contract filename`)
  }

  const entrySourcePath = await firstExistingPluginInput(
    pluginDir,
    role === 'client'
      ? [
        manifest.build?.clientEntry,
        entryOutputName,
        'src/client/index.ts',
        'src/client/index.tsx',
        'src/client/index.js',
        'client.ts',
      ]
      : [
        manifest.build?.serviceEntry,
        entryOutputName,
        'src/service/index.ts',
        'src/service/index.js',
        'service.ts',
      ],
  )
  if (!entrySourcePath) {
    throw new Error(`Unable to locate ${role} entry file in ${pluginDir}`)
  }

  const files: Record<string, string> = {}
  const entryRawSource = await readFile(entrySourcePath, 'utf8')
  if (isPlainPreauthoredJs(entrySourcePath, entryRawSource)) {
    files[entryOutputName] = header + entryRawSource
  } else {
    files[entryOutputName] = await bundleEntry({
      entryPath: entrySourcePath,
      platform: 'node',
      version,
    })
  }

  const contractSourcePath = await firstExistingPluginInput(pluginDir, [
    manifest.build?.contractEntry,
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
      files[contractOutputName] = await bundleEntry({
        entryPath: contractSourcePath,
        platform: 'node',
        version,
      })
    }
  } else {
    files[contractOutputName] = header
  }

  if (role === 'client' && (typeof descriptor.ui === 'string' || manifest.build?.uiEntry)) {
    const uiOutputName = typeof descriptor.ui === 'string' ? descriptor.ui : 'ui.js'
    descriptor.ui = uiOutputName
    const uiSourcePath = await firstExistingPluginInput(pluginDir, [
      manifest.build?.uiEntry,
      uiOutputName,
      'src/client/ui/index.tsx',
      'src/client/ui/index.ts',
      'src/client/ui/index.jsx',
      'src/client/ui/index.js',
      'ui.tsx',
      'ui.jsx',
    ])
    if (!uiSourcePath) {
      throw new Error(`Unable to locate client UI entry file in ${pluginDir}`)
    }
    const externalizePeers = shouldExternalizeUiPeers(options.externalPeerDeps)
    const uiCode = await bundleEntry({
      entryPath: uiSourcePath,
      platform: 'browser',
      version,
      ...(externalizePeers ? { external: UI_PEER_EXTERNALS } : {}),
    })
    const hasVersionExport = /\bexport\s+(?:const|let|var)\s+version\b|\bexport\s*\{[^}]*\b(?:as\s+)?version\b/.test(uiCode)
    files[uiOutputName] = hasVersionExport
      ? uiCode
      : `export const version = ${JSON.stringify(version)};\n${uiCode}`
  }

  const artifact = role === 'client' ? { manifest: descriptor, files } : { ...descriptor, files }
  const outDir = resolve(options.outDir ?? join(pluginDir, 'dist'))
  const outputPath = join(outDir, `${componentId}.json`)
  const serialized = JSON.stringify(artifact)
  await validatePluginArtifact(serialized, version, outputPath, async () => options.sourceKind ?? 'teams')

  await mkdir(outDir, { recursive: true })
  await writeFile(outputPath, serialized, { flush: true })

  return {
    role: role === 'client' ? 'client' : 'server',
    componentId,
    version,
    file: outputPath,
    artifact,
  }
}

export async function buildPlugin(options: BuildPluginOptions): Promise<BuiltPluginArtifact[]> {
  const pluginDir = resolve(options.pluginDir)
  const manifestPath = options.manifestFile ? resolve(options.manifestFile) : await findPluginInput(pluginDir, 'manifest.json')
  if (!manifestPath) throw new Error(`manifest.json not found in ${pluginDir}`)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as RawPluginManifest
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('manifest.json must be a JSON object')
  }
  const targetRole = options.role ?? 'all'
  const roles: Array<'client' | 'service'> = []
  if ((targetRole === 'all' || targetRole === 'client') && manifest.client !== undefined) {
    roles.push('client')
  }
  if ((targetRole === 'all' || targetRole === 'server') && manifest.service !== undefined) {
    roles.push('service')
  }
  if (roles.length === 0) {
    throw new Error(`No matching plugin role (${targetRole}) declared in ${manifestPath}`)
  }

  const built: BuiltPluginArtifact[] = []
  for (const role of roles) {
    built.push(await buildSingleRole(pluginDir, manifest, role, options))
  }
  return built
}

export async function runBuildCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      manifest: { type: 'string' },
      out: { type: 'string' },
      version: { type: 'string' },
      role: { type: 'string', default: 'all' },
      'source-kind': { type: 'string' },
      'external-peer-deps': { type: 'boolean' },
      'no-external-peer-deps': { type: 'boolean' },
    },
  })
  const manifestFile = values.manifest ? resolve(values.manifest) : undefined
  const pluginDir = positionals[0] ?? (manifestFile ? dirname(manifestFile) : '.')
  const role = values.role
  if (role !== 'client' && role !== 'server' && role !== 'all') {
    throw new Error(`invalid --role: ${String(role)}; expected client, server, or all`)
  }
  const sourceKind = values['source-kind']
  if (sourceKind !== undefined && sourceKind !== 'teams' && sourceKind !== 'third-party') {
    throw new Error(`invalid --source-kind: ${sourceKind}; expected 'teams' or 'third-party'`)
  }
  if (values['external-peer-deps'] && values['no-external-peer-deps']) {
    throw new Error('specify at most one of --external-peer-deps or --no-external-peer-deps')
  }
  const externalPeerDeps = values['external-peer-deps']
    ? true
    : values['no-external-peer-deps']
      ? false
      : undefined

  const artifacts = await buildPlugin({
    pluginDir,
    ...(manifestFile ? { manifestFile } : {}),
    ...(values.out ? { outDir: values.out } : {}),
    ...(values.version ? { version: values.version } : {}),
    role,
    ...(sourceKind ? { sourceKind } : {}),
    ...(externalPeerDeps !== undefined ? { externalPeerDeps } : {}),
  })
  console.log(JSON.stringify({
    ok: true,
    artifacts: artifacts.map(({ role: itemRole, componentId, version, file }) => ({
      role: itemRole,
      componentId,
      version,
      file,
    })),
  }))
  return 0
}
