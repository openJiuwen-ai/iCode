// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat,readFile,readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { PlatformUpdateState } from '../../../../shared/installation-contracts/platform-update-state.js'
import type { ClientEnvironmentStateOwner } from '../../../application/contracts/environment-state.js'
import type { InstallationTransaction } from '../../../updates/contracts/installation.js'
import { checkedInstallationTarget,commitInstallationJson } from '../../../updates/src/installation-state.js'
import { readProductInstallation } from '../../../installation/src/product-installation.js'
import { productVersionState } from '../../../../../engineering/release/contracts/product-release.js'

export async function readClientProductVersion(dataDir: string, components: ComponentState[]) {
  return productVersionState(await readProductInstallation(dataDir), components)
}
async function present(path: string) {
  try { await lstat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

export async function readLegacyClientUpdate(dataDir: string, nodeId: string) {
  let text: string
  try { text = await readFile(join(dataDir, 'client-update.json'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const saved = JSON.parse(text) as { schema: number; current?: { target: InstallationTransaction['target']; phase: string; activationStarted?: boolean; error?: string }; protectedComponentIds?: string[]; lastExecution?: PlatformUpdateState['execution'] }
  if (saved.schema === 2) return
  if (saved.schema !== 1) throw new Error('unknown client update journal; full repair is required')
  const current = saved.current
  if (!current) return
  checkedInstallationTarget(current.target, nodeId)
  if (!['preparing', 'prepared', 'applying', 'applied', 'rolled-back', 'failed', 'cancelled'].includes(current.phase)
    || saved.protectedComponentIds !== undefined && (!Array.isArray(saved.protectedComponentIds) || saved.protectedComponentIds.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)))) throw new Error('invalid legacy update protection')
  if (['applied', 'rolled-back', 'cancelled'].includes(current.phase) && !saved.protectedComponentIds?.length) return
  const state: PlatformUpdateState = { planId: current.target.id, requiresConfirmation: false,
    restartTarget: { id: current.target.id, phase: 'failed', error: current.error ?? '旧升级未完成，请运行完整安装修复。' },
    ...(saved.lastExecution ? { execution: saved.lastExecution } : {}), items: current.target.releases.map(release => ({ componentId: release.componentId, version: release.version, phase: 'failed', error: current.error })) }
  return { state, blocked(facts: ComponentState[]) {
    if (current.phase === 'applying' && current.activationStarted) return true
    return (saved.protectedComponentIds ?? []).some(id => {
      const target = current.target.releases.find(release => release.componentId === id), component = facts.find(component => component.id === id), installed = component?.installation
      if (!target || !installed?.enabled || !installed.artifactSha256 || component?.health !== 'healthy' || component.version !== installed.version) return true
      const order = compareReleaseVersions(installed.version, target.version)
      return order < 0 || order === 0 && installed.artifactSha256 !== target.sha256
    })
  } }
}
export const controlEnvironmentState: ClientEnvironmentStateOwner = {
  files: ['host-deployment.json', 'deployment-plans', 'deployment-results', 'operations.json'],
  async assertIdle(dataDir) {
  const files = [join(dataDir, 'host-deployment.json')]
  const plans = join(dataDir, 'deployment-plans')
  if (await present(plans)) for (const id of await readdir(plans)) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('本地部署计划目录无效')
    if (!await present(join(plans, id, 'host-deployment.json'))) throw new Error('本地部署计划文件缺失')
    files.push(join(plans, id, 'host-deployment.json'))
  }
  for (const file of files) {
    if (!await present(file)) continue
    const state = JSON.parse(await readFile(file, 'utf8')) as { phase: string } | null
    if (state === null) continue
    if (!['completed', 'rolled-back', 'cancelled'].includes(state.phase)) throw new Error('请先完成、取消或修复现有部署计划，再切换环境')
  }
  },
}

export async function prepareControlReinstallCopy(dataDir: string): Promise<readonly string[]> {
  await lstat(dataDir)
  return ['host-deployment.json', 'deployment-plans', 'client-update-transactions', 'client-update.json', 'platform-updates.json']
}

export async function completeControlReinstall(dataDir: string, previous: InstallationTransaction | undefined, offer: { id: string; planId: string } | undefined) {
  await commitInstallationJson(join(dataDir, 'client-update.json'), { schema: 2, reports: previous && !previous.bootstrap ? [{ targetId: previous.target.id,
    revision: previous.target.revision, phase: ['applied', 'rolled-back', 'failed', 'cancelled'].includes(previous.phase) ? previous.phase : 'cancelled',
    error: previous.error ?? 'superseded by a verified full installation repair' }] : [], ...(offer ? { repair: offer } : {}) })
}
