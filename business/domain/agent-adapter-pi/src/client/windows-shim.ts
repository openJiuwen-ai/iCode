// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function parseWindowsPiNpmShim(source: string): { path: string; node: boolean } {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
  if (header.every((line, index) => lines[index] === line)) {
    const body = lines.slice(header.length)
    const direct = body.length === 1 && body[0]!.match(/^"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (direct) return { path: direct[1]!, node: false }
    const nodeHeader = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']
    const node = body.length === 7 && nodeHeader.every((line, index) => body[index] === line)
      && body[6]!.match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (node) return { path: node[1]!, node: true }
  }
  throw new Error('Pi Windows entry is not a supported npm .cmd launcher')
}

async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const buf = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? ''
  } finally {
    await handle.close()
  }
}

export async function resolveWindowsPiShim(
  entry: string,
  resolveNode: () => Promise<string>,
  platform: NodeJS.Platform = process.platform,
): Promise<{ command: string; args: string[] }> {
  if (platform !== 'win32' || !/\.(cmd|bat|ps1)$/i.test(entry)) {
    return { command: entry, args: [] }
  }
  if (!/\.cmd$/i.test(entry)) {
    throw new Error('Pi Windows script entry must be a supported .cmd launcher')
  }
  const info = await stat(entry)
  if (!info.isFile() || info.size > 64 * 1024) {
    throw new Error('Pi Windows .cmd launcher must be a file no larger than 64 KiB')
  }
  const source = await readFile(entry, 'utf8')
  const shim = parseWindowsPiNpmShim(source)
  const normalizedShimPath = shim.path.replaceAll('\\', '/')
  const location = normalizedShimPath.match(/^(node_modules\/|\.\.\/)((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)\/(.+)$/i)
  if (!location || /["%^&|<>\0]/.test(shim.path) || normalizedShimPath.split('/').slice(1).includes('..')) {
    throw new Error('Pi npm shim has an invalid package target')
  }
  const root = resolve(dirname(entry), location[1]!, location[2]!)
  const script = resolve(root, location[3]!)
  const inside = relative(root, script)
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new Error('Pi npm target is outside its package')
  }
  const pkgInfo = await stat(join(root, 'package.json'))
  if (!pkgInfo.isFile() || pkgInfo.size > 256 * 1024) {
    throw new Error('Pi npm package.json is invalid')
  }
  const manifest: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Pi npm package metadata is invalid')
  }
  const pkg = manifest as { name?: unknown; bin?: unknown }
  const binName = basename(entry).replace(/\.cmd$/i, '').toLowerCase()
  const bins = pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)
    ? Object.entries(pkg.bin).filter(([name]) => name.toLowerCase() === binName)
    : []
  const bin = typeof pkg.bin === 'string' ? pkg.bin : bins.length === 1 ? bins[0]![1] : undefined
  if (pkg.name !== location[2]! || typeof bin !== 'string' || resolve(root, bin) !== script) {
    throw new Error('Pi npm shim does not match its package bin declaration')
  }
  if (!(await stat(script)).isFile()) {
    throw new Error('Pi npm launch script is unavailable')
  }
  if (shim.node) {
    const shebang = await readFirstLine(script)
    if (!/^#!\s*(?:\/usr\/bin\/env\s+)?node\s*$/.test(shebang)) {
      throw new Error('Pi npm script does not declare the expected Node interpreter')
    }
    const localNode = join(dirname(entry), 'node.exe')
    let hasLocalNode = true
    try {
      await stat(localNode)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      hasLocalNode = false
    }
    const nodeExe = hasLocalNode ? localNode : await resolveNode()
    return { command: nodeExe, args: [script] }
  }
  if (!/\.(exe|com)$/i.test(script)) {
    throw new Error('Pi npm binary target must be an executable file')
  }
  return { command: script, args: [] }
}
