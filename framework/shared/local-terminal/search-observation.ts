// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname } from 'node:path'

export const searchedDirectories = new AsyncLocalStorage<Set<string>>()

export function failureSummary(provider?: { detected?: boolean; health?: string; lastError?: string }) {
  if (!provider || provider.health === 'healthy') return undefined
  const detail = provider.lastError ?? ''
  const node = detail.match(/requires Node\.js ([\d.<>~=^ |]+) at .*?, current (v\d+\.\d+\.\d+)/)
  if (node) return `当前 Node.js ${node[2]}，需要 ${node[1]}。`
  if (/Windows npm/.test(detail)) return '仅找到 Windows 版程序，请指定 Linux 版程序。'
  if (/EACCES|EPERM|执行权限/.test(detail)) return '无法访问该程序，请检查文件和目录的执行权限。'
  if (/missing-node|缺少 Node|Node.js 缺失|No node binary/.test(detail)) return '未找到 Node.js，请检查运行环境。'
  if (/invalid-package|bin declaration|安装包信息/.test(detail)) return '安装包与启动入口不匹配，请检查安装。'
  if (provider.detected && /未返回有效版本|did not report a native version/.test(detail)) return '无法确认程序版本，请检查安装是否完整。'
  return provider.detected ? '程序启动或版本检查失败，请检查安装和运行依赖。' : '未找到可执行文件。'
}

export function recordCandidate(file: string) {
  const paths = searchedDirectories.getStore()
  if (!paths || paths.size >= 64) return
  const dir = dirname(file)
  if (dir.length > 256 || /[\r\n@?#=]|token|secret|password/i.test(dir)) return
  const home = process.env.HOME
  paths.add(home && (dir === home || dir.startsWith(home + '/')) ? '~' + dir.slice(home.length)
    : dir.replace(/^(\/mnt\/[^/]+\/Users\/)[^/]+/i, '$1…'))
}
