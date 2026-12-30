// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const contains = (root: string, path: string) => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep) }
export async function checkMcpProgramInputs(values: string[], allowed?: string) {
  const physical = async (path: string) => {
    let parent = path
    const missing: string[] = []
    while (true) {
      try { return resolve(await realpath(parent), ...missing) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dirname(parent)) throw error
        if (basename(parent) === '..') throw new Error('MCP 路径包含无法核对的父目录')
        try { await lstat(parent) } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== 'ENOENT') throw probe
          missing.unshift(basename(parent))
          parent = dirname(parent)
          continue
        }
        throw new Error('MCP 路径指向无法核对的链接，请检查目标目录')
      }
    }
  }
  const accepted = allowed && await physical(allowed)
  const slot = /^(?:[a-f0-9]{64}|(?:\.part-|\.deleting-)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:\..*)?)$/
  const paths = new Set(values.flatMap(value => {
    const plain = value.replace(/^--?[A-Za-z0-9_-]+=/, '')
    return /^file:/i.test(plain) ? [plain] : [plain, ...plain.split(delimiter)]
  }))
  for (const input of paths) {
    let value = input
    if (/^file:/i.test(value)) value = fileURLToPath(value)
    if (!isAbsolute(value)) continue
    const actual = await physical(value)
    for (const address of [resolve(value), actual]) {
      const parts = address.toLowerCase().split(sep)
      const managed = parts.some((part, i) => part === 'mcp-programs'
        ? ['originals', 'runs'].includes(parts[i+1]!) && slot.test(parts[i+2] ?? '')
        : ['mcp-imports', 'mcp-content', 'mcp-transactions'].includes(part) && slot.test(parts[i+1] ?? ''))
      if (managed && (!accepted || !contains(accepted, actual))) throw new Error('MCP 不能引用其他安装、原件或暂存目录。请应用原卡、上传独立程序或选择外部目录。')
    }
  }
}
