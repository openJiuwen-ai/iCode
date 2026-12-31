// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { upgradeRunning, needsInstallationCheck } from '../shared/chrys.js'
import { operationEntries, operationOwnsEntry, sameInstallationEntry, type OperationPaths } from './installation-path.js'
import { configurationCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { lstat, realpath, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { withIcodeConfigurationLock, type IcodeConfigurationLease } from './process-ownership.js'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { ChrysConfigurationRuntimeStatus, ChrysConfigurationCommand } from '@icode-teams/internal-agent-domain/chrys-configuration'
import type { ChrysConfigurationTarget } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { chrysConfiguration, isConfigurationRead } from './configuration/configuration.js'
import { installationNativeProfileSource, type ConfigurationProfileSource } from './configuration/native-profiles.js'
import { installationConfigurationParser } from './configuration/native-parser.js'
import { readonlyNativeSkillCatalog } from './readonly-skill-catalog.js'
import { nativeSkillCatalog, type NativeSkillReader } from './configuration/native-skills.js'
import { supportsTwoLevelSkillDiscovery } from './version.js'

async function protectsConfiguration(op: NonNullable<ChrysConfigurationRuntimeStatus['operation']> & OperationPaths, target: ChrysConfigurationTarget, discovery: ChrysConfigurationRuntimeStatus['discovery'], readonly = false) {
  const entries = operationEntries(op)
  if (!entries.length || await operationOwnsEntry(op, target.entry)) return true
  if (readonly) return false
  const shared = op.proof?.dataPaths?.config ?? op.recoveryTarget?.dataPaths?.config
    ?? discovery?.installations.find(item => entries.includes(item.entry))?.paths.config?.path
  return Boolean(shared && await sameInstallationEntry(shared, target.configRoot))
}

export async function withSelectedChrys<T>(
  target: ChrysConfigurationTarget,
  _dataDir: string,
  readStatus: () => Promise<{status:ChrysConfigurationRuntimeStatus}>,
  work: (environment: Record<string,string>, status: ChrysConfigurationRuntimeStatus, lease?: IcodeConfigurationLease)=>Promise<T>,
  options: { readonly?: boolean } = {},
) {
      if (!('entry' in target)) throw new Error('iCode configuration target is invalid')
      const value = await readStatus()
      const status = value.status
      const item = status.discovery?.installations.find(item => item.entry === target.entry)
      if (status.discovery?.state === 'failed' || !item || item.error || !item.environment
        || item.runtimeBindingDigest !== target.runtimeBindingDigest
        || item.entry !== target.entry || item.target !== target.target || item.version !== target.version
        || item.paths.config?.confidence !== 'verified' || item.paths.config.path !== target.configRoot
        || await realpath(item.entry) !== target.target) throw new Error('iCode instance or configuration changed; inspect the selected installation again')
      const op = status.operation
      if (upgradeRunning(op) || op && needsInstallationCheck(op) && await protectsConfiguration(op, target, status.discovery, options.readonly))
        throw new Error('此 iCode 正在维护或需要检查，请在实例管理中查看任务。')
      await mkdir(target.configRoot, { recursive: true, mode: 0o700 })
      const rootInfo = await lstat(target.configRoot)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('iCode configuration root must be a regular directory')
      if (options.readonly) return await work(item.environment, status)
      const unlock = await acquireFileLock(join(target.configRoot, '.teams-configuration.lock'))
      try {
        if (item.method === 'external' || item.method === 'managed-runtime') return await work(item.environment, status)
        return await withIcodeConfigurationLock(item.entry, lease => work(item.environment!, status, lease))
      } finally { await unlock() }
}

export async function configureSelectedChrys(checked: ChrysConfigurationCommand, dataDir: string, readStatus: () => Promise<{status:ChrysConfigurationRuntimeStatus}>) {
  const readonly = isConfigurationRead(checked) || checked.action === 'chrys.configuration.skill-open'
  return await configurationCommand(checked,async delegating=>withSelectedChrys(checked.target, dataDir, readStatus, async (environment, status, lease) => {
    const installation = status.discovery?.installations.find(item => item.entry === checked.target.entry)
    const needsAgents = checked.action === 'chrys.configuration.mcp' || checked.action === 'chrys.configuration.delete' && (checked.kind === 'agent' || checked.kind === 'model')
      || checked.action === 'chrys.configuration.list' && (!checked.category || checked.category === 'agent' || checked.category === 'skill')
      || checked.action === 'chrys.configuration.skill-open'
      || 'kind' in checked && (checked.kind === 'agent' || checked.kind === 'skill')
    let source: ConfigurationProfileSource | undefined
    if (needsAgents && installation) {
      try { source = await installationNativeProfileSource(installation) }
      catch {
        source = { unavailable: true }
      }
    }
    const parser = installation && !('readMode' in checked && checked.readMode === 'file') ? await installationConfigurationParser(installation as Parameters<typeof installationConfigurationParser>[0], isConfigurationRead(checked) ? 3500 : 20_000) : undefined
    const skills: NativeSkillReader | undefined = installation && supportsTwoLevelSkillDiscovery(installation.version)
      ? async (cwd, role, signal) => nativeSkillCatalog(await readonlyNativeSkillCatalog(join(dataDir, 'skill-catalog'), installation as Parameters<typeof readonlyNativeSkillCatalog>[1], cwd, role, { allowWarnings: true, fresh: 'fresh' in checked && checked.fresh, signal })) : undefined
    delegating()
    return await chrysConfiguration(checked, environment, undefined, undefined, source, parser, skills, lease)
  }, { readonly }))
}
