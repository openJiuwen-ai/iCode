// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryImage } from '../../../../../../engineering/release/build/check-image.js'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertWithinRoot, createTarArchive, extractTarSafely } from '../../../../../../framework/shared/archive/safe-tar.js'

export type InfraImageRole = 'runtime' | 'registry' | 'postgres' | 'nginx'
export type InfraPlatform = 'linux-x64' | 'linux-arm64'

export interface InfraBundleImageEntry {
  role: InfraImageRole
  tag: string
  file: string
  sha256: string
  size: number
}

export interface InfraBundleFileEntry {
  sha256: string
  size: number
}

export interface InfraBundleManifest {
  schemaVersion: 1
  kind: 'infra-bundle'
  infraVersion: string
  createdAt: string
  platform: InfraPlatform
  bundledPostgres: boolean
  images: InfraBundleImageEntry[]
  files: Record<string, InfraBundleFileEntry>
}

export type DockerCommandRunner = (args: readonly string[], cwd?: string) => Promise<void>

export interface ExportInfraBundleOptions {
  infraVersion: string
  outputDir: string
  runtimeImage: string
  registryImage: string
  postgresImage?: string
  includePostgres?: boolean
  nginxImage?: string
  includeNginx?: boolean
  platform?: InfraPlatform
  sourceDir?: string
  createdAt?: string
  buildRegistryFrom?: string
  buildRuntimeFrom?: string
  runDocker?: DockerCommandRunner
}

export interface ExportInfraBundleResult {
  bundlePath: string
  checksumsPath: string
  bundleSha256: string
  bundleSize: number
  manifest: InfraBundleManifest
}

export interface VerifyInfraBundleOptions {
  bundlePath: string
  checksumsPath?: string
  extractDir?: string
  maxExtractedBytes?: number
}

export interface VerifyInfraBundleResult {
  bundlePath: string
  bundleSha256: string
  manifest: InfraBundleManifest
  extractedDir?: string
}

export const INFRA_BUNDLE_REQUIRED_FILES = [
  'compose.offline.yaml',
  'nginx.conf.template',
  'env.example',
  'bootstrap-offline-stack.sh',
] as const

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/
const IMAGE_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const SAFE_RELATIVE_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/
const VALID_ROLES = new Set<InfraImageRole>(['runtime', 'registry', 'postgres', 'nginx'])
const VALID_PLATFORMS = new Set<InfraPlatform>(['linux-x64', 'linux-arm64'])
const DEFAULT_MAX_EXTRACTED_BYTES = 8 * 1024 * 1024 * 1024
const DEFAULT_POSTGRES_IMAGE = 'postgres:16-alpine'
const DEFAULT_NGINX_IMAGE = 'nginx:1.27-alpine'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultPlatform(): InfraPlatform {
  if (process.arch === 'arm64') return 'linux-arm64'
  if (process.arch === 'x64') return 'linux-x64'
  throw new Error(`unsupported host architecture for infra bundle: ${process.arch}`)
}

function dockerPlatformFor(platform: InfraPlatform): string {
  return platform === 'linux-arm64' ? 'linux/arm64' : 'linux/amd64'
}

function assertSafeRelativeFile(filePath: string, label: string): void {
  if (!SAFE_RELATIVE_PATH_PATTERN.test(filePath) || filePath.includes('..') || filePath.includes('//') || filePath.startsWith('/')) {
    throw new Error(`${label} has unsafe path: ${filePath}`)
  }
}

async function atomicWriteFile(filePath: string, content: string | Buffer, mode: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${randomUUID()}`
  const handle = await open(tempPath, 'wx', mode)
  let primaryError: unknown
  try {
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, filePath)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) {
      await rm(tempPath, { force: true })
    }
  }
}

async function hashAndStatFile(filePath: string): Promise<{ sha256: string; size: number }> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`expected regular file: ${filePath}`)
  }
  const hash = createHash('sha256')
  let size = 0
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      hash.update(bytes)
    })
    stream.once('error', rejectHash)
    stream.once('end', resolveHash)
  })
  if (size !== info.size) {
    throw new Error(`file size changed while hashing: ${filePath}`)
  }
  return { sha256: hash.digest('hex'), size }
}

const defaultRunDocker: DockerCommandRunner = (args, cwd) => new Promise<void>((resolveRun, rejectRun) => {
  const child = spawn('docker', [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const stderrChunks: Buffer[] = []
  child.stderr.on('data', chunk => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  })
  child.once('error', rejectRun)
  child.once('exit', code => {
    if (code === 0) {
      resolveRun()
      return
    }
    const detail = Buffer.concat(stderrChunks).toString('utf8').trim()
    rejectRun(new Error(`docker ${args[0] ?? ''} exited with status ${code}${detail ? `: ${detail}` : ''}`))
  })
})

export function checkedInfraBundleManifest(value: unknown): InfraBundleManifest {
  if (!isPlainRecord(value)) {
    throw new Error('infra-manifest.json must be a JSON object')
  }
  if (value.schemaVersion !== 1 || value.kind !== 'infra-bundle') {
    throw new Error('invalid infra bundle manifest schemaVersion or kind')
  }
  if (typeof value.infraVersion !== 'string' || !VERSION_PATTERN.test(value.infraVersion)) {
    throw new Error(`invalid infraVersion in manifest: ${String(value.infraVersion)}`)
  }
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) {
    throw new Error(`invalid createdAt in manifest: ${String(value.createdAt)}`)
  }
  if (typeof value.platform !== 'string' || !VALID_PLATFORMS.has(value.platform as InfraPlatform)) {
    throw new Error(`invalid platform in manifest: ${String(value.platform)}`)
  }
  if (typeof value.bundledPostgres !== 'boolean') {
    throw new Error('bundledPostgres must be a boolean')
  }
  if (!Array.isArray(value.images) || value.images.length < 2) {
    throw new Error('infra bundle manifest images must include at least runtime and registry')
  }

  const seenRoles = new Set<InfraImageRole>()
  const seenFiles = new Set<string>()
  const images: InfraBundleImageEntry[] = []
  for (const item of value.images) {
    if (!isPlainRecord(item)) {
      throw new Error('infra bundle image entry must be an object')
    }
    if (typeof item.role !== 'string' || !VALID_ROLES.has(item.role as InfraImageRole)) {
      throw new Error(`invalid image role: ${String(item.role)}`)
    }
    const role = item.role as InfraImageRole
    if (seenRoles.has(role)) {
      throw new Error(`duplicate image role in manifest: ${role}`)
    }
    seenRoles.add(role)
    if (typeof item.tag !== 'string' || !IMAGE_TAG_PATTERN.test(item.tag)) {
      throw new Error(`invalid image tag for ${role}`)
    }
    if (typeof item.file !== 'string' || !item.file.startsWith('images/') || !item.file.endsWith('.tar')) {
      throw new Error(`invalid image file path for ${role}: ${String(item.file)}`)
    }
    assertSafeRelativeFile(item.file, `image ${role}`)
    if (seenFiles.has(item.file)) {
      throw new Error(`duplicate image file path in manifest: ${item.file}`)
    }
    seenFiles.add(item.file)
    if (typeof item.sha256 !== 'string' || !SHA256_PATTERN.test(item.sha256)) {
      throw new Error(`invalid sha256 for image ${role}`)
    }
    if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 1) {
      throw new Error(`invalid size for image ${role}`)
    }
    images.push({ role, tag: item.tag, file: item.file, sha256: item.sha256, size: item.size })
  }

  if (!seenRoles.has('runtime') || !seenRoles.has('registry')) {
    throw new Error('infra bundle manifest must include both runtime and registry images')
  }
  if (value.bundledPostgres !== seenRoles.has('postgres')) {
    throw new Error('bundledPostgres flag does not match presence of postgres image entry')
  }

  if (!isPlainRecord(value.files)) {
    throw new Error('infra bundle manifest files must be an object')
  }
  const files: Record<string, InfraBundleFileEntry> = {}
  for (const [relativePath, entry] of Object.entries(value.files)) {
    assertSafeRelativeFile(relativePath, 'manifest file')
    if (relativePath === 'infra-manifest.json' || seenFiles.has(relativePath)) {
      throw new Error(`invalid or conflicting file entry in manifest: ${relativePath}`)
    }
    if (!isPlainRecord(entry)) {
      throw new Error(`manifest file entry must be an object: ${relativePath}`)
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
      throw new Error(`invalid sha256 for file ${relativePath}`)
    }
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 1) {
      throw new Error(`invalid size for file ${relativePath}`)
    }
    files[relativePath] = { sha256: entry.sha256, size: entry.size }
  }
  for (const required of INFRA_BUNDLE_REQUIRED_FILES) {
    if (!Object.hasOwn(files, required)) {
      throw new Error(`infra bundle manifest is missing required file: ${required}`)
    }
  }

  return {
    schemaVersion: 1,
    kind: 'infra-bundle',
    infraVersion: value.infraVersion,
    createdAt: value.createdAt,
    platform: value.platform as InfraPlatform,
    bundledPostgres: value.bundledPostgres,
    images,
    files,
  }
}

export async function exportInfraBundle(options: ExportInfraBundleOptions): Promise<ExportInfraBundleResult> {
  if (!VERSION_PATTERN.test(options.infraVersion)) {
    throw new Error(`invalid infraVersion: ${options.infraVersion}`)
  }
  if (!IMAGE_TAG_PATTERN.test(options.runtimeImage)) {
    throw new Error(`invalid runtimeImage: ${options.runtimeImage}`)
  }
  if (!IMAGE_TAG_PATTERN.test(options.registryImage)) {
    throw new Error(`invalid registryImage: ${options.registryImage}`)
  }
  const platform = options.platform ?? defaultPlatform()
  if (!VALID_PLATFORMS.has(platform)) {
    throw new Error(`unsupported platform: ${platform}`)
  }
  const includePostgres = options.includePostgres ?? true
  const includeNginx = options.includeNginx ?? true
  const postgresImage = includePostgres ? (options.postgresImage ?? DEFAULT_POSTGRES_IMAGE) : undefined
  const nginxImage = includeNginx ? (options.nginxImage ?? DEFAULT_NGINX_IMAGE) : undefined
  if (postgresImage !== undefined && !IMAGE_TAG_PATTERN.test(postgresImage)) {
    throw new Error(`invalid postgresImage: ${postgresImage}`)
  }
  if (nginxImage !== undefined && !IMAGE_TAG_PATTERN.test(nginxImage)) {
    throw new Error(`invalid nginxImage: ${nginxImage}`)
  }

  const runDocker = options.runDocker ?? defaultRunDocker
  const sourceDir = resolve(options.sourceDir ?? dirname(fileURLToPath(import.meta.url)))
  const outputDir = resolve(options.outputDir)
  await mkdir(outputDir, { recursive: true })

  if (options.buildRuntimeFrom) {
    await runDocker([
      'build',
      '--platform', dockerPlatformFor(platform),
      '-f', join(dirname(sourceDir), 'Dockerfile.prebuilt'),
      '-t', options.runtimeImage,
      resolve(options.buildRuntimeFrom),
    ])
  }
  if (options.buildRegistryFrom) {
    await runDocker([
      'build',
      '--platform', dockerPlatformFor(platform),
      '-f', join(sourceDir, 'Dockerfile.registry'),
      '-t', options.registryImage,
      resolve(options.buildRegistryFrom),
    ])
  }

  const stageDir = await mkdtemp(join(outputDir, '.infra-bundle-stage-'))
  const bundleFilename = `icode-teams-infra-${options.infraVersion}.tar.gz`
  const bundlePath = join(outputDir, bundleFilename)
  const tempBundlePath = `${bundlePath}.tmp-${randomUUID()}`
  const checksumsPath = join(outputDir, 'SHA256SUMS.txt')

  try {
    const files: Record<string, InfraBundleFileEntry> = {}
    for (const filename of INFRA_BUNDLE_REQUIRED_FILES) {
      const sourceFile = join(sourceDir, filename)
      const destFile = join(stageDir, filename)
      await copyFile(sourceFile, destFile)
      await chmod(destFile, filename.endsWith('.sh') ? 0o755 : 0o644)
      files[filename] = await hashAndStatFile(destFile)
    }

    await mkdir(join(stageDir, 'images'), { recursive: true })
    const plannedImages: Array<{ role: InfraImageRole; tag: string }> = [
      { role: 'runtime', tag: options.runtimeImage },
      { role: 'registry', tag: options.registryImage },
      ...(postgresImage ? [{ role: 'postgres' as const, tag: postgresImage }] : []),
      ...(nginxImage ? [{ role: 'nginx' as const, tag: nginxImage }] : []),
    ]

    const images: InfraBundleImageEntry[] = []
    for (const planned of plannedImages) {
      const relativeFile = `images/${planned.role}.tar`
      const destFile = join(stageDir, relativeFile)
      if (planned.role === 'registry' || planned.role === 'runtime') {
        await checkDeliveryImage(planned.role, planned.tag, runDocker)
      }
      await runDocker(['save', '-o', destFile, planned.tag])
      const digest = await hashAndStatFile(destFile)
      if (digest.size < 1) {
        throw new Error(`saved Docker image archive is empty: ${planned.role} (${planned.tag})`)
      }
      images.push({
        role: planned.role,
        tag: planned.tag,
        file: relativeFile,
        sha256: digest.sha256,
        size: digest.size,
      })
    }

    const manifest = checkedInfraBundleManifest({
      schemaVersion: 1,
      kind: 'infra-bundle',
      infraVersion: options.infraVersion,
      createdAt: options.createdAt ?? new Date().toISOString(),
      platform,
      bundledPostgres: includePostgres,
      images,
      files,
    })

    await atomicWriteFile(join(stageDir, 'infra-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o644)

    const archiveEntries = [
      'infra-manifest.json',
      ...INFRA_BUNDLE_REQUIRED_FILES,
      ...images.map(image => image.file),
    ]
    await createTarArchive(
      {
        file: tempBundlePath,
        cwd: stageDir,
        gzip: true,
        portable: true,
      },
      archiveEntries,
    )

    const bundleHandle = await open(tempBundlePath, 'r')
    try {
      await bundleHandle.sync()
    } finally {
      await bundleHandle.close()
    }
    await rename(tempBundlePath, bundlePath)

    const bundleDigest = await hashAndStatFile(bundlePath)
    await atomicWriteFile(checksumsPath, `${bundleDigest.sha256}  ${bundleFilename}\n`, 0o644)

    return {
      bundlePath,
      checksumsPath,
      bundleSha256: bundleDigest.sha256,
      bundleSize: bundleDigest.size,
      manifest,
    }
  } catch (error) {
    await rm(tempBundlePath, { force: true })
    throw error
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
}

function parseChecksumFile(content: string, expectedFilename: string): string {
  const matches: string[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line)
    if (!match) {
      throw new Error(`invalid SHA256SUMS.txt line: ${line}`)
    }
    if (match[2] === expectedFilename) {
      matches.push(match[1]!)
    }
  }
  if (matches.length !== 1) {
    throw new Error(`SHA256SUMS.txt must contain exactly one entry for ${expectedFilename}`)
  }
  return matches[0]!
}

async function collectExtractedFiles(rootDir: string, currentDir = rootDir, prefix = ''): Promise<string[]> {
  const results: string[] = []
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name)
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      throw new Error(`infra bundle contains disallowed symlink: ${posix.join(prefix, entry.name)}`)
    }
    await assertWithinRoot(rootDir, fullPath, 'infra bundle member')
    const relativePath = prefix ? posix.join(prefix, entry.name) : entry.name
    if (info.isDirectory()) {
      results.push(...await collectExtractedFiles(rootDir, fullPath, relativePath))
    } else if (info.isFile()) {
      results.push(relativePath)
    } else {
      throw new Error(`infra bundle contains unsupported file type: ${relativePath}`)
    }
  }
  return results.sort()
}

export async function verifyInfraBundle(options: VerifyInfraBundleOptions): Promise<VerifyInfraBundleResult> {
  const bundlePath = resolve(options.bundlePath)
  const bundleDigest = await hashAndStatFile(bundlePath)
  const checksumsPath = resolve(options.checksumsPath ?? join(dirname(bundlePath), 'SHA256SUMS.txt'))
  const checksumsContent = await readFile(checksumsPath, 'utf8')
  const expectedSha256 = parseChecksumFile(checksumsContent, basename(bundlePath))
  if (expectedSha256 !== bundleDigest.sha256) {
    throw new Error(`infra bundle SHA-256 mismatch: expected ${expectedSha256}, actual ${bundleDigest.sha256}`)
  }

  const keepExtracted = Boolean(options.extractDir)
  const targetDir = keepExtracted
    ? resolve(options.extractDir!)
    : await mkdtemp(join(tmpdir(), 'icode-infra-verify-'))
  if (keepExtracted) {
    await mkdir(targetDir, { recursive: true })
  }

  try {
    await extractTarSafely({
      file: bundlePath,
      cwd: targetDir,
      label: 'infra bundle',
      maxEntries: 500,
      maxExtractedBytes: options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES,
    })

    const manifestPath = join(targetDir, 'infra-manifest.json')
    await assertWithinRoot(targetDir, manifestPath, 'infra-manifest.json')
    const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
    const manifest = checkedInfraBundleManifest(rawManifest)

    const extractedFiles = await collectExtractedFiles(targetDir)
    const expectedFiles = [
      'infra-manifest.json',
      ...Object.keys(manifest.files),
      ...manifest.images.map(image => image.file),
    ].sort()
    if (JSON.stringify(extractedFiles) !== JSON.stringify(expectedFiles)) {
      throw new Error('infra bundle extracted file inventory does not match infra-manifest.json')
    }

    for (const [relativePath, expected] of Object.entries(manifest.files)) {
      const fullPath = join(targetDir, relativePath)
      const actual = await hashAndStatFile(fullPath)
      if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
        throw new Error(`infra bundle file integrity mismatch: ${relativePath}`)
      }
    }

    for (const image of manifest.images) {
      const fullPath = join(targetDir, image.file)
      const actual = await hashAndStatFile(fullPath)
      if (actual.size !== image.size || actual.sha256 !== image.sha256) {
        throw new Error(`infra bundle image archive integrity mismatch: ${image.file}`)
      }
    }

    return {
      bundlePath,
      bundleSha256: bundleDigest.sha256,
      manifest,
      ...(keepExtracted ? { extractedDir: targetDir } : {}),
    }
  } finally {
    if (!keepExtracted) {
      await rm(targetDir, { recursive: true, force: true })
    }
  }
}

export async function runInfraBundleCli(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv
  if (command === 'export') {
    let infraVersion = ''
    let outputDir = ''
    let runtimeImage = ''
    let registryImage = ''
    let postgresImage: string | undefined
    let includePostgres = true
    let nginxImage: string | undefined
    let includeNginx = true
    let platform: InfraPlatform | undefined
    let buildRegistryFrom: string | undefined
    let buildRuntimeFrom: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]
      if (flag === '--version') infraVersion = rest[++index] ?? ''
      else if (flag === '--output') outputDir = rest[++index] ?? ''
      else if (flag === '--runtime-image') runtimeImage = rest[++index] ?? ''
      else if (flag === '--registry-image') registryImage = rest[++index] ?? ''
      else if (flag === '--postgres-image') postgresImage = rest[++index] ?? ''
      else if (flag === '--no-postgres') includePostgres = false
      else if (flag === '--nginx-image') nginxImage = rest[++index] ?? ''
      else if (flag === '--no-nginx') includeNginx = false
      else if (flag === '--platform') platform = rest[++index] as InfraPlatform
      else if (flag === '--build-registry-from') buildRegistryFrom = rest[++index] ?? ''
      else if (flag === '--build-runtime-from') buildRuntimeFrom = rest[++index] ?? ''
      else throw new Error(`unknown export option: ${flag}`)
    }
    if (!infraVersion || !outputDir || !runtimeImage || !registryImage) {
      throw new Error('usage: export --version VER --output DIR --runtime-image TAG --registry-image TAG [--postgres-image TAG | --no-postgres] [--nginx-image TAG | --no-nginx] [--platform linux-x64|linux-arm64]')
    }
    const result = await exportInfraBundle({
      infraVersion,
      outputDir,
      runtimeImage,
      registryImage,
      postgresImage,
      includePostgres,
      nginxImage,
      includeNginx,
      platform,
      buildRegistryFrom,
      buildRuntimeFrom,
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }

  if (command === 'verify') {
    let bundlePath = ''
    let checksumsPath: string | undefined
    let extractDir: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]
      if (flag === '--bundle') bundlePath = rest[++index] ?? ''
      else if (flag === '--checksums') checksumsPath = rest[++index] ?? ''
      else if (flag === '--extract-dir') extractDir = rest[++index] ?? ''
      else throw new Error(`unknown verify option: ${flag}`)
    }
    if (!bundlePath) {
      throw new Error('usage: verify --bundle FILE [--checksums FILE] [--extract-dir DIR]')
    }
    const result = await verifyInfraBundle({ bundlePath, checksumsPath, extractDir })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }

  throw new Error('usage: export-infra-bundle.ts <export|verify> [options]')
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runInfraBundleCli().then(
    code => process.exit(code),
    error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    },
  )
}
