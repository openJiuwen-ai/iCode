// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { RemoteToolEnvironment } from '../plugin-contracts/remote-delegation.js'
import type { SessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { failureSummary } from './search-observation.js'

export interface RemoteCliOptions {
  dataDir?: string
  environmentKeys?: readonly string[]
  key: string
  scriptKey?: string
  executable: string
  busy(): boolean
  native?(): { hasActiveSessions(): boolean; call(command: SessionCommand): Promise<unknown> } | undefined
  release(): Promise<void>
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Selection = { entry: string; target: string; resolvedEntry?: string; identity?: string }
type Probe = { provider: { detected?: boolean; health: string; version?: string; lastError?: string }; entry?: string; target?: string; configRoot?: string; home?: string; launch?: { binding: string } }

async function fileIdentity(target: string) {
  const file = await stat(target, { bigint: true })
  return file.isFile() ? digest([file.dev, file.ino, file.size, file.ctimeNs].map(String)) : undefined
}

async function inspectEntry(entry: string) {
  try {
    const target = await realpath(entry)
    if (/\/AppData\/Roaming\/npm\//i.test(target)) throw new Error('请指定 Linux 版程序。')
    const identity = await fileIdentity(target)
    if (!identity) throw new Error('请选择可执行文件的完整路径。')
    await access(entry, constants.X_OK)
    return { target, identity }
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT': case 'ENOTDIR': throw new Error('未找到该程序，请检查文件路径。', { cause: error })
      case 'EACCES': case 'EPERM': throw new Error('无法执行该程序，请检查文件和目录的执行权限。', { cause: error })
      case 'ELOOP': throw new Error('文件链接无效，请指定程序的实际路径。', { cause: error })
      default: throw error
    }
  }
}

export class RemoteCliSelection {
  readonly actions = ['entry.inspect', 'entry.select', 'entry.reset', 'entry.status']
  private readonly path: string
  constructor(private readonly options: RemoteCliOptions, endpoint: string) {
    const owner = digest([endpoint, process.getuid!(), process.env.HOME, options.key])
    this.path = join(options.dataDir!, 'cli-' + owner + '.json')
  }

  private updating = false
  private async save(selected: Required<Selection> | null) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const staged = this.path + '.' + randomUUID()
    try {
      await writeFile(staged, JSON.stringify({ schema: 1, selected }), { flag: 'wx', mode: 0o600, flush: true })
      await rename(staged, this.path)
    } finally { await rm(staged, { force: true }) }
  }

  private validate(entry: unknown): asserts entry is string {
    if (typeof entry !== 'string' || !isAbsolute(entry) || /[\0\r\n]/.test(entry) || entry.length > 4096 ||
      basename(entry) !== this.options.executable || /\/AppData\/Roaming\/npm\//i.test(entry)) {
      throw new Error('请指定 Linux 可执行文件的绝对路径，文件名应为 ' + this.options.executable)
    }
  }

  private async read(): Promise<Selection | null> {
    let text: string
    try { text = await readFile(this.path, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    const value = JSON.parse(text)
    if (value?.schema !== 1) throw new Error('无效的远端安装记录')
    if (value.selected === null) return null
    this.validate(value.selected?.entry)
    if (typeof value.selected.target !== 'string' || !isAbsolute(value.selected.target)) throw new Error('无效的远端安装目标')
    const { resolvedEntry, identity } = value.selected
    if (resolvedEntry !== undefined || identity !== undefined) {
      if (typeof resolvedEntry !== 'string' || !isAbsolute(resolvedEntry) || typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)) {
        throw new Error('无效的远端安装身份')
      }
    }
    return value.selected
  }

  private override(view: RemoteToolEnvironment, entry: string): RemoteToolEnvironment {
    const values = { ...view.values, [this.options.key]: entry }
    if (this.options.scriptKey) values[this.options.scriptKey] = ''
    return { ...view, values }
  }

  async apply(current: RemoteToolEnvironment) {
    const selected = await this.read()
    if (!selected) return { view: current, selected: undefined }
    let valid: boolean
    try {
      valid = !!selected.identity && await realpath(selected.entry) === selected.target
        && await fileIdentity(selected.target) === selected.identity
      if (valid) await access(selected.entry, constants.X_OK)
    }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      valid = false
    }
    if (!valid) return { view: current, selected: selected.entry, invalid: selected }
    return { view: this.override(current, selected.entry), selected: selected.entry, identity: selected.identity }
  }

  async handle(command: Record<string, unknown>, current: RemoteToolEnvironment,
    probe: (view: RemoteToolEnvironment) => Promise<unknown>, inUse: () => boolean) {
    const { action, entry } = command
    if (action === 'entry.status') {
      const selected = await this.read()
      return { selected: selected?.entry, revision: digest(selected) }
    }
    const fields = action === 'entry.reset' ? 'action,revision' : action === 'entry.inspect' ? 'action,entry' : 'action,entry,proof'
    if (Object.keys(command).sort().join(',') !== fields) throw new Error('Invalid manual CLI request')
    const idle = () => {
      if (this.options.busy()) throw new Error('Agent 正在使用中，请结束当前任务后再切换安装路径。')
      if (inUse()) throw new Error('正在读取 Agent 信息，请稍后再切换安装路径。')
    }
    if (this.updating) throw new Error('正在检查或切换安装，请稍后重试')
    this.updating = true
    try {
      const previous = await this.read()
      if (action === 'entry.reset') {
        if (!previous || digest(previous) !== command.revision) throw new Error('安装记录已变化，请重新查找')
        idle()
        await this.save(null)
        return { reset: true }
      }
      this.validate(entry)
      const before = await inspectEntry(entry)
      const result = await probe(this.override(current, entry)) as Probe
      if (result.provider.health !== 'healthy' || !result.entry || !result.provider.version) {
        throw new Error(failureSummary(result.provider) ?? '无法确认程序版本，请检查安装是否完整。')
      }
      const after = await inspectEntry(entry)
      if (digest(before) !== digest(after) || (result.entry !== entry && await realpath(result.entry) !== before.target)) {
        throw new Error('程序入口在检查时已变化，请重新检查路径。')
      }
      const version = result.provider.version
      const selected = { entry, resolvedEntry: result.entry, ...before }
      const proof = digest([previous, selected, version, result.configRoot, result.home, result.launch?.binding, current.values])
      if (action === 'entry.inspect') return { entry, version, proof }
      if (proof !== command.proof) throw new Error('程序、配置或环境已变化，请重新检查路径')
      idle()
      await this.save(selected)
      return { selected: true }
    } finally { this.updating = false }
  }
}
