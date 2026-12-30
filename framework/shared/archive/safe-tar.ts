// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Stats } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { create, entriesSync, extract, list, type ReadEntry } from 'tar'

const DEFAULT_MAX_ENTRIES = 20_000
const DEFAULT_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024

export interface SafeTarExtractOptions {
  file: string
  cwd: string
  label: string
  allowedPrefixes?: readonly string[]
  maxEntries?: number
  maxExtractedBytes?: number
}

export interface SafeTarExtractResult {
  entries: number
  extractedBytes: number
}

export async function readTarTextFile(packed: Buffer, prefix: string, filename: string, maxBytes: number): Promise<string> {
  const members = new Set<string>()
  let expanded = 0
  let text: string | undefined
  await list({
    input: packed, strict: true, codecs: [],
    async onEntry(entry) {
      const directory = entry.type === 'Directory'
      const path = directory && entry.path.endsWith('/') ? entry.path.slice(0, -1) : entry.path
      if (members.has(path) || entry.header.path?.includes('\\') || path.includes('\\') || path.includes(':')
        || path.split('/').some(part => !part || part === '.' || part === '..')
        || !(directory && path === prefix) && !path.startsWith(`${prefix}/`)
        || (directory ? entry.size !== 0 : entry.type !== 'File')
        || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('invalid archive member')
      expanded += entry.size
      if (members.size >= DEFAULT_MAX_ENTRIES || expanded > DEFAULT_MAX_EXTRACTED_BYTES) throw new Error('archive exceeds extraction limits')
      members.add(path)
      if (path === `${prefix}/${filename}`) {
        if (directory || entry.size > maxBytes) throw new Error(`invalid archive member: ${filename}`)
        text = await entry.text()
      }
    },
  })
  if (text === undefined) throw new Error(`${filename} is missing`)
  return text
}

export function readTarGzipTextFiles(packed: Buffer, select: (path: string) => boolean, maxOutputLength: number) {
  const archive = gunzipSync(packed, { maxOutputLength })
  const files = new Map<string, string>()
  let count = 0
  for (const entry of entriesSync(archive, { strict: true, codecs: [] })) {
    if (++count > DEFAULT_MAX_ENTRIES) throw new Error('archive exceeds entry limit')
    if (entry.type !== 'File') continue
    const parts = entry.path.split('/')
    if (parts.some(part => !part || part === '..') || entry.path.includes('\\')) throw new Error('invalid archive member')
    const path = parts.filter(part => part !== '.').join('/')
    if (!select(path)) continue
    if (files.has(path)) throw new Error(`duplicate archive member: ${path}`)
    files.set(path, Buffer.from(entry.bytes()).toString('utf8'))
  }
  return files
}

export function readTarGzipFiles(packed: Buffer, paths: readonly string[], maxOutputLength: number) {
  const archive = gunzipSync(packed, { maxOutputLength })
  const files = new Map<string, Buffer>()
  for (const entry of entriesSync(archive, { strict: true, codecs: [] })) {
    if (entry.type !== 'File' || !paths.includes(entry.path) || files.has(entry.path)) throw new Error('invalid archive member')
    files.set(entry.path, Buffer.from(entry.bytes()))
  }
  if (files.size !== paths.length) throw new Error('incomplete archive')
  return files
}

function normalizePrefixes(prefixes: readonly string[] | undefined): string[] | undefined {
  if (!prefixes) return undefined
  return prefixes.map(prefix => prefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
}

function isAncestorDirectoryOfPrefix(normalized: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => prefix.startsWith(`${normalized}/`))
}

function isWithinAllowedPrefixes(normalized: string, isDir: boolean, prefixes: readonly string[]): boolean {
  if (prefixes.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))) return true
  return isDir && isAncestorDirectoryOfPrefix(normalized, prefixes)
}

export async function assertWithinRoot(root: string, candidate: string, label: string): Promise<string> {
  const [rootReal, candidateReal] = await Promise.all([realpath(root), realpath(candidate)])
  if (candidateReal !== rootReal && !candidateReal.startsWith(rootReal + sep)) {
    throw new Error(`${label} escapes root directory`)
  }
  return candidateReal
}

function createArchiveValidator(options: {
  label: string
  prefixes: readonly string[] | undefined
  prefixLabel: string
  maxEntries: number
  maxExtractedBytes: number
}) {
  let entries = 0
  let extractedBytes = 0
  let rejectedReason: string | undefined

  const validate = (entryPath: string, entry: Stats | ReadEntry): boolean => {
    if (rejectedReason) return false
    if (++entries > options.maxEntries) {
      rejectedReason = `${options.label} exceeds maximum entry count (${options.maxEntries})`
      return false
    }
    if (!entryPath || entryPath.includes('\0')) {
      rejectedReason = `${options.label} contains invalid entry path: ${entryPath}`
      return false
    }
    const rawSlash = entryPath.replace(/\\/g, '/')
    if (rawSlash.startsWith('/') || /^[A-Za-z]:/.test(rawSlash)) {
      rejectedReason = `${options.label} entry escapes ${options.prefixLabel} root: ${entryPath}`
      return false
    }
    const normalized = rawSlash.replace(/^\.\//, '').replace(/\/+$/, '')
    const segments = normalized.split('/').filter(Boolean)
    if (!segments.length || segments.includes('..')) {
      rejectedReason = `${options.label} entry escapes ${options.prefixLabel} root: ${entryPath}`
      return false
    }

    const isDir = 'header' in entry ? entry.type === 'Directory' : entry.isDirectory()
    const isFile = 'header' in entry ? entry.type === 'File' : entry.isFile()
    if (!isFile && !isDir) {
      rejectedReason = `${options.label} contains unsupported entry type: ${entryPath}`
      return false
    }
    if (options.prefixes && !isWithinAllowedPrefixes(normalized, isDir, options.prefixes)) {
      rejectedReason = `${options.label} entry escapes ${options.prefixLabel} root: ${entryPath}`
      return false
    }
    if (isFile) {
      const entrySize = 'header' in entry ? Number(entry.size ?? 0) : entry.size
      if (!Number.isFinite(entrySize) || entrySize < 0 || (extractedBytes += entrySize) > options.maxExtractedBytes) {
        rejectedReason = `${options.label} extracted size exceeds limit (${options.maxExtractedBytes} bytes)`
        return false
      }
    }
    return true
  }

  return {
    validate,
    recordWarning(message: string) {
      rejectedReason ??= `${options.label} archive warning: ${message}`
    },
    get rejectedReason() { return rejectedReason },
    get entries() { return entries },
    get extractedBytes() { return extractedBytes },
  }
}

export async function extractTarSafely(options: SafeTarExtractOptions): Promise<SafeTarExtractResult> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxExtractedBytes = options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES
  const prefixes = normalizePrefixes(options.allowedPrefixes)
  const prefixLabel = prefixes?.length === 1 ? `${prefixes[0]}/` : 'allowed'
  const validatorConfig = { label: options.label, prefixes, prefixLabel, maxEntries, maxExtractedBytes }

  const preflight = createArchiveValidator(validatorConfig)
  await list({
    file: options.file,
    strict: true,
    codecs: [],
    onReadEntry: entry => {
      preflight.validate(entry.path, entry)
    },
    onwarn: (_code, message) => {
      preflight.recordWarning(message)
    },
  })
  if (preflight.rejectedReason) throw new Error(preflight.rejectedReason)

  const extraction = createArchiveValidator(validatorConfig)
  await extract({
    file: options.file,
    cwd: options.cwd,
    filter: extraction.validate,
    preservePaths: false,
    strict: true,
    codecs: [],
    onwarn: (_code, message) => {
      extraction.recordWarning(message)
    },
  })
  if (extraction.rejectedReason) throw new Error(extraction.rejectedReason)
  return { entries: extraction.entries, extractedBytes: extraction.extractedBytes }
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
  await create(options, [...entries])
}
