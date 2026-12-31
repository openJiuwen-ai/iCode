// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationConfigurationParser } from './configuration/native-parser.js'
import { readWorkDefaults, WorkConfigurationGuidanceError } from './work-launch.js'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import type { ChrysInstallation } from './discovery.js'
import { chrysConfiguration } from './configuration/configuration.js'
import { withReadonlyConfigAcp, type ChrysConfigurationAcp } from './configuration/acp.js'
import {
  activeChrysSession,
  activeChrysSessionsBatch,
  chrysSessionRestoreMode,
  confirmedChrysTerminal,
  readWindowsProcessSnapshot,
  type WindowsProcessSnapshotEntry,
} from './session-terminal.js'
import { savedSessionSelectors } from './saved-session-configuration.js'
import { supportsVerifiedWorkVersion } from './version.js'

type NativeSessionEntry = { id: string; cwd: string; title?: string }

async function listSessionsForCwd(connection: ChrysConfigurationAcp, cwd: string): Promise<NativeSessionEntry[]> {
  let cursor: string | undefined
  const seen = new Set<string>()
  const all: NativeSessionEntry[] = []
  do {
    const response = await connection.request('session/list', { cwd, ...(cursor ? { cursor } : {}) }) as { sessions: Array<{ sessionId: string; cwd: string; title?: string }>; nextCursor?: string }
    if (!Array.isArray(response.sessions) || response.sessions.some(item => typeof item.sessionId !== 'string' || typeof item.cwd !== 'string' || item.title !== undefined && typeof item.title !== 'string') || response.nextCursor !== undefined && typeof response.nextCursor !== 'string') throw new Error('Invalid iCode session list')
    for (const item of response.sessions) all.push({ id: item.sessionId, cwd: item.cwd, title: item.title })
    cursor = response.nextCursor
    if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('会话列表未完整读取，无法核对原会话')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return all
}

async function findListedSessionTitle(connection: ChrysConfigurationAcp, native: { sessionId: string; cwd: string }): Promise<string | undefined> {
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const response = await connection.request('session/list', { cwd: native.cwd, ...(cursor ? { cursor } : {}) }) as { sessions: Array<{ sessionId: string; cwd: string; title?: string }>; nextCursor?: string }
    if (!Array.isArray(response.sessions) || response.sessions.some(item => typeof item.sessionId !== 'string' || typeof item.cwd !== 'string' || item.title !== undefined && typeof item.title !== 'string') || response.nextCursor !== undefined && typeof response.nextCursor !== 'string') throw new Error('Invalid iCode session list')
    const matches = response.sessions.filter(item => item.sessionId === native.sessionId)
    if (matches.length > 1 || matches.some(item => item.cwd !== native.cwd)) throw new Error('原会话身份或目录不一致')
    if (matches.length) return matches[0].title?.trim() || '未命名会话'
    cursor = response.nextCursor
    if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('会话列表未完整读取，无法核对原会话')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return undefined
}

async function readRoleAndModel(
  installation: ChrysInstallation,
  connection: ChrysConfigurationAcp,
  configuration: { role: string; model: string },
) {
  const target = { entry: installation.entry, target: installation.target, configRoot: installation.paths.config.path!, version: installation.version!, ...(installation.runtimeBindingDigest ? { runtimeBindingDigest: installation.runtimeBindingDigest } : {}) }
  const parser = await installationConfigurationParser(installation)
  const outcomes = await Promise.allSettled([
    chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: configuration.role }, installation.environment, undefined, connection, undefined, parser),
    chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: configuration.model }, installation.environment, undefined, connection, undefined, parser),
  ])
  const values = outcomes.map(outcome => { if (outcome.status === 'rejected') throw outcome.reason; return outcome.value })
  const [role, model] = values
  if (!('document' in role) || !role.document || !('document' in model) || !model.document || !role.document.resource.name || !model.document.resource.name) throw new Error('无法读取原生角色或模型的名称与版本')
  return {
    roleName: role.document.resource.name,
    modelName: model.document.resource.name,
    configurationRevision: createHash('sha256').update(JSON.stringify([role.document.revision, model.document.revision])).digest('hex'),
  }
}

export type NativeWorkPreviewResult =
  | { available: false; reason: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }
  | { available: true; configuration: { role: string; model: string }; roleName: string; modelName: string; configurationRevision: string; cwd?: string; title?: string; state?: 'open' | 'restorable' }

export async function previewNativeWork(installation: ChrysInstallation, terminalDataDir: string, configuration: { role: string; model: string } | undefined, native?: { sessionId: string; cwd: string }): Promise<NativeWorkPreviewResult> {
  let phase = native ? '原会话文件或固定目录不可读，请检查会话是否仍存在及目录权限。' : 'iCode 默认角色或模型配置不可读。'
  let title: string | undefined, state: 'open' | 'restorable' | undefined
  try {
    if (!supportsVerifiedWorkVersion(installation.version)) return { available: false as const, reason: '当前 iCode 版本尚未验证会话准备或恢复能力。' }
    if (!native) {
      return await withReadonlyConfigAcp(installation.entry, installation.paths.config.path!, installation.environment!, installation.version!, async connection => {
        const resolvedConfig = configuration ?? await readWorkDefaults(connection)
        phase = 'iCode 默认角色或模型配置不可读。'
        const details = await readRoleAndModel(installation, connection, resolvedConfig)
        return { available: true as const, configuration: { role: resolvedConfig.role, model: resolvedConfig.model }, ...details }
      })
    }

    const [selectorsResult, terminalResult, listResult] = await Promise.allSettled([
      (async () => {
        const resolved = (await savedSessionSelectors(installation, native)).configuration
        if (!(await stat(native.cwd)).isDirectory() || await realpath(native.cwd) !== native.cwd) throw new Error('原会话工作目录已变化')
        await access(native.cwd, constants.R_OK | constants.X_OK)
        return resolved
      })(),
      (async () => {
        const active = await activeChrysSession(installation, native.sessionId, undefined, { includeWindowsSnapshot: process.platform === 'win32' })
        if (active) {
          if (!await confirmedChrysTerminal(terminalDataDir, installation, native.sessionId, active, active.windowsSnapshot)) {
            return { occupied: true as const }
          }
          return { occupied: false as const, state: 'open' as const }
        }
        await chrysSessionRestoreMode(installation)
        return { occupied: false as const, state: 'restorable' as const }
      })(),
      withReadonlyConfigAcp(installation.entry, installation.paths.config.path!, installation.environment!, installation.version!, connection =>
        findListedSessionTitle(connection, native),
      ),
    ])

    if (selectorsResult.status === 'rejected') {
      phase = '原会话文件或固定目录不可读，请检查会话是否仍存在及目录权限。'
      throw selectorsResult.reason
    }
    const resolvedConfig = selectorsResult.value

    if (listResult.status === 'rejected') {
      phase = '原生会话清单暂不可读，无法确认是否可恢复。'
      throw listResult.reason
    }
    if (!listResult.value) {
      phase = '原生会话已不存在，不能继续。'
      throw new Error(phase)
    }
    title = listResult.value

    if (terminalResult.status === 'rejected') {
      phase = '原会话的终端状态暂不可核验。'
      throw terminalResult.reason
    }
    if (terminalResult.value.occupied) {
      phase = '原会话被其他进程占用，暂不能继续。'
      throw new Error(phase)
    }
    state = terminalResult.value.state

    phase = '原会话的角色或模型配置不可读。'
    const details = await withReadonlyConfigAcp(installation.entry, installation.paths.config.path!, installation.environment!, installation.version!, connection =>
      readRoleAndModel(installation, connection, resolvedConfig),
    )
    return {
      available: true as const,
      configuration: { role: resolvedConfig.role, model: resolvedConfig.model },
      ...details,
      cwd: native.cwd,
      title: title.trim() || '未命名会话',
      state,
    }
  } catch (error) {
    const reason = error instanceof WorkConfigurationGuidanceError ? error.message : phase
    return { available: false as const, reason, ...(native ? { cwd: native.cwd, title, state } : {}) }
  }
}

export async function previewNativeWorkBatch(
  installation: ChrysInstallation,
  terminalDataDir: string,
  natives: Array<{ sessionId: string; cwd: string }>,
) {
  if (!natives.length) return []
  if (!supportsVerifiedWorkVersion(installation.version)) {
    return natives.map(native => ({ available: false as const, reason: '当前 iCode 版本尚未验证会话准备或恢复能力。', cwd: native.cwd }))
  }

  const uniqueCwds = [...new Set(natives.map(item => item.cwd))]
  const [locksMap, listedByCwd, selectorsList] = await Promise.all([
    activeChrysSessionsBatch(installation, natives.map(item => item.sessionId)),
    withReadonlyConfigAcp(installation.entry, installation.paths.config.path!, installation.environment!, installation.version!, async connection => {
      const byCwd = new Map<string, { ok: true; entries: NativeSessionEntry[] } | { ok: false; error: unknown }>()
      for (const cwd of uniqueCwds) {
        try {
          byCwd.set(cwd, { ok: true, entries: await listSessionsForCwd(connection, cwd) })
        } catch (error) {
          byCwd.set(cwd, { ok: false, error })
        }
      }
      return byCwd
    }),
    Promise.all(natives.map(async native => {
      try {
        const resolved = (await savedSessionSelectors(installation, native)).configuration
        if (!(await stat(native.cwd)).isDirectory() || await realpath(native.cwd) !== native.cwd) throw new Error('原会话工作目录已变化')
        await access(native.cwd, constants.R_OK | constants.X_OK)
        return { ok: true as const, configuration: resolved }
      } catch (error) {
        return { ok: false as const, error }
      }
    })),
  ])

  const hasActive = [...locksMap.values()].some(item => item.ok && Boolean(item.owner))
  let snapshot: WindowsProcessSnapshotEntry[] | undefined
  let snapshotError: unknown
  if (hasActive && process.platform === 'win32') {
    const pythonPath = installation.paths.python?.confidence === 'verified' ? installation.paths.python.path : undefined
    try { snapshot = await readWindowsProcessSnapshot(pythonPath, installation.environment) }
    catch (error) { snapshotError = error }
  }

  const intermediate = await Promise.all(natives.map(async (native, index) => {
    const sel = selectorsList[index]
    if (!sel.ok) {
      return { ok: false as const, cwd: native.cwd, reason: '原会话文件或固定目录不可读，请检查会话是否仍存在及目录权限。' }
    }
    const listed = listedByCwd.get(native.cwd)
    if (!listed || !listed.ok) {
      return { ok: false as const, cwd: native.cwd, reason: '原生会话清单暂不可读，无法确认是否可恢复。' }
    }
    const matches = listed.entries.filter(item => item.id === native.sessionId)
    if (matches.length > 1 || matches.some(item => item.cwd !== native.cwd)) {
      return { ok: false as const, cwd: native.cwd, reason: '原生会话清单暂不可读，无法确认是否可恢复。' }
    }
    if (!matches.length) {
      return { ok: false as const, cwd: native.cwd, reason: '原生会话已不存在，不能继续。' }
    }
    const title = matches[0].title?.trim() || '未命名会话'
    const lockResult = locksMap.get(native.sessionId)
    if (!lockResult || !lockResult.ok) {
      return { ok: false as const, cwd: native.cwd, title, reason: '原会话的终端状态暂不可核验。' }
    }
    let state: 'open' | 'restorable'
    if (lockResult.owner) {
      if (snapshotError) {
        return { ok: false as const, cwd: native.cwd, title, reason: '原会话的终端状态暂不可核验。' }
      }
      try {
        const confirmed = await confirmedChrysTerminal(terminalDataDir, installation, native.sessionId, lockResult.owner, snapshot)
        if (!confirmed) {
          return { ok: false as const, cwd: native.cwd, title, reason: '原会话被其他进程占用，暂不能继续。' }
        }
        state = 'open'
      } catch {
        return { ok: false as const, cwd: native.cwd, title, reason: '原会话的终端状态暂不可核验。' }
      }
    } else {
      try {
        await chrysSessionRestoreMode(installation)
        state = 'restorable'
      } catch {
        return { ok: false as const, cwd: native.cwd, title, reason: '原会话的终端状态暂不可核验。' }
      }
    }
    return { ok: true as const, cwd: native.cwd, title, state, configuration: sel.configuration }
  }))

  const configPairs = new Map<string, { role: string; model: string }>()
  for (const item of intermediate) {
    if (item.ok) configPairs.set(JSON.stringify([item.configuration.role, item.configuration.model]), item.configuration)
  }
  const configDetails = new Map<string, { ok: true; roleName: string; modelName: string; configurationRevision: string } | { ok: false }>()
  if (configPairs.size) {
    await withReadonlyConfigAcp(installation.entry, installation.paths.config.path!, installation.environment!, installation.version!, async connection => {
      for (const [key, cfg] of configPairs) {
        try {
          const details = await readRoleAndModel(installation, connection, cfg)
          configDetails.set(key, { ok: true, ...details })
        } catch {
          configDetails.set(key, { ok: false })
        }
      }
    })
  }

  return intermediate.map(item => {
    if (!item.ok) return { available: false as const, reason: item.reason, cwd: item.cwd, ...(item.title ? { title: item.title } : {}) }
    const key = JSON.stringify([item.configuration.role, item.configuration.model])
    const detail = configDetails.get(key)
    if (!detail || !detail.ok) {
      return { available: false as const, reason: '原会话的角色或模型配置不可读。', cwd: item.cwd, title: item.title, state: item.state }
    }
    return {
      available: true as const,
      configuration: item.configuration,
      roleName: detail.roleName,
      modelName: detail.modelName,
      configurationRevision: detail.configurationRevision,
      cwd: item.cwd,
      title: item.title,
      state: item.state,
    }
  })
}
