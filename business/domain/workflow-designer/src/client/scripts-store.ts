// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import {
  checkedScriptId, checkedSessionReference, contractError, SCRIPT_KEY_PATTERN,
  type EngineManifest, type MetaState, type ScriptCreateRequest, type ScriptCreateResult, type ScriptEdit,
  type ScriptEntry, type ScriptSaveResult, type ScriptScope, type ScriptView, type ScriptsEnterRequest,
} from '../contract.js'
import { DEFAULT_PYTHON_TIMEOUT_SECONDS, type ParsedScript, type ScriptModel } from './script-model.js'
import { generateScript } from './script-generate.js'
import { parseScript } from './script-parse.js'
import { toManifest, validateModel } from './script-graph.js'
import { removeTemporaryOrReport, resolveGlobalWorkflowsDir, TargetExistsError, TemporaryCleanupError, writeScriptFile } from './script-save.js'
import { applyScriptEdit } from './script-edit.js'
import { refreshScriptText, regionLabels, rewriteScriptText } from './script-write.js'
import type { SessionsRootOptions } from './sessions.js'


const REGISTRY_FILE = 'scripts.json'
const SCRIPTS_DIR = 'scripts'
const REGISTRY_VERSION = 1

interface ScriptRecord {
  key: string
  title: string
  workflowId: string
  scriptPath?: string
  scope?: ScriptScope
  projectDirectory?: string
  sessionDirectory?: string
  savedDigest?: string
  chatSessionId?: string
  titleOrigin?: 'user' | 'observed' | 'derived' | 'fallback'
}

interface RegistryFile {
  version: number
  entries: Record<string, ScriptRecord>
}

export function scriptKeyOf(scriptPath: string): string {
  return createHash('sha256').update(resolve(scriptPath), 'utf8').digest('hex').slice(0, 16)
}


const WRITE_METHODS = [
  'enter', 'create', 'applyEdit', 'refreshScript', 'saveScript', 'deleteScript',
  'recordChatSession', 'forgetChatSession',
  'recordChatSessionAtDirectory', 'forgetChatSessionAtDirectory',
  'listAdoptingObservedTitles',
] as const
type WriteMethod = (typeof WRITE_METHODS)[number]

export interface ScriptsStore {
  list(): Promise<ScriptEntry[]>
  listAdoptingObservedTitles(observed: ReadonlyMap<string, string>): Promise<ScriptEntry[]>
  enter(request: ScriptsEnterRequest): Promise<ScriptEntry>
  create(request: ScriptCreateRequest): Promise<ScriptCreateResult>
  deleteScript(key: string): Promise<void>
  read(key: string): Promise<ScriptView>
  chatSessionId(key: string): Promise<string | undefined>
  sessionDirectory(key: string): Promise<string>
  recordChatSession(key: string, sessionId: string): Promise<void>
  recordChatSessionAtDirectory(directory: string, sessionId: string): Promise<void>
  forgetChatSessionAtDirectory(directory: string): Promise<void>
  forgetChatSession(key: string): Promise<void>
  applyEdit(key: string, edit: ScriptEdit, options?: { expectedDigest?: string }): Promise<ScriptView>
  refreshScript(key: string): Promise<ScriptView>
  saveScript(key: string, input: { confirmOverwrite?: boolean }): Promise<ScriptSaveResult>
  pendingWrites(): Promise<void>
}

export interface ScriptsStoreOptions {
  dataDir: string
  rootOptions?: SessionsRootOptions
  sessionsOptions?: () => Promise<SessionsRootOptions>
  ownership?: { withOwnership<T>(operation: () => Promise<T>): Promise<T> }
}

export function insideProjectWorkflows(directory: string): boolean {
  const parts = directory.split(sep)
  return parts.some((part, index) => part === '.chrys' && parts[index + 1] === 'workflows')
}

export function insideDiscoveryRoots(scriptPath: string, globalDir: string): boolean {
  return scriptPath === globalDir || scriptPath.startsWith(`${globalDir}${sep}`) || insideProjectWorkflows(dirname(scriptPath))
}

export function createScriptsStore(options: ScriptsStoreOptions): ScriptsStore {
  const dataDir = options.dataDir
  const registryPath = join(dataDir, REGISTRY_FILE)
  const scriptsRoot = join(dataDir, SCRIPTS_DIR)
  const injectedRoots = options.rootOptions
  const providedRoots = options.sessionsOptions
  const roots = async (): Promise<SessionsRootOptions> => injectedRoots ?? (providedRoots ? await providedRoots() : {})

  const scriptDirectory = (key: string): string => join(scriptsRoot, key)
  const recordDirectory = (record: Pick<ScriptRecord, 'key' | 'sessionDirectory'>): string =>
    record.sessionDirectory ?? scriptDirectory(record.key)
  const workingCopyPath = (record: Pick<ScriptRecord, 'key' | 'workflowId' | 'sessionDirectory'>): string =>
    join(recordDirectory(record), `${record.workflowId}.py`)

  let writes: Promise<unknown> = Promise.resolve()
  const lockWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writes.then(work, work)
    writes = next.then(() => undefined, () => undefined)
    return next
  }

  async function loadRegistry(): Promise<RegistryFile> {
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(registryPath, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: REGISTRY_VERSION, entries: {} }
      if (error instanceof SyntaxError) throw pluginStateError(`脚本注册表不是合法 JSON：${registryPath}；不会清空或覆盖，请人工修复后再试`)
      throw new Error(`读取脚本注册表失败：${registryPath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('结构不符合预期')
      const file = raw as { version?: unknown; entries?: unknown }
      if (file.version !== REGISTRY_VERSION) throw new Error(`version 不等于 ${REGISTRY_VERSION}`)
      if (!file.entries || typeof file.entries !== 'object' || Array.isArray(file.entries)) throw new Error('缺少 entries 对象')
      const entries: Record<string, ScriptRecord> = {}
      for (const [key, value] of Object.entries(file.entries)) {
        const label = `${registryPath} 的 ${key}`
        if (!SCRIPT_KEY_PATTERN.test(key)) throw new Error(`注册表键不合法：${label}`)
        entries[key] = parseRecord(key, value, label)
      }
      return { version: REGISTRY_VERSION, entries }
    } catch (error) {
      throw pluginStateError(`脚本注册表文件损坏：${registryPath}（${error instanceof Error ? error.message : String(error)}）；不会清空或覆盖，请人工修复后再试`)
    }
  }

  async function persist(file: RegistryFile): Promise<void> {
    await writeJsonAtomic(registryPath, file)
  }

  async function persistNewEntry(file: RegistryFile, directory: string, copy: string, label: string): Promise<void> {
    try {
      await persist(file)
    } catch (error) {
      let cleanup = ''
      try {
        await rm(directory, { recursive: true, force: true })
      } catch (cleanupError) {
        cleanup = `；${label}也没能清理（${problemOf(cleanupError)}）：${copy} 仍在，请手动删除后重试`
      }
      throw new Error(`写入脚本注册表失败：${registryPath}（${problemOf(error)}）${cleanup}`)
    }
  }

  const recordOf = (file: RegistryFile, key: string): ScriptRecord => {
    const record = file.entries[key]
    if (!record) throw contractError(404, `找不到这个编排对象：${key}`)
    return record
  }

  const recordAtDirectory = (file: RegistryFile, directory: string): ScriptRecord => {
    const found = Object.values(file.entries).filter(record => recordDirectory(record) === directory)
    if (found.length === 1) return found[0]
    if (found.length === 0) throw contractError(404, `找不到会话目录对应的编排对象：${directory}`)
    throw new Error(`会话目录对应多个编排对象（数据异常）：${directory}`)
  }

  const targetExists = async (path: string): Promise<boolean> => {
    try {
      await stat(path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new Error(`检查目标脚本失败：${path}（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  const entryOf = async (record: ScriptRecord): Promise<ScriptEntry> => {
    const read = await readScriptText(workingCopyPath(record))
    const parsed = read.text === null ? null : parseScript(read.text, record.workflowId)
    const unsavedChanges = read.text !== null && (record.savedDigest === undefined || digestOfText(read.text) !== record.savedDigest)
    const targetMissing = record.scriptPath !== undefined && !(await targetExists(record.scriptPath))
    const copyProblem = read.problem ?? (read.text === null ? `注册表有条目但工作副本缺失：${workingCopyPath(record)}` : null)
    return {
      key: record.key,
      source: record.scriptPath === undefined ? 'draft' : record.scope === 'project' ? 'project' : 'global',
      workflowId: record.workflowId,
      title: record.title,
      ...(record.scriptPath !== undefined ? { path: record.scriptPath } : {}),
      entered: true,
      ...(unsavedChanges ? { unsavedChanges: true } : {}),
      ...(targetMissing ? { targetMissing: true } : {}),
      ...(copyProblem !== null ? { copyProblem } : {}),
      ...(parsed ? { metaState: parsed.meta.state } : {}),
    }
  }

  function noteLines(notes: Array<{ code: string; line: number }>): string[] {
    return notes.slice(0, 3).map(note => {
      if (note.code === 'unrecognized-import') return 'WorkflowBuilder 的导入写法插件没认出来'
      if (note.code === 'opaque-binding') return `第 ${note.line} 行有个顶层绑定插件读不懂`
      return `第 ${note.line} 行这句写法插件读不懂`
    })
  }

  async function inspect(record: ScriptRecord) {
    const sessionScriptPath = workingCopyPath(record)
    const read = await readScriptText(sessionScriptPath)
    const parsed: ParsedScript | null = read.text === null ? null : parseScript(read.text, record.workflowId)
    const metaState: MetaState = parsed ? parsed.meta.state : 'absent'

    let manifest: EngineManifest | null = null
    let errors: Array<{ code: string; message: string }> = []
    let warnings: Array<{ code: string; nodeId: string; message: string }> = []
    if (read.text !== null && parsed!.state === 'parsed' && parsed!.model !== null) {
      manifest = toManifest(parsed!.model)
      const validation = validateModel(parsed!.model)
      errors = validation.errors.map(item => ({ code: item.code, message: item.message }))
      warnings = validation.warnings.map(item => ({ code: item.code, nodeId: item.nodeId, message: item.message }))
    }
    return { sessionScriptPath, text: read.text, problem: read.problem, parsed, metaState, manifest, errors, warnings }
  }

  async function readScriptView(key: string): Promise<ScriptView> {
    const file = await loadRegistry()
    const record = recordOf(file, key)
    const view = await inspect(record)
    if (view.problem !== null || view.text === null) {
      throw new Error(view.problem ?? `会话工作副本不存在：${view.sessionScriptPath}（注册表有条目但副本缺失）`)
    }
    const document = view.parsed?.document ?? []
    const meta = view.parsed?.meta
    const workingDigest = digestOfText(view.text)
    return {
      key: record.key,
      title: record.title,
      workflowId: record.workflowId,
      scriptScope: record.scope ?? 'global',
      ...(record.scriptPath !== undefined ? { scriptPath: record.scriptPath } : {}),
      sessionScriptPath: view.sessionScriptPath,
      workingDigest,
      unsavedChanges: workingDigest !== record.savedDigest,
      metaState: view.metaState ?? 'absent',
      state: view.parsed?.state ?? 'unparsed',
      diagnostics: view.parsed?.diagnostics ?? [],
      manifest: view.manifest,
      errors: view.errors,
      warnings: view.warnings,
      notes: noteLines(view.parsed?.notes ?? []),
      regions: regionLabels(document),
      predicates: meta?.state === 'valid' && meta.meta ? meta.meta.predicates : {},
    }
  }

  async function requireParsedScript(record: ScriptRecord, expectedDigest?: string): Promise<{ path: string; text: string; parsed: ParsedScript & { model: ScriptModel } }> {
    const path = workingCopyPath(record)
    const loaded = await readScriptText(path)
    if (loaded.text === null) throw new Error(loaded.problem ?? `会话工作副本不存在：${path}`)
    if (expectedDigest !== undefined) {
      const actualDigest = digestOfText(loaded.text)
      if (actualDigest !== expectedDigest) {
        throw contractError(409, `工作副本内容已变化（期望摘要 ${expectedDigest}，实际 ${actualDigest}），请重新读取后再编辑`)
      }
    }
    const parsed = parseScript(loaded.text, record.workflowId)
    if (parsed.state !== 'parsed' || parsed.model === null) {
      const detail = parsed.diagnostics.slice(0, 3).map(item => `行 ${item.line}：${item.message}`).join('；') || '没有诊断信息'
      throw contractError(400, `工作副本越出了插件承诺的语法子集，无法编辑或保存：${detail}。请先在会话里把它改回可解析的形态`)
    }
    return { path, text: loaded.text, parsed: parsed as ParsedScript & { model: ScriptModel } }
  }

  async function requireEditableScript(record: ScriptRecord, expectedDigest?: string): Promise<{ path: string; text: string; parsed: ParsedScript & { model: ScriptModel } }> {
    const loaded = await requireParsedScript(record, expectedDigest)
    if (!loaded.parsed.document.some(part => part.kind === 'region')) {
      throw contractError(400, '工作副本里没有任何标记区（手写脚本）：插件只重写标记区内，不能整文件重写。这份脚本只能通过会话修改')
    }
    return loaded
  }

  const entriesOf = async (file: RegistryFile): Promise<ScriptEntry[]> => {
    const entries: ScriptEntry[] = []
    for (const record of Object.values(file.entries)) entries.push(await entryOf(record))
    return entries
  }

  const store: ScriptsStore = {
    async list(): Promise<ScriptEntry[]> {
      return await entriesOf(await loadRegistry())
    },

    async listAdoptingObservedTitles(observed: ReadonlyMap<string, string>): Promise<ScriptEntry[]> {
      const file = await loadRegistry()
      let changed = false
      for (const record of Object.values(file.entries)) {
        if (record.scriptPath === undefined || record.titleOrigin === 'user') continue
        const title = observed.get(record.scriptPath)
        if (title === undefined || !title.trim() || title === record.title) continue
        record.title = title
        record.titleOrigin = 'observed'
        changed = true
      }
      if (changed) await persist(file)
      return await entriesOf(file)
    },

    async enter(request: ScriptsEnterRequest): Promise<ScriptEntry> {
      if (request.source === 'builtin') {
        throw contractError(400, '内置脚本不可编排：请先以它为起点新建你自己的工作流（新建时定保存路径）后再编辑')
      }
      const scriptPath = resolve(request.scriptPath)
      const globalDir = resolveGlobalWorkflowsDir(await roots())
      if (!scriptPath.endsWith('.py') || !insideDiscoveryRoots(scriptPath, globalDir)) {
        throw contractError(400, `编排入口必须在引擎发现范围之内（${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下，且以 .py 结尾）：${scriptPath}；不是引擎发现的工作流不予编排。`)
      }
      const scope: ScriptScope = request.source === 'project' ? 'project' : 'global'
      const file = await loadRegistry()
      const existing = Object.values(file.entries).find(record => record.scriptPath === scriptPath)
      if (existing) return entryOf(existing)
      let bytes: Buffer
      try {
        bytes = await readFile(scriptPath)
      } catch (error) {
        const message = `读取源脚本失败：${scriptPath}（${(error as Error).message}）`
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw contractError(404, message)
        throw new Error(message)
      }
      const key = scriptKeyOf(scriptPath)
      const directory = scriptDirectory(key)
      const copy = join(directory, `${request.workflowId}.py`)
      const stale = await readScriptText(copy)
      if (stale.text !== null) {
        throw pluginStateError(`键目录里已有一份工作副本，但注册表没有它的条目：${copy}；不会覆盖，请人工处理后再试`)
      }
      if (stale.problem !== null) throw new Error(stale.problem)
      const sourceText = bytes.toString('utf8')
      let title = request.title.trim() ? request.title : ''
      let titleOrigin: ScriptRecord['titleOrigin'] = 'observed'
      if (!title) {
        const derived = parseScript(sourceText, request.workflowId).model?.title.trim() ?? ''
        if (derived) {
          title = derived
          titleOrigin = 'derived'
        } else {
          title = request.workflowId
          titleOrigin = 'fallback'
        }
      }
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeScriptFile(copy, sourceText)
      const record: ScriptRecord = {
        key, title, titleOrigin, workflowId: request.workflowId, scriptPath, scope,
        sessionDirectory: directory,
        savedDigest: digestOfText(sourceText),
      }
      file.entries[key] = record
      await persistNewEntry(file, directory, copy, '刚抄的工作副本')
      return entryOf(record)
    },

    async create(request: ScriptCreateRequest): Promise<ScriptCreateResult> {
      const workflowId = checkedScriptId(request.workflowId)
      const scriptPath = resolve(request.scriptPath)
      if (!isAbsolute(scriptPath) || !scriptPath.endsWith('.py')) {
        throw contractError(400, `保存路径必须是绝对路径且以 .py 结尾：${request.scriptPath}`)
      }
      const globalDir = resolveGlobalWorkflowsDir(await roots())
      const inGlobal = scriptPath === globalDir || scriptPath.startsWith(`${globalDir}${sep}`)
      if (!inGlobal && !insideProjectWorkflows(dirname(scriptPath))) {
        throw contractError(400, `引擎发现不了 ${dirname(scriptPath)} 下的工作流：保存位置必须在 ${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下（workflow list 与 TUI 只认这两处），否则无法被运行。请另选位置。`)
      }
      const file = await loadRegistry()
      const key = scriptKeyOf(scriptPath)
      const existing = file.entries[key]
      if (existing && request.confirmOverwrite !== true) {
        return { created: false, needsConfirmation: { message: `该路径已是工作流「${existing.title}」的保存位置（${scriptPath}）：继续创建将取代它——目标脚本与工作副本重写、它的未保存编排改动清零、编排对话历史的指针一并重置，不可撤销。` } }
      }
      if (!existing && request.confirmOverwrite !== true) {
        const occupied = await targetExists(scriptPath)
        if (occupied) {
          return { created: false, needsConfirmation: { message: `目标文件已存在（${scriptPath}）：它不在插件的注册表里（可能是手写脚本或残留文件），继续创建将覆盖其内容。` } }
        }
      }
      const scope: ScriptScope = inGlobal ? 'global' : 'project'
      let text: string
      if (request.sourcePath !== undefined) {
        let bytes: Buffer
        try {
          bytes = await readFile(request.sourcePath)
        } catch (error) {
          const message = `读取种子脚本失败：${request.sourcePath}（${(error as Error).message}）`
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw contractError(404, message)
          throw new Error(message)
        }
        text = bytes.toString('utf8')
      } else {
        text = generateScript({ model: defaultModel(request.title), workflowId })
      }
      const directory = scriptDirectory(key)
      const copy = join(directory, `${workflowId}.py`)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeScriptFile(copy, text)
      const record: ScriptRecord = {
        key, title: request.title, workflowId, scriptPath, scope,
        titleOrigin: 'user',
        ...(scope === 'project' ? { projectDirectory: dirname(scriptPath) } : {}),
        sessionDirectory: directory,
        savedDigest: digestOfText(text),
      }
      file.entries[key] = record
      await persistNewEntry(file, directory, copy, '新建的工作副本')
      let occupied: string | undefined
      try {
        await mkdir(dirname(scriptPath), { recursive: true })
        if (request.confirmOverwrite === true) {
          await writeScriptFile(scriptPath, text)
        } else {
          try {
            await writeScriptFile(scriptPath, text, { exclusive: true })
          } catch (error) {
            if (error instanceof TemporaryCleanupError) throw error
            if (!(error instanceof TargetExistsError)) throw error
            occupied = `目标文件已存在（${scriptPath}）：它不在插件的注册表里（可能是手写脚本或残留文件），继续创建将覆盖其内容。`
            delete file.entries[key]
            try {
              await persist(file)
            } catch (persistError) {
              throw new Error(`目标文件已存在（${scriptPath}），且回滚注册表失败（${problemOf(persistError)}）：条目「${request.title}」（${key}）仍在注册表，键目录 ${directory} 也仍在；请删除该条目后重试`)
            }
            await rm(directory, { recursive: true, force: true })
          }
        }
      } catch (error) {
        throw new Error(`创建已登记，但目标脚本写入失败（${scriptPath}）：${problemOf(error)}；请进入编排页用「保存定义」重写目标文件`)
      }
      if (occupied !== undefined) return { created: false, needsConfirmation: { message: occupied } }
      return { created: true, entry: await entryOf(record) }
    },

    async deleteScript(key: string): Promise<void> {
      const file = await loadRegistry()
      const record = recordOf(file, key)
      delete file.entries[key]
      await persist(file)
      const problems: string[] = []
      if (record.scriptPath !== undefined) {
        try {
          await rm(record.scriptPath, { force: true })
        } catch (error) {
          problems.push(`目标脚本删除失败（${problemOf(error)}）：${record.scriptPath}`)
        }
      }
      try {
        await rm(recordDirectory(record), { recursive: true, force: true })
      } catch (error) {
        problems.push(`会话目录删除失败（${problemOf(error)}）：${recordDirectory(record)}`)
      }
      if (problems.length) throw new Error(`工作流「${record.title}」的注册表条目已删，但清理未完成：${problems.join('；')}；残留文件可手动删除`)
    },

    async read(key: string): Promise<ScriptView> {
      return readScriptView(key)
    },

    async chatSessionId(key: string): Promise<string | undefined> {
      const file = await loadRegistry()
      return recordOf(file, key).chatSessionId
    },

    async sessionDirectory(key: string): Promise<string> {
      const file = await loadRegistry()
      return recordOf(file, key).sessionDirectory ?? scriptDirectory(key)
    },

    async recordChatSession(key: string, sessionId: string): Promise<void> {
      const checked = checkedSessionReference(sessionId)
      const file = await loadRegistry()
      const record = recordOf(file, key)
      if (record.chatSessionId !== checked) {
        record.chatSessionId = checked
        await persist(file)
      }
    },

    async recordChatSessionAtDirectory(directory: string, sessionId: string): Promise<void> {
      const checked = checkedSessionReference(sessionId)
      const file = await loadRegistry()
      const record = recordAtDirectory(file, directory)
      if (record.chatSessionId !== checked) {
        record.chatSessionId = checked
        await persist(file)
      }
    },

    async forgetChatSessionAtDirectory(directory: string): Promise<void> {
      const file = await loadRegistry()
      const record = recordAtDirectory(file, directory)
      if (record.chatSessionId === undefined) return
      delete record.chatSessionId
      await persist(file)
    },

    async forgetChatSession(key: string): Promise<void> {
      const file = await loadRegistry()
      const record = recordOf(file, key)
      if (record.chatSessionId === undefined) return
      delete record.chatSessionId
      await persist(file)
    },

    async applyEdit(key: string, edit: ScriptEdit, editOptions?: { expectedDigest?: string }): Promise<ScriptView> {
      const file = await loadRegistry()
      const record = recordOf(file, key)
      const loaded = await requireEditableScript(record, editOptions?.expectedDigest)
      const previous = loaded.parsed.model!
      const model = applyScriptEdit(previous, edit)
      const validation = validateModel(model)
      if (validation.errors.length) {
        throw contractError(400, `这次改动让定义不合法，已放弃写入：${validation.errors.map(item => item.message).join('；')}`)
      }
      const text = rewriteScriptText({ document: loaded.parsed.document, previous, model, edit, workflowId: record.workflowId })
      await writeScriptFile(loaded.path, text)
      return readScriptView(key)
    },

    async refreshScript(key: string): Promise<ScriptView> {
      const file = await loadRegistry()
      const record = recordOf(file, key)
      const loaded = await readScriptText(workingCopyPath(record))
      if (loaded.text === null) throw new Error(loaded.problem ?? `会话工作副本不存在：${workingCopyPath(record)}`)
      const refreshed = refreshScriptText(loaded.text, record.workflowId)
      if (refreshed !== null && refreshed !== loaded.text) await writeScriptFile(workingCopyPath(record), refreshed)
      return readScriptView(key)
    },

    async saveScript(key: string, input: { confirmOverwrite?: boolean }): Promise<ScriptSaveResult> {
      const file = await loadRegistry()
      const record = recordOf(file, key)
      if (record.scriptPath === undefined) {
        throw contractError(400, '这份定义没有保存路径（旧版草稿条目）：路径在创建时确定（D79），请新建一个工作流，把内容复制过去')
      }
      const loaded = await requireParsedScript(record)
      const validation = validateModel(loaded.parsed.model)
      if (validation.errors.length) {
        throw contractError(400, `定义有校验错误，不能保存：${validation.errors.map(item => item.message).join('；')}`)
      }
      const text = refreshScriptText(loaded.text, record.workflowId) ?? loaded.text

      const changed = await targetChanged(record.scriptPath, record.savedDigest)
      if (changed !== null && input.confirmOverwrite !== true) {
        return { saved: false, needsConfirmation: { message: changed }, view: await readScriptView(key) }
      }

      const written = await writeScriptFile(record.scriptPath, text)
      if (text !== loaded.text) await writeScriptFile(loaded.path, text)
      file.entries[key] = {
        ...record,
        title: loaded.parsed.model.title || record.title,
        savedDigest: digestOfText(text),
      }
      await persist(file)
      return {
        saved: true, path: record.scriptPath, replaced: written.replaced, bytes: written.bytes,
        view: await readScriptView(key),
      }
    },
    pendingWrites(): Promise<void> {
      return writes.then(() => undefined, () => undefined)
    },
  }

  for (const name of WRITE_METHODS) {
    const original = store[name] as unknown as (...args: unknown[]) => Promise<unknown>
    ;(store as unknown as Record<WriteMethod, (...args: unknown[]) => Promise<unknown>>)[name] =
      (...args: unknown[]) => lockWrite(() =>
        options.ownership
          ? options.ownership.withOwnership(() => original.apply(store, args))
          : original.apply(store, args))
  }
  return store
}


function defaultModel(title: string): ScriptModel {
  return {
    title,
    description: null,
    statements: [
      {
        kind: 'node',
        node: {
          kind: 'python', id: 'start', fn: 'start', arity: 1, isAsync: false,
          timeoutSeconds: DEFAULT_PYTHON_TIMEOUT_SECONDS, retry: { maxAttempts: 1, backoff: 0 },
          body: 'def start(value):\n    return value',
        },
      },
      { kind: 'start', node: 'start' },
      { kind: 'output', node: 'start' },
    ],
  }
}


function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    await removeTemporaryOrReport(temporary, `写入 ${file} 失败：${problemOf(error)}`)
  }
}

async function readScriptText(path: string): Promise<{ text: string | null; problem: string | null }> {
  try {
    return { text: await readFile(path, 'utf8'), problem: null }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null, problem: null }
    return { text: null, problem: `读取会话工作副本失败：${path}（${problemOf(error)}）` }
  }
}

function digestOfText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function targetChanged(path: string, savedDigest: string | undefined): Promise<string | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`读取目标脚本失败：${path}（${problemOf(error)}）`)
  }
  if (savedDigest !== undefined && digestOfText(text) === savedDigest) return null
  return savedDigest === undefined
    ? `目标位置已经有一个同名的脚本（${path}），而且不是本插件写的。继续保存会用工作副本覆盖它——这一步不可撤销。`
    : `目标脚本在插件上次写回之后被改过（${path}）。继续保存会用工作副本覆盖它——这一步不可撤销。`
}


function parseRecord(key: string, value: unknown, label: string): ScriptRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`注册表条目不是对象：${label}`)
  const record = value as Record<string, unknown>
  if (typeof record.title !== 'string' || !record.title) throw new Error(`注册表条目标题缺失：${label}`)
  if (typeof record.workflowId !== 'string' || !record.workflowId) throw new Error(`注册表条目 workflowId 缺失：${label}`)
  if (record.scriptPath !== undefined && typeof record.scriptPath !== 'string') throw new Error(`注册表条目 scriptPath 不合法：${label}`)
  if (record.scope !== undefined && record.scope !== 'global' && record.scope !== 'project') throw new Error(`注册表条目 scope 不合法：${label}`)
  if (record.projectDirectory !== undefined && typeof record.projectDirectory !== 'string') throw new Error(`注册表条目 projectDirectory 不合法：${label}`)
  if (record.sessionDirectory !== undefined && (typeof record.sessionDirectory !== 'string' || !isAbsolute(record.sessionDirectory))) throw new Error(`注册表条目 sessionDirectory 不合法：${label}`)
  if (record.savedDigest !== undefined && (typeof record.savedDigest !== 'string' || !/^[0-9a-f]{64}$/.test(record.savedDigest))) throw new Error(`注册表条目 savedDigest 不合法：${label}`)
  if (record.chatSessionId !== undefined && typeof record.chatSessionId !== 'string') throw new Error(`注册表条目 chatSessionId 不合法：${label}`)
  if (record.titleOrigin !== undefined && record.titleOrigin !== 'user' && record.titleOrigin !== 'observed' && record.titleOrigin !== 'derived' && record.titleOrigin !== 'fallback') throw new Error(`注册表条目 titleOrigin 不合法：${label}`)
  return {
    key,
    title: record.title,
    workflowId: record.workflowId,
    ...(record.scriptPath !== undefined ? { scriptPath: record.scriptPath } : {}),
    ...(record.scope !== undefined ? { scope: record.scope } : {}),
    ...(record.projectDirectory !== undefined ? { projectDirectory: record.projectDirectory } : {}),
    ...(record.sessionDirectory !== undefined ? { sessionDirectory: record.sessionDirectory } : {}),
    ...(record.savedDigest !== undefined ? { savedDigest: record.savedDigest } : {}),
    ...(record.chatSessionId !== undefined ? { chatSessionId: record.chatSessionId } : {}),
    ...(record.titleOrigin !== undefined ? { titleOrigin: record.titleOrigin } : {}),
  }
}
