// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, type FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip, gunzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { assertRealDirectoryOrMissing, atomicRename, cleanupStagingPath, ensureRealDirectoryChain } from '../atomic-file/atomic-file.js'
import { tarReader, visitTar, type TarLimits, type TarMember } from './tar-reader.js'

export interface SafeTarExtractOptions {
  file: string
  cwd: string
  label: string
  allowedPrefixes?: readonly string[]
  maxEntries?: number
  maxExtractedBytes?: number
  signal?: AbortSignal
}

export interface SafeTarExtractResult {
  entries: number
  extractedBytes: number
}

export async function readTarTextFile(packed: Buffer, prefix: string, filename: string, maxBytes: number): Promise<string> {
  return readArchiveText(packed, prefix, filename, maxBytes, { label: 'package', canonical: true })
}

export async function readArchiveText(source: string | Buffer, prefix: string, filename: string, maxBytes: number, limits: TarLimits) {
  const chunks: Buffer[] = []
  let found = false
  await visitTar(source, limits, ({ path, directory, size }) => {
    if (!(directory && path === prefix) && !path.startsWith(`${prefix}/`)) throw new Error('invalid archive member')
    if (path !== `${prefix}/${filename}`) return
    if (directory || size > maxBytes) throw new Error(`invalid archive member: ${filename}`)
    found = true
    return chunk => { chunks.push(chunk) }
  })
  if (!found) throw new Error(`${filename} is missing`)
  return Buffer.concat(chunks).toString('utf8')
}

function selectedFiles(packed: Buffer, select: (path: string) => boolean, maxOutputLength: number, exact: boolean) {
  const archive = gunzipSync(packed, { maxOutputLength })
  const reader = tarReader({ label: 'gzip', canonical: exact, maxDecodedBytes: maxOutputLength, maxExtractedBytes: maxOutputLength })
  const files = new Map<string, Buffer>()
  let selected: string | undefined
  for (const event of reader.push(archive)) {
    if (Buffer.isBuffer(event)) {
      if (selected) files.set(selected, Buffer.from(event))
    } else {
      selected = !event.directory && select(event.path) ? event.path : undefined
      if (selected) files.set(selected, Buffer.alloc(0))
      else if (exact) throw new Error('invalid archive member')
    }
  }
  reader.finish()
  return files
}

export function readTarGzipTextFiles(packed: Buffer, select: (path: string) => boolean, maxOutputLength: number) {
  const files = selectedFiles(packed, select, maxOutputLength, false)
  return new Map([...files].map(([name, data]) => [name, data.toString('utf8')]))
}

export function readTarGzipFiles(packed: Buffer, paths: readonly string[], maxOutputLength: number) {
  const files = selectedFiles(packed, path => paths.includes(path), maxOutputLength, true)
  if (files.size !== paths.length) throw new Error('incomplete archive')
  return files
}

export async function assertWithinRoot(root: string, candidate: string, label: string): Promise<string> {
  const [rootReal, candidateReal] = await Promise.all([realpath(root), realpath(candidate)])
  if (candidateReal !== rootReal && !candidateReal.startsWith(rootReal + sep)) {
    throw new Error(`${label} escapes root directory`)
  }
  return candidateReal
}

export async function extractTarSafely(options: SafeTarExtractOptions): Promise<SafeTarExtractResult> {
  return extractArchive(options)
}

export async function extractArchive(options: SafeTarExtractOptions & TarLimits & {
  stripPackage?: boolean
  privateFiles?: boolean
  onMember?: (entry: TarMember) => void
}): Promise<SafeTarExtractResult> {
  const { cwd, label, signal } = options
  const prefixes = options.allowedPrefixes?.map(prefix => prefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
  const prefixLabel = prefixes?.length === 1 ? `${prefixes[0]}/` : 'allowed'
  signal?.throwIfAborted()
  await ensureRealDirectoryChain(cwd, cwd, label)
  const stage = await mkdtemp(join(cwd, '.tar-'))
  const directories = new Map<string, number>()
  const pending: { target: string; source: string }[] = []
  async function planInstall(from: string, to: string) {
    for (const item of await readdir(from, { withFileTypes: true })) {
      const source = join(from, item.name), target = join(to, item.name)
      if (item.isDirectory() && await assertRealDirectoryOrMissing(target, label)) {
        await planInstall(source, target)
        continue
      }
      if (!item.isDirectory()) {
        try {
          await lstat(target)
          throw new Error(`${label} archive target exists: ${target}`)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      pending.push({ source, target })
    }
  }
  const outputs: FileHandle[] = []
  async function closeOutputs(flush: boolean) {
    const results = await Promise.allSettled(outputs.splice(0).map(async handle => {
      try {
        if (flush) await handle.sync()
      } finally {
        await handle.close()
      }
    }))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, `${label} archive writes failed`)
  }
  let failure: unknown
  try {
    const result = await visitTar(options.file, options, async entry => {
      const { path, directory, size } = entry
      if (prefixes && !prefixes.some(prefix => path === prefix || path.startsWith(prefix + '/') || directory && prefix.startsWith(path + '/'))) {
        throw new Error(`${label} entry escapes ${prefixLabel} root: ${path}`)
      }
      options.onMember?.(entry)
      if (options.stripPackage && !path.startsWith('package/')) {
        if (directory && path === 'package') return
        throw new Error(`${label} invalid archive member`)
      }
      const source = join(stage, options.stripPackage ? path.slice(8) : path)
      if (directory && options.privateFiles) return
      await mkdir(directory ? source : dirname(source), { recursive: true, mode: options.privateFiles ? 0o700 : 0o755 })
      if (directory) {
        if (source !== stage) directories.set(source, entry.mode | 0o700)
        return
      }
      const handle = await open(source, 'wx', 0o600)
      outputs.push(handle)
      let written = 0
      const finish = async () => {
        if (!options.privateFiles) {
          await handle.chmod(entry.mode)
          await handle.utimes(new Date(), entry.mtime)
        }
        if (outputs.length === 8) await closeOutputs(true)
      }
      if (!size) return finish()
      return async bytes => {
        await handle.writeFile(bytes)
        written += bytes.length
        if (written === size) await finish()
      }
    })
    await closeOutputs(true)
    await planInstall(stage, cwd)
    for (const [directory, mode] of directories) await chmod(directory, mode)
    for (const { source, target } of pending) {
      signal?.throwIfAborted()
      await atomicRename(source, target)
    }
    return result
  } catch (error) {
    failure = error
    throw error
  } finally {
    try { await closeOutputs(false) } finally { await cleanupStagingPath(stage, failure) }
  }
}

export async function createTarArchive(
  options: {
    file: string
    cwd: string
    gzip?: boolean | { level?: number }
    portable?: boolean
    mtime?: Date
    noMtime?: boolean
    noDirRecurse?: boolean
  },
  entries: readonly string[],
): Promise<void> {
  const archive = pack()
  const links = new Map<string, string>()
  const temporary = `${options.file}.${randomUUID()}.tmp`
  const transfer = pipeline(archive, options.gzip ? createGzip(typeof options.gzip === 'object' ? options.gzip : {}) : new PassThrough(),
    createWriteStream(temporary, { flags: 'wx', flush: true }))
  async function add(name: string): Promise<void> {
    const path = join(options.cwd, name)
    const info = await lstat(path)
    const directory = info.isDirectory()
    const identity = `${info.dev}:${info.ino}`
    const hardLink = info.isFile() && info.nlink > 1 ? links.get(identity) : undefined
    const type = directory ? 'directory' : info.isSymbolicLink() ? 'symlink' : hardLink ? 'link' : 'file'
    if (type === 'file' && !info.isFile()) throw new Error(`unsupported archive source: ${name}`)
    if (info.nlink > 1 && type === 'file') links.set(identity, name)
    const header = {
      name: directory ? name + '/' : name, type,
      linkname: info.isSymbolicLink() ? await readlink(path) : hardLink,
      size: type === 'file' ? info.size : 0,
      mode: options.portable ? (info.mode & 0o755) | 0o600 | (directory ? 0o111 : 0) : info.mode & 0o777,
      uid: options.portable ? 0 : info.uid, gid: options.portable ? 0 : info.gid,
      mtime: options.noMtime || directory && options.portable ? new Date(0) : options.mtime ?? info.mtime,
    }
    await pipeline(type === 'file' ? createReadStream(path) : [], archive.entry(header))
    if (directory && !options.noDirRecurse) {
      for (const child of (await readdir(path)).sort()) await add(name + '/' + child)
    }
  }
  const write = (async () => {
    for (const entry of entries) {
      const name = entry.split(sep).join('/').replace(/\/+$/, '')
      if (!name || name.startsWith('/') || name.includes('\\') || name.includes(':') || name.split('/').includes('..')) throw new Error('invalid archive source path')
      await add(name)
    }
    archive.finalize()
  })()
  try {
    await Promise.all([transfer, write])
    await atomicRename(temporary, options.file)
  } catch (error) {
    archive.destroy()
    await Promise.allSettled([transfer, write])
    await cleanupStagingPath(temporary, error)
    throw error
  }
}
