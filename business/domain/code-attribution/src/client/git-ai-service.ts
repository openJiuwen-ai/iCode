// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { GitAiHookResult, GitAiInspection, GitAiInstallResult, GitAiInstallerConfig } from '../contract.js'
import { detectGitAi, installGitAi, readGitAiInstallConfig, uninstallGitAi, type GitAiDetection, type GitAiInstallExecution, type GitAiUninstallExecution } from './git-ai.js'
import { inspectGitAiHooks, registerGitAiHooks, removeGitAiHooks, writeGitAiHookHandler } from './git-ai-hook.js'
import { hookTargets, type HookTargets } from './hook-registration.js'
import { createHookTargetsCache, probeIcodeTarget, type HookTarget, type HookTargetsCache } from '@icode-teams/internal-data-tools/hook-registration'
import type { LocalStore } from './store.js'

export interface GitAiService {
  attributionEnabled(): boolean
  inspect(callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<GitAiInspection>
  install(callPlugin: CallClientPlugin | undefined): Promise<GitAiInstallResult>
  installHooks(callPlugin: CallClientPlugin | undefined): Promise<GitAiHookResult>
  removeHooks(callPlugin: CallClientPlugin | undefined): Promise<GitAiHookResult>
  uninstall(): Promise<void>
  reconcile(callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<void>
}

const channel = (callPlugin: CallClientPlugin | undefined): CallClientPlugin => {
  if (!callPlugin) throw new Error('Git AI Hook 需要宿主提供的 callPlugin（hostApi 5）')
  return callPlugin
}

async function icodeTarget(
  call: CallClientPlugin,
  declaredRoot: (callPlugin: CallClientPlugin) => Promise<string | undefined>,
  declare: boolean,
  cache: HookTargetsCache<HookTargets>,
  options?: { refresh?: boolean },
): Promise<HookTarget | undefined> {
  let targets: HookTargets = await cache.read(call, options)
  if (targets.icode) return targets.icode
  const root = await declaredRoot(call)
  if (root === undefined) return undefined
  if (!declare) return undefined
  const probed = await probeIcodeTarget(call, root)
  if (!probed.usable) throw new Error(`iCode 配置目录不可用：${root}（${probed.reason ?? '原因未知'}）`)
  await call('hook-management', { action: 'hook.targets.declare', tool: 'chrys', configRoot: root })
  cache.invalidate()
  targets = await cache.read(call)
  return targets.icode
}

export interface GitAiServiceInput {
  dataDir: string
  store: LocalStore
  declaredIcodeConfigRoot: (callPlugin?: CallClientPlugin) => Promise<string | undefined>
  detect?: () => Promise<GitAiDetection>
  installConfig?: (call: CallClientPlugin | undefined) => Promise<GitAiInstallerConfig>
  installBinary?: (config: GitAiInstallerConfig) => Promise<GitAiInstallExecution>
  uninstallBinary?: (executable: string) => Promise<GitAiUninstallExecution>
  targets?: HookTargetsCache<HookTargets>
}

export function createGitAiService(input: GitAiServiceInput): GitAiService {
  const { dataDir, store, declaredIcodeConfigRoot } = input
  const detect = input.detect ?? detectGitAi
  const installConfig = input.installConfig ?? readGitAiInstallConfig
  const installBinary = input.installBinary ?? installGitAi
  const uninstallBinary = input.uninstallBinary ?? uninstallGitAi
  const targets = input.targets ?? createHookTargetsCache(hookTargets)
  const attributionEnabled = (): boolean => (store.config().attributionMode ?? 'teams') !== 'git-ai'

  const inspect = async (callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<GitAiInspection> => {
    const [detected, install] = await Promise.all([detect(), installConfig(callPlugin)])
    if (!callPlugin) {
      return {
        state: detected.found ? 'installed' : 'missing',
        ...(detected.found
          ? { executable: detected.found.executable, version: detected.found.version }
          : { detail: detected.detail }),
        install,
        hooks: await inspectGitAiHooks(undefined, undefined),
      }
    }
    let target: HookTarget | undefined
    try {
      target = await icodeTarget(callPlugin, declaredIcodeConfigRoot, false, targets, options)
    } catch (error) {
      return {
        state: detected.found ? 'installed' : 'missing',
        ...(detected.found ? { executable: detected.found.executable, version: detected.found.version } : { detail: detected.detail }),
        install,
        hooks: { state: 'unavailable', detail: error instanceof Error ? error.message : String(error), entries: [] },
      }
    }
    return {
      state: detected.found ? 'installed' : 'missing',
      ...(detected.found
        ? { executable: detected.found.executable, version: detected.found.version }
        : { detail: detected.detail }),
      install,
      hooks: await inspectGitAiHooks(callPlugin, target),
    }
  }

  const installHooks = async (callPlugin: CallClientPlugin | undefined): Promise<GitAiHookResult> => {
    if (attributionEnabled()) throw new Error('当前使用 Teams 原生归因：请先切换为本机 Git AI 再安装 Git AI Hook')
    const call = channel(callPlugin)
    const detected = await detect()
    if (!detected.found) {
      const inspection = await inspect(call)
      return { inspection, changed: 0 }
    }
    const target = await icodeTarget(call, declaredIcodeConfigRoot, true, targets)
    if (!target) throw new Error('未探测到 iCode 登记目标：请先配置 iCode 配置目录（或在实例管理中选择 iCode 安装）')
    const handlerPath = await writeGitAiHookHandler(dataDir)
    const changed = await registerGitAiHooks(call, target, { binary: detected.found.executable, handlerPath })
    return { inspection: await inspect(call), changed }
  }

  const removeHooks = async (callPlugin: CallClientPlugin | undefined): Promise<GitAiHookResult> => {
    const call = channel(callPlugin)
    const target = await icodeTarget(call, declaredIcodeConfigRoot, false, targets)
    const changed = target === undefined ? 0 : await removeGitAiHooks(call, target)
    return { inspection: await inspect(call), changed }
  }

  const uninstall = async (): Promise<void> => {
    if (!attributionEnabled()) throw new Error('请先切回 Teams 原生归因，再卸载本机 Git AI')
    const detected = await detect()
    if (!detected.found) throw new Error(detected.detail ?? '未检测到可卸载的 Git AI')
    const result = await uninstallBinary(detected.found.executable)
    if (!result.removed) throw new Error(result.detail ?? '卸载 Git AI 失败')
    const remaining = await detect()
    if (remaining.found) throw new Error('卸载后仍检测到 Git AI：' + remaining.found.executable)
  }

  const install = async (callPlugin: CallClientPlugin | undefined): Promise<GitAiInstallResult> => {
    const config = await installConfig(callPlugin)
    const result = await installBinary(config)
    const detected = await detect()
    if (result.ok && detected.found && !attributionEnabled()) {
      try {
        await installHooks(callPlugin)
      } catch (error) {
        return {
          installed: true,
          detail: `Git AI 已安装，但 iCode Hook 登记失败：${error instanceof Error ? error.message : String(error)}`,
          executable: detected.found.executable,
          version: detected.found.version,
          inspection: await inspect(callPlugin),
        }
      }
    }
    return {
      installed: detected.found !== undefined,
      ...(result.ok
        ? (detected.found === undefined
          ? { detail: `安装脚本已执行，但仍未检测到本地 git-ai${detected.detail === undefined ? '' : `：${detected.detail}`}` }
          : {})
        : { detail: result.detail ?? '安装脚本执行失败' }),
      ...(detected.found ? { executable: detected.found.executable, version: detected.found.version } : {}),
      inspection: await inspect(callPlugin),
    }
  }

  const reconcile = async (callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<void> => {
    const call = channel(callPlugin)
    const target = await icodeTarget(call, declaredIcodeConfigRoot, !attributionEnabled(), targets, options)
    if (attributionEnabled()) {
      if (target) await removeGitAiHooks(call, target)
      return
    }
    if (!target) return
    const detected = await detect()
    if (!detected.found) {
      await removeGitAiHooks(call, target)
      return
    }
    const handlerPath = await writeGitAiHookHandler(dataDir)
    await registerGitAiHooks(call, target, { binary: detected.found.executable, handlerPath })
  }

  return { attributionEnabled, inspect, install, installHooks, removeHooks, uninstall, reconcile }
}
