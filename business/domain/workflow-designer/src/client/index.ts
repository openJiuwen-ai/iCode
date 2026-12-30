// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createOwnerCliOperationCache, executeOwnerCli, isOwnerCli } from './cli.js'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  checkedRequest, contractError, WORKFLOW_DESIGNER_COMPONENT,
  type EngineStatus, type ScriptPreview, type ScriptsOverview,
  type WorkflowDesignerRequest, type WorkflowDesignerStatus, type WorkflowEntry, type WorkflowListResult,
} from '../contract.js'
import { createScriptsStore, insideDiscoveryRoots, scriptKeyOf } from './scripts-store.js'
import { listDirectory } from './directory.js'
import { EngineProbeError, probeEngine, resolveEngine, type EngineLocation } from './engine.js'
import { ensureLoaderFile, locateSdk, previewScript, PreviewUnavailableError } from './preview.js'
import { resolveGlobalWorkflowsDir } from './script-save.js'
import { prepareSessionGuidance, type GuidanceExample } from './guidance.js'
import { diffManifest } from './script-graph.js'
import { parseScript } from './script-parse.js'
import { execute } from './process.js'
import { ACP_STOP_GRACE_MS, ENGINE_COMMAND_TERMINATION_GRACE_MS, ENGINE_COMMAND_TIMEOUT_MS } from './limits.js'
import { createChat } from './chat.js'
import { createChatRegistry, type ChatSessionEntry } from './chat-registry.js'
import { acquireStateOwnership, heldStateOwnership } from './ownership.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const AGENT_MANAGEMENT = 'agent-management'
const ENGINE_LOCATE = 'engine.locate'

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const DEFAULT_CHAT_APPROVAL = 'auto'
const DISPOSE_RELEASE_WAIT_MS = 4_000
const DISPOSE_KILL_GRACE_MS = 1_200
const PREVIEW_TERMINATION_GRACE_MS = 1_500
const MAX_LIVE_CHATS = 4
const CHAT_IDLE_MS = 10 * 60_000

function checkedWorkflowEntry(value: unknown): WorkflowEntry {
  if (!value || typeof value !== 'object') throw new Error('工作流列表项不是对象')
  const entry = value as Record<string, unknown>
  const text = (field: string) => {
    if (typeof entry[field] !== 'string') throw new Error(`工作流列表项缺少 ${field}`)
    return entry[field] as string
  }
  return { id: text('id'), source: text('source'), title: text('title'), path: text('path') }
}

export default async function workflowDesigner(ctx: Context, config: ClientPluginConfig) {
  if (!config?.dataDir) throw new Error('workflow designer storage is unavailable')
  const scriptsRoot = join(config.dataDir, 'scripts')
  if (config.lifecycle !== 'installation-validation') await mkdir(scriptsRoot, { recursive: true, mode: 0o700 })

  const scriptsRootProblem = async (): Promise<string | null> => {
    try {
      await access(scriptsRoot)
      return null
    } catch (error) {
      return problemOf(error)
    }
  }
  let engine: EngineLocation | undefined
  let engineFromChannel = false
  let locating: Promise<EngineLocation> | undefined
  let locatingFromChannel = false

  const engineLocation = async (options: { refresh?: boolean; callPlugin?: CallClientPlugin } = {}): Promise<EngineLocation> => {
    const channel = options.callPlugin
    const isStale = () => options.refresh === true || !engine || (channel !== undefined && !engineFromChannel)
    if (!isStale()) return engine!
    while (locating !== undefined) {
      if (channel === undefined || locatingFromChannel) return locating
      const pending = locating
      await Promise.allSettled([pending])
    }
    if (!isStale()) return engine!
    const resolution = resolveEngine({ locate: channel ? async () => await channel(AGENT_MANAGEMENT, { action: ENGINE_LOCATE }) : undefined })
      .then(location => {
        engine = location
        engineFromChannel = channel !== undefined || location.source === 'override'
        return location
      })
      .finally(() => { if (locating === resolution) locating = undefined })
    locating = resolution
    locatingFromChannel = channel !== undefined
    return resolution
  }

  const engineRunEnvironment = (location: EngineLocation): NodeJS.ProcessEnv =>
    ({ ...process.env, ...location.environment, NO_COLOR: '1', TERM: 'dumb' })

  const readRoots = (location: EngineLocation | undefined = engine) => {
    if (!location) return {}
    const home = location.environment.HOME?.trim() || location.environment.USERPROFILE?.trim()
    return {
      env: { ...process.env, ...location.environment },
      ...(home ? { home } : {}),
      ...(location.configDir ? { configDir: location.configDir } : {}),
      ...(location.sessionRootDir ? { sessionRoot: location.sessionRootDir } : {}),
    }
  }

  const previewRoots = (location: EngineLocation | undefined = engine) => ({
    ...readRoots(location),
    ...(location?.python ? { enginePython: location.python } : {}),
  })

  const ownership = config.lifecycle === 'installation-validation'
    ? heldStateOwnership()
    : acquireStateOwnership({
      dataDir: config.dataDir,
      componentId: WORKFLOW_DESIGNER_COMPONENT,
      onProblem: (message, error) => {
        ctx.observe.event('workflow.designer.ownership.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message, problem: problemOf(error) })
      },
    })
  const store = createScriptsStore({
    dataDir: config.dataDir,
    sessionsOptions: async () => readRoots(),
    ownership,
  })

  const previewAbort = new AbortController()
  const previews = new Set<Promise<unknown>>()
  const previewTermination = { graceMs: PREVIEW_TERMINATION_GRACE_MS }
  const commandAbort = new AbortController()
  const commandTermination = { graceMs: ENGINE_COMMAND_TERMINATION_GRACE_MS }
  const commands = new Set<Promise<unknown>>()
  const engineCommand = <T>(start: (control: { signal: AbortSignal; termination: { graceMs: number } }) => Promise<T>): Promise<T> => {
    const promise = start({ signal: commandAbort.signal, termination: commandTermination })
    commands.add(promise)
    const forget = () => { commands.delete(promise) }
    promise.then(forget, forget)
    return promise
  }
  const probeCapability = (binary: EngineLocation) =>
    probeEngine(binary, (path, options) => engineCommand(control => execute(path, { ...options, ...control })))
  const chats = createChatRegistry({
    create: createKeyChat,
    maxLive: MAX_LIVE_CHATS,
    idleMs: CHAT_IDLE_MS,
    onProblem: (message, error) => {
      ctx.observe.event('workflow.designer.chat.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message, problem: problemOf(error) })
    },
  })
  ctx.effect(() => () => {
    previewTermination.graceMs = DISPOSE_KILL_GRACE_MS
    previewAbort.abort()
    commandTermination.graceMs = DISPOSE_KILL_GRACE_MS
    commandAbort.abort()
    return Promise.race([
      Promise.allSettled([
        chats.closeAll(DISPOSE_KILL_GRACE_MS),
        store.pendingWrites(),
        Promise.allSettled([...previews]),
        Promise.allSettled([...commands]),
      ]),
      delay(DISPOSE_RELEASE_WAIT_MS),
    ]).then(() => ownership.release()).catch(error => {
      ctx.observe.event('workflow.designer.ownership.release.failed', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, problem: problemOf(error) })
    })
  })

  const resolveBinary = async (options: { refresh?: boolean; callPlugin?: CallClientPlugin } = {}): Promise<EngineLocation> => {
    try {
      return await engineLocation({ refresh: options.refresh === true, callPlugin: options.callPlugin })
    } catch (error) {
      throw new Error(`引擎不可用：${problemOf(error)}`)
    }
  }

  const engineStatus = async (callPlugin?: CallClientPlugin): Promise<EngineStatus> => {
    try {
      const location = await engineLocation({ refresh: true, callPlugin })
      const notes = location.notes.length ? { notes: location.notes } : {}
      try {
        const capability = await probeCapability(location)
        return { state: 'ready', path: location.path, source: location.source, version: capability.version, ...notes }
      } catch (error) {
        return { state: error instanceof EngineProbeError ? error.reason : 'probe-failed', path: location.path, source: location.source, problem: problemOf(error), ...notes }
      }
    } catch (error) {
      return { state: 'missing', problem: problemOf(error) }
    }
  }

  const runWorkflowList = async (directory: string, binary: EngineLocation): Promise<WorkflowListResult> => {
    const result = await engineCommand(control => execute(binary.path, { args: ['workflow', 'list', '--json'], cwd: directory, env: engineRunEnvironment(binary), timeoutMs: ENGINE_COMMAND_TIMEOUT_MS, ...control }))
    if (result.timedOut) throw new Error(`读取工作流列表超时：${directory}`)
    if (result.code !== 0) throw new Error(`读取工作流列表失败（exit ${String(result.code)}）：${result.stderr.trim() || '无输出'}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`工作流列表不是合法 JSON：${result.stdout.slice(0, 200)}`)
    }
    const entries = (parsed as { workflows?: unknown }).workflows
    if (!Array.isArray(entries)) throw new Error('工作流列表响应缺少 workflows 数组')
    return { workflows: entries.map(checkedWorkflowEntry) }
  }

  const workflowList = async (directory: string, callPlugin?: CallClientPlugin): Promise<WorkflowListResult> => {
    const binary = await resolveBinary({ callPlugin })
    return runWorkflowList(directory, binary)
  }

  const discoveredDisplayTitle = async (workflow: WorkflowEntry): Promise<string> => {
    if (workflow.title.trim()) return workflow.title
    try {
      const derived = parseScript(await readFile(workflow.path, 'utf8'), workflow.id).model?.title.trim() ?? ''
      return derived || workflow.id
    } catch {
      return workflow.id
    }
  }

  const scriptsOverview = async (directory?: string, callPlugin?: CallClientPlugin): Promise<ScriptsOverview> => {
    let engineAvailable: boolean
    let reason: string | undefined
    let discovered: WorkflowEntry[] = []
    try {
      discovered = (await workflowList(directory ?? config.dataDir, callPlugin)).workflows
      engineAvailable = true
    } catch (error) {
      engineAvailable = false
      reason = problemOf(error)
    }
    const observedTitles = new Map(
      discovered.filter(workflow => workflow.title.trim()).map(workflow => [workflow.path, workflow.title] as const),
    )
    const registered = await store.listAdoptingObservedTitles(observedTitles)
    const withinDirectory = (path: string): boolean => {
      if (directory === undefined) return true
      const offset = relative(directory, path)
      return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
    }
    const known = new Set(registered.map(entry => entry.path).filter((path): path is string => path !== undefined))
    const entries = registered.filter(entry => entry.path !== undefined && (entry.source !== 'project' || withinDirectory(entry.path)))
    for (const workflow of discovered) {
      if (known.has(workflow.path)) continue
      if (workflow.source !== 'global' && workflow.source !== 'project' && workflow.source !== 'builtin') continue
      entries.push({
        key: scriptKeyOf(workflow.path),
        source: workflow.source,
        workflowId: workflow.id,
        title: await discoveredDisplayTitle(workflow),
        path: workflow.path,
        entered: false,
      })
    }
    return {
      engine: { available: engineAvailable, ...(reason !== undefined ? { reason } : {}) },
      globalWorkflowsDirectory: resolveGlobalWorkflowsDir(readRoots()),
      entries,
    }
  }

  const isUnknownTargetError = (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith('找不到这个编排对象')

  async function createKeyChat(key: string, binary: EngineLocation): Promise<ChatSessionEntry> {
    const cwd = await store.sessionDirectory(key)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const view = await store.read(key)
    let examples: GuidanceExample[] = []
    let examplesProblem: string | undefined
    try {
      const listed = await runWorkflowList(cwd, binary)
      examples = listed.workflows
        .filter(entry => entry.source === 'builtin')
        .map(entry => ({ id: entry.id, title: entry.title, path: entry.path }))
    } catch (error) {
      examplesProblem = problemOf(error)
    }
    const guidance = await prepareSessionGuidance({
      sessionDir: cwd,
      enginePath: binary.path,
      scriptPath: view.sessionScriptPath,
      workflowId: view.workflowId,
      title: view.title,
      examples,
      ...(examplesProblem === undefined ? {} : { examplesProblem }),
      ...previewRoots(binary),
    })
    const notice = [guidance.sdkProblem, guidance.examplesProblem]
      .filter((item): item is string => item !== undefined && item !== '')
      .join('；')
    const chat = createChat({
      binary: binary.path, cwd, approval: DEFAULT_CHAT_APPROVAL, env: engineRunEnvironment(binary),
      stopGraceMs: ACP_STOP_GRACE_MS,
      onFirstPrompt: async sessionId => { await store.recordChatSessionAtDirectory(cwd, sessionId) },
      onMissingSession: async () => { await store.forgetChatSessionAtDirectory(cwd) },
    })
    return { key, cwd, chat, notice }
  }


  let loaderPath: string | undefined
  const previewLoader = async (): Promise<string> => (loaderPath ??= await ensureLoaderFile(config.dataDir))
  let sdkMaterializing: Promise<string | undefined> | undefined
  const materializeSdk = (binary: EngineLocation, scriptPath: string): Promise<string | undefined> => {
    if (sdkMaterializing) return sdkMaterializing
    const task = (async (): Promise<string | undefined> => {
      try {
        const result = await engineCommand(control => execute(binary.path, {
          args: ['workflow', 'validate', scriptPath, '--json'],
          cwd: dirname(scriptPath),
          env: engineRunEnvironment(binary),
          timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
          ...control,
        }))
        if (result.timedOut) {
          const problem = '触发引擎物化工作流 SDK 超时（workflow validate）'
          ctx.observe.event('workflow.designer.preview.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message: problem, problem })
          return problem
        }
        if (result.code !== 0) {
          const detail = result.stderr.trim() || result.stdout.trim()
          const problem = `workflow validate 退出码 ${String(result.code)}${detail ? `：${detail.slice(0, 200)}` : ''}`
          ctx.observe.event('workflow.designer.preview.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message: '引擎物化命令非零退出', problem })
          return problem
        }
        return undefined
      } catch (error) {
        const problem = `触发引擎物化工作流 SDK 失败：${problemOf(error)}`
        ctx.observe.event('workflow.designer.preview.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message: '触发引擎物化工作流 SDK 失败', problem })
        return problem
      }
    })().finally(() => { if (sdkMaterializing === task) sdkMaterializing = undefined })
    sdkMaterializing = task
    return task
  }

  const scriptPreview = async (key: string, callPlugin?: CallClientPlugin): Promise<ScriptPreview> => {
    const view = await store.read(key)
    let location = engine
    if (!location || (callPlugin !== undefined && !engineFromChannel)) {
      try {
        location = await engineLocation({ callPlugin })
      } catch (error) {
        ctx.observe.event('workflow.designer.preview.problem', {
          componentId: WORKFLOW_DESIGNER_COMPONENT,
          version,
          message: '预览前解析引擎位置失败，按本机规则继续预览',
          problem: problemOf(error),
        })
      }
    }
    const roots = previewRoots(location)
    const runPreview = async () => {
      const running = previewScript({
        scriptPath: view.sessionScriptPath,
        loaderPath: await previewLoader(),
        bytecodeCache: join(config.dataDir, 'preview', 'cache'),
        cacheFile: join(config.dataDir, 'previews', `${key}.json`),
        signal: previewAbort.signal,
        termination: previewTermination,
        ...roots,
        onProblem: (message, error) => {
          ctx.observe.event('workflow.designer.preview.problem', { componentId: WORKFLOW_DESIGNER_COMPONENT, version, message, problem: problemOf(error) })
        },
      })
      previews.add(running)
      const forget = () => { previews.delete(running) }
      running.then(forget, forget)
      return await running
    }

    let outcome = await runPreview()
    if (!outcome.manifest && outcome.failure?.code === 'no-sdk' && location) {
      const materializeProblem = await materializeSdk(location, view.sessionScriptPath)
      let sdkReady = false
      let relocateFailure: { code: string; message: string } | undefined
      try {
        await locateSdk(roots)
        sdkReady = true
      } catch (error) {
        if (error instanceof PreviewUnavailableError && error.reason === 'no-sdk') {
          relocateFailure = {
            code: 'no-sdk',
            message: materializeProblem ? `${error.message}（自动物化未成功：${materializeProblem}）` : error.message,
          }
        } else {
          relocateFailure = { code: 'locate-error', message: problemOf(error) }
        }
      }
      if (sdkReady) outcome = await runPreview()
      else if (relocateFailure) outcome = { ...outcome, failure: relocateFailure }
    }
    const located = {
      ...(outcome.interpreter ? { interpreter: { path: outcome.interpreter.path, source: outcome.interpreter.source } } : {}),
      ...(outcome.sdkDigest ? { sdkDigest: outcome.sdkDigest } : {}),
    }
    if (outcome.manifest) {
      return {
        key,
        digest: outcome.digest,
        manifest: outcome.manifest,
        origin: 'engine-sdk',
        ...located,
        reconcile: view.manifest ? diffManifest(view.manifest, outcome.manifest) : [],
        reconcileState: view.manifest ? 'compared' : 'no-static-model',
        cached: outcome.cached,
      }
    }
    const failure = outcome.failure ?? { code: 'no-topology', message: '没有读到引擎拓扑，也没有给出原因' }
    ctx.observe.event('workflow.designer.preview.degraded', {
      componentId: WORKFLOW_DESIGNER_COMPONENT, version, key, code: failure.code, message: failure.message,
    })
    return {
      key,
      digest: outcome.digest,
      ...(view.manifest ? { manifest: view.manifest } : {}),
      origin: 'static',
      ...located,
      failure: {
        code: failure.code,
        message: failure.message,
        ...(failure.line !== undefined ? { line: failure.line } : {}),
        ...(failure.column !== undefined ? { column: failure.column } : {}),
      },
      reconcile: [],
      reconcileState: 'no-engine-graph',
      cached: outcome.cached,
    }
  }

  const dispatch = async (request: WorkflowDesignerRequest, callPlugin?: CallClientPlugin): Promise<unknown> => {
    switch (request.action) {
      case 'status':
        return { componentId: WORKFLOW_DESIGNER_COMPONENT, version, storageReady: (await scriptsRootProblem()) === null } satisfies WorkflowDesignerStatus
      case 'engine.status':
        return engineStatus(callPlugin)
      case 'workflow.list':
        return workflowList(request.directory ?? config.dataDir, callPlugin)
      case 'scripts.overview':
        return scriptsOverview(request.directory, callPlugin)
      case 'scripts.enter':
        return store.enter(request)
      case 'script.create': {
        if (request.confirmOverwrite === true) {
          const precheckKey = scriptKeyOf(resolve(request.scriptPath))
          chats.beginExclusive(precheckKey, '覆盖创建')
          try {
            let streaming: boolean
            try {
              streaming = chats.snapshot(precheckKey, 0).streaming
            } catch {
              streaming = false
            }
            if (streaming) throw contractError(409, '该保存位置的编排会话正在执行回合：请等回合结束后再覆盖创建。')
            const result = await store.create(request)
            if (!result.created) return result
            let stillStreaming: boolean
            try {
              stillStreaming = chats.snapshot(result.entry.key, 0).streaming
            } catch {
              stillStreaming = false
            }
            if (stillStreaming) throw contractError(409, '该保存位置的编排会话刚开始了新回合：请等回合结束后再重试覆盖创建。')
            const released = await chats.release(result.entry.key)
            if (!released && chats.hasLive(result.entry.key)) {
              throw contractError(409, '该保存位置的编排会话刚开始了新回合：请等回合结束后再重试覆盖创建。')
            }
            return result
          } finally {
            chats.endExclusive(precheckKey)
          }
        }
        return await store.create(request)
      }
      case 'script.read':
        return store.read(request.key)
      case 'script.preview':
        return scriptPreview(request.key, callPlugin)
      case 'script.edit':
        return store.applyEdit(
          request.key,
          request.edit,
          request.expectedDigest !== undefined ? { expectedDigest: request.expectedDigest } : undefined,
        )
      case 'script.refresh':
        return store.refreshScript(request.key)
      case 'script.save': {
        return await store.saveScript(request.key, {
          ...(request.confirmOverwrite !== undefined ? { confirmOverwrite: request.confirmOverwrite } : {}),
        })
      }
      case 'script.delete': {
        chats.beginExclusive(request.key, '删除')
        try {
          let streaming: boolean
          try {
            streaming = chats.snapshot(request.key, 0).streaming
          } catch {
            streaming = false
          }
          if (streaming) throw contractError(409, '这个工作流的编排会话正在执行回合：请等回合结束后再删除。')
          const released = await chats.release(request.key)
          if (!released && chats.hasLive(request.key)) {
            throw contractError(409, '这个工作流的编排会话正在执行回合：请等回合结束后再删除。')
          }
        try {
          await store.deleteScript(request.key)
        } catch (error) {
          if (!isUnknownTargetError(error) || request.discovered === undefined) throw error
          const target = resolve(request.discovered.scriptPath)
          if (scriptKeyOf(target) !== request.key) throw error
          if (request.discovered.source === 'builtin') throw contractError(400, '内置示例是引擎自己的文件，不可删除。')
          const globalDir = resolveGlobalWorkflowsDir(await readRoots())
          if (!target.endsWith('.py') || !insideDiscoveryRoots(target, globalDir)) {
            throw contractError(400, `发现事实的路径不在引擎发现范围（${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下，且以 .py 结尾）：${target}`)
          }
          try {
            await rm(target, { force: true })
          } catch (rmError) {
            throw new Error(`目标脚本删除失败（${problemOf(rmError)}）：${target}`)
          }
        }
        return { deleted: true }
        } finally {
          chats.endExclusive(request.key)
        }
      }
      case 'session.prepare': {
        const sessionId = await store.chatSessionId(request.key)
        const binary = await resolveBinary({ refresh: callPlugin !== undefined, callPlugin })
        return chats.beginPrepare(request.key, sessionId, binary)
      }
      case 'session.send':
        return chats.use(request.key, chat => chat.send(request.text))
      case 'session.read':
        return chats.snapshot(request.key, request.cursor ?? 0)
      case 'session.stop':
        return chats.use(request.key, chat => chat.stop())
      case 'session.answer':
        return chats.use(request.key, chat => chat.answer(request.requestKey, request.decision))
      case 'session.answerInput':
        return chats.use(request.key, chat => chat.answerInput(request.requestKey, request.answers))
      case 'session.mode':
        return chats.use(request.key, chat => chat.setMode(request.modeId))
      case 'session.release':
        return { released: await chats.release(request.key) }
      case 'directory.list':
        return listDirectory(request.path)
    }
  }

  const operationCache = createOwnerCliOperationCache()

  ctx.provide(WORKFLOW_DESIGNER_COMPONENT, {
    version,
    health: () => true,
    call: async function ownerCall(input: unknown, callPlugin?: CallClientPlugin): Promise<unknown> {
      if (isOwnerCli(input)) return executeOwnerCli(input, command => ownerCall(command, callPlugin), operationCache)
      const request = checkedRequest(input)
      return await ctx.observe.run(`workflow.designer.${request.action}`, { componentId: WORKFLOW_DESIGNER_COMPONENT, version }, async operation => {
        const result = await dispatch(request, callPlugin)
        operation.result({ outcome: 'reported', action: request.action })
        return result
      })
    },
  })
}
