// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { writeJsonAtomic } from './atomic-io.js'

export const dependencyRoots = {
  main: '.',
  registry: 'engineering/release/registry',
} as const

export interface PackageLockEntry {
  readonly name?: string
  readonly version?: string
  readonly resolved?: string
  readonly integrity?: string
  readonly dev?: boolean
  readonly optional?: boolean
  readonly license?: string
  readonly dependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly link?: boolean
}

export interface PackageLockDocument {
  readonly name?: string
  readonly version?: string
  readonly lockfileVersion?: number
  readonly packages?: Record<string, PackageLockEntry>
}

export interface CycloneDxHash {
  readonly alg: 'SHA-512' | 'SHA-384' | 'SHA-256' | 'SHA-1'
  readonly content: string
}

export interface CycloneDxComponent {
  readonly type: 'application' | 'library'
  readonly 'bom-ref': string
  readonly group?: string
  readonly name: string
  readonly version: string
  readonly scope?: 'required' | 'optional' | 'excluded'
  readonly purl: string
  readonly hashes?: readonly CycloneDxHash[]
  readonly licenses?: ReadonlyArray<{ readonly license: { readonly id: string } } | { readonly expression: string }>
  readonly externalReferences?: ReadonlyArray<{ readonly type: 'distribution'; readonly url: string }>
  readonly properties?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface CycloneDxDependency {
  readonly ref: string
  readonly dependsOn: readonly string[]
}

export interface CycloneDxBom {
  readonly bomFormat: 'CycloneDX'
  readonly specVersion: '1.5'
  readonly serialNumber: string
  readonly version: 1
  readonly metadata: {
    readonly timestamp: string
    readonly tools: {
      readonly components: ReadonlyArray<{
        readonly type: 'application'
        readonly name: string
        readonly version: string
      }>
    }
    readonly component: CycloneDxComponent
  }
  readonly components: readonly CycloneDxComponent[]
  readonly dependencies: readonly CycloneDxDependency[]
}

export interface SbomSummary {
  readonly schemaVersion: 1
  readonly bomFormat: 'CycloneDX'
  readonly specVersion: '1.5'
  readonly serialNumber: string
  readonly generatedAt: string
  readonly rootName: string
  readonly rootVersion: string
  readonly componentCount: number
  readonly prodComponentCount: number
  readonly devComponentCount: number
  readonly omitDev: boolean
  readonly lockfileSha256: string
  readonly sbomSha256: string
  readonly outputPath?: string
}

export interface SbomGenerationOptions {
  readonly omitDev?: boolean
  readonly timestamp?: string
  readonly lockfileRaw?: string
}

function deterministicUuidFromSha256(hex: string): string {
  const bytes = Buffer.from(hex.slice(0, 32), 'hex')
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const formatted = bytes.toString('hex')
  return `${formatted.slice(0, 8)}-${formatted.slice(8, 12)}-${formatted.slice(12, 16)}-${formatted.slice(16, 20)}-${formatted.slice(20, 32)}`
}

function extractPackageName(pkgPath: string, entry: PackageLockEntry): string | undefined {
  if (typeof entry.name === 'string' && entry.name.trim()) return entry.name.trim()
  const marker = 'node_modules/'
  const idx = pkgPath.lastIndexOf(marker)
  if (idx === -1) return undefined
  const extracted = pkgPath.slice(idx + marker.length)
  return extracted || undefined
}

function splitPackageName(fullName: string): { group?: string; name: string } {
  if (fullName.startsWith('@') && fullName.includes('/')) {
    const slash = fullName.indexOf('/')
    return { group: fullName.slice(0, slash), name: fullName.slice(slash + 1) }
  }
  return { name: fullName }
}

function buildNpmPurl(fullName: string, version: string): string {
  const { group, name } = splitPackageName(fullName)
  const encodedVersion = encodeURIComponent(version)
  if (group) {
    return `pkg:npm/${encodeURIComponent(group)}/${encodeURIComponent(name)}@${encodedVersion}`
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodedVersion}`
}

function parseIntegrityHashes(integrity?: string): CycloneDxHash[] {
  if (typeof integrity !== 'string' || !integrity.trim()) return []
  const hashes: CycloneDxHash[] = []
  for (const token of integrity.trim().split(/\s+/)) {
    const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(token)
    if (!match) continue
    const algMap: Record<string, CycloneDxHash['alg']> = {
      sha512: 'SHA-512',
      sha384: 'SHA-384',
      sha256: 'SHA-256',
      sha1: 'SHA-1',
    }
    const hex = Buffer.from(match[2]!, 'base64').toString('hex')
    hashes.push({ alg: algMap[match[1]!]!, content: hex })
  }
  return hashes
}

function resolveDependencyPath(
  packages: Record<string, PackageLockEntry>,
  ownerPath: string,
  depName: string,
): string | undefined {
  let cursor = ownerPath
  while (true) {
    const candidate = cursor ? `${cursor}/node_modules/${depName}` : `node_modules/${depName}`
    if (Object.hasOwn(packages, candidate)) return candidate
    if (!cursor) return undefined
    const parentIdx = cursor.lastIndexOf('/node_modules/')
    if (parentIdx === -1) {
      cursor = ''
    } else {
      cursor = cursor.slice(0, parentIdx)
    }
  }
}

function licenseFields(value: string | undefined): Pick<CycloneDxComponent, 'licenses'> {
  const license = typeof value === 'string' ? value.trim() : ''
  if (!license) return {}
  return { licenses: [/[\s()+]/.test(license) ? { expression: license } : { license: { id: license } }] }
}

export function generateCycloneDxSbom(
  lockfile: PackageLockDocument,
  options?: SbomGenerationOptions,
): { bom: CycloneDxBom; summary: SbomSummary } {
  if (!lockfile || typeof lockfile !== 'object' || Array.isArray(lockfile)) {
    throw new Error('Invalid package-lock.json: expected JSON object')
  }
  if (typeof lockfile.lockfileVersion !== 'number' || lockfile.lockfileVersion < 2) {
    throw new Error(`Unsupported package-lock.json lockfileVersion: ${String(lockfile.lockfileVersion)}`)
  }
  if (!lockfile.packages || typeof lockfile.packages !== 'object' || Array.isArray(lockfile.packages)) {
    throw new Error('Invalid package-lock.json: packages map is required')
  }

  const omitDev = options?.omitDev === true
  const packages = lockfile.packages
  const rootEntry = packages[''] ?? {}
  const rootName = (rootEntry.name ?? lockfile.name ?? '').trim()
  const rootVersion = (rootEntry.version ?? lockfile.version ?? '').trim()
  if (!rootName || !rootVersion) {
    throw new Error('Invalid package-lock.json: root package name and version are required')
  }

  const lockfileRaw = options?.lockfileRaw ?? JSON.stringify(lockfile)
  const lockfileSha256 = createHash('sha256').update(lockfileRaw).digest('hex')
  const timestamp = options?.timestamp ?? new Date().toISOString()
  const serialNumber = `urn:uuid:${deterministicUuidFromSha256(lockfileSha256)}`
  const rootPurl = buildNpmPurl(rootName, rootVersion)
  const rootSplit = splitPackageName(rootName)
  const rootComponent: CycloneDxComponent = {
    type: 'application',
    'bom-ref': rootPurl,
    ...(rootSplit.group ? { group: rootSplit.group } : {}),
    name: rootSplit.name,
    version: rootVersion,
    purl: rootPurl,
    ...licenseFields(rootEntry.license),
  }

  const componentByRef = new Map<string, CycloneDxComponent>()
  const devFlagByRef = new Map<string, boolean>()
  const refByPkgPath = new Map<string, string>()
  refByPkgPath.set('', rootPurl)

  const sortedPaths = Object.keys(packages).filter(key => key !== '').sort()
  for (const pkgPath of sortedPaths) {
    const entry = packages[pkgPath]!
    if (!entry || typeof entry !== 'object' || entry.link === true) continue
    if (omitDev && entry.dev === true) continue
    const fullName = extractPackageName(pkgPath, entry)
    const version = typeof entry.version === 'string' ? entry.version.trim() : ''
    if (!fullName || !version) continue

    const purl = buildNpmPurl(fullName, version)
    refByPkgPath.set(pkgPath, purl)

    const existingDev = devFlagByRef.get(purl)
    const isDev = entry.dev === true
    devFlagByRef.set(purl, existingDev === undefined ? isDev : existingDev && isDev)

    if (componentByRef.has(purl)) continue
    const split = splitPackageName(fullName)
    const hashes = parseIntegrityHashes(entry.integrity)
    const resolvedUrl = typeof entry.resolved === 'string' && /^https?:\/\//.test(entry.resolved) ? new URL(entry.resolved) : undefined
    if (resolvedUrl && (resolvedUrl.username || resolvedUrl.password || resolvedUrl.search || resolvedUrl.hash)) {
      throw new Error(`Distribution URL contains private or non-canonical fields: ${pkgPath}`)
    }
    const component: CycloneDxComponent = {
      type: 'library',
      'bom-ref': purl,
      ...(split.group ? { group: split.group } : {}),
      name: split.name,
      version,
      scope: entry.optional === true ? 'optional' : 'required',
      purl,
      ...(hashes.length ? { hashes } : {}),
      ...licenseFields(entry.license),
      ...(resolvedUrl ? { externalReferences: [{ type: 'distribution', url: resolvedUrl.href }] } : {}),
      properties: [{ name: 'icode:npm:dev', value: String(isDev) }],
    }
    componentByRef.set(purl, component)
  }

  for (const path of sortedPaths) {
    const entry = packages[path]!
    if (entry.link !== true || !entry.resolved || (omitDev && entry.dev)) continue
    const ref = refByPkgPath.get(entry.resolved)
    if (ref) refByPkgPath.set(path, ref)
  }

  const components = [...componentByRef.values()]
    .map(component => ({
      ...component,
      properties: [{ name: 'icode:npm:dev', value: String(devFlagByRef.get(component['bom-ref']) === true) }],
    }))
    .sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']))

  const depsByRef = new Map<string, Set<string>>()
  depsByRef.set(rootPurl, new Set())
  for (const comp of components) {
    depsByRef.set(comp['bom-ref'], new Set())
  }

  const allPaths = ['', ...sortedPaths]
  for (const ownerPath of allPaths) {
    const ownerRef = refByPkgPath.get(ownerPath)
    if (!ownerRef) continue
    const entry = packages[ownerPath]
    if (!entry || entry.link) continue
    if (ownerPath && !ownerPath.includes('node_modules/')) depsByRef.get(rootPurl)!.add(ownerRef)
    const depMap: Record<string, string> = {
      ...(entry.dependencies ?? {}),
      ...(entry.optionalDependencies ?? {}),
      ...(entry.peerDependencies ?? {}),
      ...(ownerPath === '' && !omitDev ? (entry.devDependencies ?? {}) : {}),
    }
    const targetSet = depsByRef.get(ownerRef)
    if (!targetSet) continue
    for (const depName of Object.keys(depMap)) {
      const resolvedPath = resolveDependencyPath(packages, ownerPath, depName)
      if (!resolvedPath) continue
      const depRef = refByPkgPath.get(resolvedPath)
      if (depRef && depRef !== ownerRef) {
        targetSet.add(depRef)
      }
    }
  }

  const dependencies: CycloneDxDependency[] = [...depsByRef.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ref, set]) => ({ ref, dependsOn: [...set].sort() }))

  const bom: CycloneDxBom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber,
    version: 1,
    metadata: {
      timestamp,
      tools: {
        components: [
          {
            type: 'application',
            name: 'icode-teams-sbom-generator',
            version: '1.0.0',
          },
        ],
      },
      component: rootComponent,
    },
    components,
    dependencies,
  }

  const serialized = `${JSON.stringify(bom, null, 2)}\n`
  const sbomSha256 = createHash('sha256').update(serialized).digest('hex')
  let devComponentCount = 0
  for (const comp of components) {
    if (devFlagByRef.get(comp['bom-ref']) === true) devComponentCount += 1
  }
  const prodComponentCount = components.length - devComponentCount

  const summary: SbomSummary = {
    schemaVersion: 1,
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber,
    generatedAt: timestamp,
    rootName,
    rootVersion,
    componentCount: components.length,
    prodComponentCount,
    devComponentCount,
    omitDev,
    lockfileSha256,
    sbomSha256,
  }

  return { bom, summary }
}

export async function generateSbomFromLockfile(
  lockfilePath: string,
  options?: Omit<SbomGenerationOptions, 'lockfileRaw'>,
): Promise<{ bom: CycloneDxBom; summary: SbomSummary }> {
  const raw = await readFile(lockfilePath, 'utf8')
  const parsed = JSON.parse(raw) as PackageLockDocument
  return generateCycloneDxSbom(parsed, { ...options, lockfileRaw: raw })
}

export async function runSbomCli(argv: string[]): Promise<SbomSummary | SbomSummary[]> {
  const { values } = parseArgs({
    args: argv,
    options: {
      lockfile: { type: 'string' },
      'all-locks': { type: 'string' },
      output: { type: 'string' },
      'summary-output': { type: 'string' },
      'omit-dev': { type: 'boolean' },
      timestamp: { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  if (values['all-locks'] !== undefined) {
    if (!values['all-locks'] || values.lockfile || values.output || values['summary-output']) {
      throw new Error('--all-locks requires a directory and cannot be combined with single-file options')
    }
    const bundle = resolve(values['all-locks'])
    const summaries: SbomSummary[] = []
    for (const [name, dir] of Object.entries(dependencyRoots)) {
      const { bom, summary } = await generateSbomFromLockfile(resolve(dir, 'package-lock.json'), {
        omitDev: values['omit-dev'] === true, timestamp: values.timestamp,
      })
      if (!summary.componentCount) throw new Error(`Empty SBOM: ${name}`)
      const outputPath = resolve(bundle, `${name}.cdx.json`)
      await writeJsonAtomic(outputPath, bom)
      summaries.push({ ...summary, outputPath })
    }
    await writeJsonAtomic(resolve(bundle, 'index.json'), summaries)
    if (values.json) console.log(JSON.stringify(summaries, null, 2))
    else for (const item of summaries) console.log(`[sbom] ${item.rootName} components=${item.componentCount} sha256=${item.sbomSha256}`)
    return summaries
  }
  const lockfilePath = resolve(values.lockfile ?? 'package-lock.json')
  const { bom, summary: baseSummary } = await generateSbomFromLockfile(lockfilePath, {
    omitDev: values['omit-dev'] === true,
    timestamp: values.timestamp,
  })
  const outputPath = values.output ? resolve(values.output) : undefined
  if (outputPath) {
    await writeJsonAtomic(outputPath, bom)
  }
  const summary: SbomSummary = {
    ...baseSummary,
    ...(outputPath ? { outputPath } : {}),
  }
  if (values['summary-output']) {
    await writeJsonAtomic(resolve(values['summary-output']), summary)
  }
  if (values.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log(
      `[sbom] format=${summary.bomFormat}/${summary.specVersion} components=${summary.componentCount} (prod=${summary.prodComponentCount}, dev=${summary.devComponentCount}) sha256=${summary.sbomSha256}`,
    )
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSbomCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  })
}
