// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { attachConfigurationOperations } from '@icode-teams/internal-agent-adapter-ui'
import { shareConfigurationRequests } from '@icode-teams/internal-agent-adapter-ui'
import { readAttachments, mountRemoval } from '@icode-teams/internal-agent-adapter-ui'
import { chrysConfigurationPort } from './configuration-port.js'
import type { Context } from '@deepseek-ai/cordis'
import { UI_OBSERVATION_API_VERSION, ui } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, agentCategories, type AgentUiAdapterContext, type AgentUiAdapter, type AgentUiInstance, type AgentCategorySummary, type AgentCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { skillInventoryCounts } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { upgradeBlocked, upgradeRunning, needsInstallationCheck, type ChrysRuntimeStatus } from '../../shared/chrys.js'
import { HEADLESS_LINUX_ICODE_GUIDANCE } from '@icode-teams/internal-agent-domain/linux-guidance'
import type { ChrysConfigurationInventory, ChrysConfigurationTarget } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { mount as mountLifecycle } from './lifecycle.js'
import { mountIcodeAdoption } from './adoption.js'
import { isIcodeInstanceAttached } from './adoption-existing.js'
import { mountUpgradeTask } from './upgrade-task.js'
import { UpgradeController } from './upgrade-controller.js'
import { upgradeSummary } from './upgrade-presentation.js'
import { UpdateCheck } from './update-check.js'
import { supportsTwoLevelSkillDiscovery, usesWorkdirSettingsApi } from '../version.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_OBSERVATION_API_VERSION
export const agentUiApi = AGENT_UI_API
export const contributions = []
export default function adapterUi(_ctx: Context) {}

interface TerminalContext { cwd: string; terminals: Array<{ id: string; name: string }>; selectedTerminal?: string; mode: 'terminal' | 'instructions'; hostname: string; user: string; terminalError?: string }
const categoryText: Record<string, [string, string]> = { agent: ['Agent', '角色、指令与模型关联'], model: ['Model', '服务商、模型与连接参数'], skill: ['Skill', '能力说明与本地资源'], mcp: ['MCP', '按所属 Agent 管理 Server'], hook: ['Hook', '事件与执行配置'], plugin: ['Plugin', '当前接口暂未提供管理能力'] }

const normalizeConfigKey = (path: string, platform: string) => platform.startsWith('windows-') ? path.replaceAll('/', '\\').toLowerCase() : path

export function createAgentUi(context: AgentUiAdapterContext): AgentUiAdapter {
  const abort = new AbortController(); context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  let lastStatus: ChrysRuntimeStatus | undefined
  let attachment: Awaited<ReturnType<typeof readAttachments>>
  const updateCallbacks = new Map<string, () => void>()
  const changed = (status: ChrysRuntimeStatus | undefined) => {
    if (!status) return
    const runtimeChanged = JSON.stringify({ ...status, maintenance: undefined, maintenanceByEntry: undefined }) !== JSON.stringify({ ...lastStatus, maintenance: undefined, maintenanceByEntry: undefined })
    lastStatus = status
    if (runtimeChanged) context.changed()
    else for (const notify of updateCallbacks.values()) notify()
  }
  const upgrade = new UpgradeController(context.call, async () => {
    await context.refreshEnvironment?.()
    const { status } = await context.call<{ status: ChrysRuntimeStatus }>({ action: 'status', fresh: true })
    if (!abort.signal.aborted) changed(status)
    return status
  })
  const updates = new UpdateCheck(context.call, status => {
    if (abort.signal.aborted || !lastStatus) return
    lastStatus = {
      ...lastStatus,
      maintenance: status.maintenance,
      ...(status.maintenanceByEntry ? { maintenanceByEntry: { ...lastStatus.maintenanceByEntry, ...status.maintenanceByEntry } } : {}),
    }
    for (const notify of updateCallbacks.values()) notify()
  })
  const updateAction = (status: ChrysRuntimeStatus, installation: NonNullable<ChrysRuntimeStatus['discovery']>['installations'][number]) => {
    const viewed = updates.view(status, installation.entry)
    if (installation.error || installation.method === 'external' || installation.method === 'managed-runtime' || status.discovery?.state === 'failed') return {}
    const maintenance = viewed.maintenanceByEntry?.[installation.entry] ?? viewed.maintenance
    if (maintenance?.state === 'failed') return { updateLabel: '检查更新失败' }
    const version = maintenance?.availableVersion
    if (maintenance?.state !== 'idle' || !version || !installation.version || version.localeCompare(installation.version, undefined, { numeric: true }) <= 0) return {}
    if (installation.method === 'uv' || upgradeBlocked(upgrade.current.snapshot?.operation)) return { updateLabel: `可更新至 ${version}` }
    return {
      updateLabel: `升级至 ${version}`,
      async update() {
        const { status: live } = await context.call<{ status: ChrysRuntimeStatus }>({ action: 'status', fresh: true })
        const entry = live.discovery?.installations.find(item => item.entry === installation.entry)
        if (live.discovery?.state === 'failed' || !entry || entry.error || entry.entry !== installation.entry || entry.target !== installation.target
          || entry.version !== installation.version || entry.method !== installation.method || upgradeBlocked(live.operation) || abort.signal.aborted) {
          throw new Error('安装状态已变化，请重新检查升级目标')
        }
        await upgrade.start({ version, expectedEntry: installation.entry })
      },
    }
  }
  return {
    watchMaintenance(listener) {
      return upgrade.subscribe(view => {
        const task = upgrade.taskFor()
        const installedCount = view.runtime?.discovery?.installations.length ?? 0
        if (!task?.visible || !attachment || task.target && !isIcodeInstanceAttached(attachment, task.target, installedCount, view.runtime?.discovery?.selected, view.runtime?.discovery?.missingSelected)) { listener(undefined); return }
        const { instance } = task
        const operation = view.pending ? undefined : task.operation
        const syncing = Boolean(operation && upgrade.syncing)
        const presentation = operation ? upgradeSummary(operation, syncing, view.error) : { title: view.pending ? '升级请求待核对' : '升级未开始', detail: view.requestError ? '请重新检查版本后再试。' : '', tone: 'warning' as const }
        const separate = !instance && (installedCount || attachment.legacyRemoved)
        listener({
          instanceId: instance ?? 'not-installed',
          ...(separate ? { standalone: { label: 'iCode · 上次升级', mount: (panel: HTMLElement) => mountUpgradeTask(panel, upgrade, undefined, null) } } : {}),
          cancel: operation && !syncing && view.snapshot?.actions.cancel ? () => upgrade.control('cancel', undefined, operation.id) : undefined,
          dismiss: operation && upgrade.dismissible ? () => upgrade.dismiss(operation.id) : undefined,
          title: view.error && !syncing ? '升级状态读取失败' : presentation.title,
          detail: view.error ?? (view.pending ? `正在查询升级至 ${view.pending.version} 的请求` : presentation.detail),
          tone: view.error ? 'warning' : presentation.tone,
          blocking: Boolean(syncing || view.error || view.pending || upgradeBlocked(operation)),
        })
      })
    },
    async loadInstances(options) {
      const [{ status: discovered }, { context: terminal }, attachments] = await Promise.all([context.call<{ status: ChrysRuntimeStatus }>({ action: 'status', ...(options?.fresh ? { fresh: true } : {}) }), context.terminal<{ context: TerminalContext }>({ action: 'terminal.list' }), readAttachments(context)])
      lastStatus = discovered
      attachment = attachments
      updateCallbacks.clear()
      upgrade.setRuntime(discovered)
      await upgrade.refresh()
      const status = upgrade.current.runtime ?? discovered
      const installed = status.discovery?.installations ?? []
      const attachedInstallations = installed.filter(item => isIcodeInstanceAttached(attachment, item.entry, installed.length, status.discovery?.selected, status.discovery?.missingSelected))
      const removedInstallations = installed.filter(item => attachment.removed.includes(item.entry))
      const instances: AgentUiInstance[] = []
      const detached = (installation: (typeof installed)[number]): AgentUiInstance => {
        const reattach = async () => {
          await context.call({ action: 'attachment.add', id: installation.entry })
          context.changed()
        }
        const methodText = installation.method === 'external' ? '外部安装' : installation.method === 'managed-runtime' ? '工件绑定安装' : installation.method === 'teams-legacy' ? '独立安装' : installation.method === 'uv' ? 'uv 工具安装' : 'PyApp 安装'
        return {
          id: installation.entry, name: `iCode · ${installation.version ?? '版本未知'}`, kind: methodText, state: '未接入 Teams',
          version: installation.version, path: installation.entry, identity: `${terminal.hostname} · ${terminal.user}`,
          attachLabel: '重新接入', attach: reattach,
          facts: [['运行设备', terminal.hostname], ['系统用户', terminal.user], ['安装形式', methodText], ['程序位置', installation.entry], ['当前版本', installation.version ?? '未知']].map(([label, value]) => ({ label, value })),
          categories: agentCategories.map(category => ({ category, label: categoryText[category][0], description: categoryText[category][1], unavailableReason: '该安装尚未接入 Teams' })),
          startup: {
            cwd: terminal.cwd, terminals: terminal.terminals, selectedTerminal: terminal.selectedTerminal,
            launchLabel: '启动 iCode', hint: '接入后可在此启动当前 iCode。', disabledReason: '该安装尚未接入 Teams',
            async chooseDirectory() { throw new Error('该安装尚未接入 Teams') },
            async selectTerminal() { throw new Error('该安装尚未接入 Teams') },
            async launch() { throw new Error('该安装尚未接入 Teams') },
          },
          mountConfiguration(container) {
            const note = document.createElement('p')
            note.className = ui.note
            note.textContent = '该安装尚未接入 Teams。接入后可在此管理 Agent、Model、Skill、MCP 与 Hook。'
            container.replaceChildren(note)
            return { activate() {}, selectCategory() {}, hasDrafts: () => false, isBusy: () => false, getTargetLabel: () => undefined, dispose() {} }
          },
          mountMaintenance(container) {
            const note = document.createElement('p')
            note.className = ui.note
            note.textContent = '仅从 Teams 移除了接入；原生安装、配置、会话和正在运行的进程都保留。'
            const button = document.createElement('button')
            button.type = 'button'; button.className = ui.buttonPrimary; button.textContent = '重新接入'
            button.addEventListener('click', () => void reattach().catch(error => { note.textContent = failureMessage(error) }))
            container.replaceChildren(note, button)
            return () => container.replaceChildren()
          },
        }
      }
      if (!installed.length) {
        if (!attachment.legacyRemoved) {
          const unavailableReason = status.discovery?.state === 'failed' ? status.discovery.error ?? 'iCode 原生探测失败，请重新检查' : '请先接入实例并确认原生配置目录'
          const stateText = status.discovery?.state === 'failed' ? '探测失败'
            : status.discovery?.missingSelected ? '尚未安装 · 上次接入路径已不存在，可重新安装' : '尚未安装'
          instances.push({
            id: 'not-installed', name: 'iCode', ...(status.discovery?.state !== 'failed' ? { installLabel: '安装 iCode' } : {}), kind: '本机安装', state: stateText,
            identity: `${terminal.hostname} · ${terminal.user}`,
            facts: [{ label: '运行设备', value: terminal.hostname }, { label: '系统用户', value: terminal.user }, { label: '程序位置', value: status.discovery?.missingSelected ? status.discovery.selected ?? '尚未接入' : '尚未接入' }, ...(status.discovery?.missingSelected ? [{ label: '记录状态', value: `上次接入的 ${status.discovery.selected ?? '实例'} 已不在本机（可能已被卸载）；记录保留，可重新安装或接入其他实例` }] : [])],
            categories: agentCategories.map(category => ({ category, label: categoryText[category][0], description: categoryText[category][1], unavailableReason: category === 'plugin' ? '当前 iCode 接口尚未提供 Plugin 管理能力' : unavailableReason })),
            startup: {
              cwd: terminal.cwd, terminals: terminal.terminals, selectedTerminal: terminal.selectedTerminal, launchLabel: terminal.mode === 'instructions' ? '启动指引' : '启动 iCode', hint: '',
              disabledReason: status.discovery?.state === 'failed' ? status.discovery.error ?? 'iCode 原生探测失败，请重新检查' : status.discovery?.missingSelected ? '上次接入的 iCode 已不在本机，请重新安装或接入其他实例' : '请先安装或接入 iCode',
              chooseDirectory: cwd => context.terminal({ action: 'terminal.choose-directory', cwd: cwd ?? terminal.cwd }),
              async selectTerminal(value) { await context.terminal({ action: 'terminal.select', terminal: value }); terminal.selectedTerminal = value },
              async launch() { throw new Error('请先安装或接入 iCode') },
            },
            mountConfiguration(container) {
              const note = document.createElement('p'); note.className = ui.note; note.textContent = unavailableReason; container.replaceChildren(note)
              return { activate() {}, selectCategory() {}, hasDrafts: () => false, isBusy: () => false, getTargetLabel: () => undefined, dispose() { container.replaceChildren() } }
            },
            mountMaintenance(container, child) {
              return mountLifecycle(container, child, changed, { view: 'maintenance', refreshEnvironment: context.refreshEnvironment, request: context.call, upgrade, updates, instanceEntry: null })
            },
          })
        }
        return instances
      }
      if (attachedInstallations.length === 0 && removedInstallations.length === 0) {
        instances.push({
          id: 'unattached-multiple', name: 'iCode', kind: '本机发现', state: status.discovery?.missingSelected ? '原实例已失效' : '未接入 Teams',
          identity: `${terminal.hostname} · ${terminal.user} · 发现 ${installed.length} 个本机安装`,
          attachLabel: '接入已有 iCode',
          facts: [
            { label: '运行设备', value: terminal.hostname },
            { label: '系统用户', value: terminal.user },
            { label: '已发现安装', value: installed.map(item => `${item.version ?? '版本未知'} (${item.entry})`).join('；') },
            ...(status.discovery?.missingSelected ? [{ label: '记录状态', value: `上次接入的 ${status.discovery.selected ?? '实例'} 已不在本机（可能已被卸载）；记录保留，可重新安装或接入其他实例` }] : []),
          ],
          categories: agentCategories.map(category => ({ category, label: categoryText[category][0], description: categoryText[category][1], unavailableReason: '请通过「添加 Agent」接入本机 iCode 实例' })),
          startup: {
            cwd: terminal.cwd, terminals: terminal.terminals, selectedTerminal: terminal.selectedTerminal,
            launchLabel: '启动 iCode', hint: '', disabledReason: '请先接入至少一个本机 iCode 实例',
            async chooseDirectory() { throw new Error('请先接入至少一个本机 iCode 实例') },
            async selectTerminal() { throw new Error('请先接入至少一个本机 iCode 实例') },
            async launch() { throw new Error('请先接入至少一个本机 iCode 实例') },
          },
          mountConfiguration(container) {
            const note = document.createElement('p'); note.className = ui.note; note.textContent = '请通过「添加 Agent」接入本机 iCode 实例。'; container.replaceChildren(note)
            return { activate() {}, selectCategory() {}, hasDrafts: () => false, isBusy: () => false, getTargetLabel: () => undefined, dispose() { container.replaceChildren() } }
          },
          mountMaintenance(container) {
            const note = document.createElement('p'); note.className = ui.note; note.textContent = `本机检测到 ${installed.length} 个 iCode 安装，请点击「接入已有 iCode」或页头「添加 Agent」选择接入。`; container.replaceChildren(note)
            return () => container.replaceChildren()
          },
        })
        return instances
      }
      const configRootPeers = new Map<string, typeof attachedInstallations>()
      for (const item of attachedInstallations) {
        const configPath = item.paths.config?.confidence === 'verified' ? item.paths.config.path : undefined
        if (!configPath) continue
        const key = normalizeConfigKey(configPath, status.platform)
        const bucket = configRootPeers.get(key) ?? []
        bucket.push(item)
        configRootPeers.set(key, bucket)
      }
      for (const installation of attachedInstallations) {
        const configurationBlocked = () => {
          const op = upgrade.current.snapshot?.operation
          const owner = status.operation?.id === op?.id ? status.operationOwner ?? op?.installationEntry : op?.installationEntry
          return upgradeRunning(op) || needsInstallationCheck(op) && (!owner || owner === installation.entry)
        }
        const detachedLauncher = status.discovery?.state !== 'failed' && !installation.error && !status.installed && status.discovery?.selected === installation.entry
        const target: ChrysConfigurationTarget | undefined = status.discovery?.state !== 'failed' && !detachedLauncher && installation.version && installation.paths.config?.confidence === 'verified' && installation.paths.config.path && !installation.error ? { entry: installation.entry, target: installation.target, version: installation.version, configRoot: installation.paths.config.path, ...(installation.runtimeBindingDigest ? { runtimeBindingDigest: installation.runtimeBindingDigest } : {}) } : undefined
        const unavailableReason = installation.error ?? (status.discovery?.state === 'failed' ? status.discovery.error : undefined)
          ?? (detachedLauncher ? 'iCode 启动器已不在本机，请重新接入' : !installation.version ? '尚未确认 iCode 版本，请检查状态后重试' : '无法确认该实例的配置目录，请检查状态后重试')
        const categories: AgentCategorySummary[] = agentCategories.map(category => ({ category, label: categoryText[category][0], description: target && category !== 'plugin' && !configurationBlocked() ? '正在读取配置摘要…' : categoryText[category][1], ...(category === 'plugin' ? { unavailableReason: '当前 iCode 接口尚未提供 Plugin 管理能力' } : !target ? { unavailableReason } : {}) }))
        const instanceId = installation.entry
        const stateText = status.discovery?.state === 'failed' || installation.error ? '探测失败' : `已安装 · ${installation.version ?? '版本未知'}`
        const sharedConfiguration = target?.configRoot
          ? (configRootPeers.get(normalizeConfigKey(target.configRoot, status.platform)) ?? [])
            .filter(other => other.entry !== installation.entry)
            .map(other => `iCode ${other.version ?? ''} · ${other.entry}`.trim())
          : undefined
        const boundRequest = async <T>(command: Record<string, unknown>): Promise<T> => {
          const value = await context.call<T>(command)
          if (command.action === 'status') {
            const result = value as { status: ChrysRuntimeStatus }
            if (!result.status.discovery?.installations.some(item => item.entry === installation.entry)) throw new Error('维护所属 iCode 实例已不在本机，请关闭弹窗并刷新状态')
          }
          return value
        }
        const configurationRequest = shareConfigurationRequests(context.call)
        let workingDirectory = terminal.cwd
        let directoryGeneration = 0, summaryGeneration = 0
        const inventoryReads = new Map<string, Promise<ChrysConfigurationInventory>>()
        const readInventory = (cwd: string, fresh = false, category?: 'agent'|'model'|'skill'|'hook', fileOnly = false) => {
          const key = `${cwd}\u0000${category??'all'}\u0000${fresh ? 'fresh' : ''}\u0000${fileOnly}`
          let reading = inventoryReads.get(key)
          if (!reading) {
            reading = configurationRequest<{ inventory: ChrysConfigurationInventory }>({ action: 'chrys.configuration.list', target, ...(fileOnly?{readMode:'file'}:{}), ...(category?{category}:{}), ...(category===undefined||category==='skill'||category==='hook'&&usesWorkdirSettingsApi(target?.version)?{cwd}:{}), ...(fresh ? { fresh: true } : {}) })
              .then(result => result.inventory).finally(() => { inventoryReads.delete(key) })
            inventoryReads.set(key, reading)
          }
          return reading
        }
        const applyInventory = (inventory: ChrysConfigurationInventory, only?: AgentCategory) => {
          for (const summary of categories) {
            const category = summary.category
            if (category === 'plugin' || only && category !== only) continue
            summary.unavailableReason = undefined
            const resources = inventory.resources.filter(item => item.kind === category)
            summary.count = category === 'mcp' ? undefined : category === 'hook' ? resources.reduce((sum, item) => sum + (item.hookCount ?? 0), 0) : resources.length
            summary.description = categoryText[category][1]
            if (category === 'hook' && resources.some(item => item.hookError)) { summary.count = undefined; summary.description = 'Hook 文件无法解析 · 打开原生文件修正' }
            if (category === 'skill') {
              const disabledRoles = inventory.resources.filter(item => item.kind === 'agent' && item.sharedUserSkillsDisabled === true)
              const counts = skillInventoryCounts(resources.map(item => ({ id: item.key, skill: item.skill })))
              summary.count = counts.count
              summary.counts = counts.sources > counts.count ? [{ label: 'Skill', count: counts.count }, { label: '来源', count: counts.sources }] : undefined
              summary.description = `本地 Skill 与发现范围${disabledRoles.length ? ` · ${disabledRoles.map(item => item.name).join('、')} 已关闭加载用户共享 Skill` : ''}`
            }
            if (category === 'model') {
              const modelDefault = inventory.modelDefault
              const defaultModel = modelDefault?.key ? resources.find(item => item.key === modelDefault.key) : undefined
              summary.description = defaultModel ? `用户默认：${defaultModel.name} · 角色可单独绑定模型` : modelDefault?.selector ? `用户默认：${modelDefault.selector}（未匹配到模型配置）` : modelDefault ? '未指定用户默认模型 · 角色可单独绑定模型' : categoryText.model[1]
            }
          }
        }
        const configurationPort = target ? chrysConfigurationPort(target, configurationRequest) : undefined
        if (configurationPort) attachConfigurationOperations(configurationPort, context.call)
        const summaryPort = target ? chrysConfigurationPort(target, configurationRequest) : undefined
        let summaryUpdated: (() => void) | undefined
        const instance: AgentUiInstance = {
          id: instanceId, name: 'iCode', kind: installation.method, state: stateText, version: installation.version, path: installation.entry,
          identity: `${terminal.hostname} · ${terminal.user}${installation.version ? ` · ${installation.version}` : ''}`,
          ...(sharedConfiguration?.length ? { sharedConfiguration } : {}),
          ...updateAction(status, installation),
          async refreshSummary(updated, fresh) {
            summaryUpdated = updated
            if (!installation.version || status.discovery?.state === 'failed' || configurationBlocked()) return
            const generation = ++summaryGeneration, directory = directoryGeneration, queryDirectory = workingDirectory
            if (target) await Promise.all((['agent','model','skill','mcp','hook'] as const).map(async category => {
              const summary = categories.find(row => row.category === category)!
              summary.loading = true; delete summary.loadError; updated()
              try {
                if (category === 'mcp') {
                  const resources = await summaryPort!.list('mcp', queryDirectory, fresh)
                  if (abort.signal.aborted || generation !== summaryGeneration || directory !== directoryGeneration) return
                  summary.count = resources.length; summary.countLabel = '配置'; summary.description = categoryText.mcp[1]
                } else {
                  const value = await readInventory(queryDirectory, fresh, category, category === 'skill')
                  if (abort.signal.aborted || generation !== summaryGeneration || directory !== directoryGeneration) return
                  applyInventory(value, category); summary.countLabel = category === 'skill' ? '声明' : '配置'
                }
                summary.readAt = new Date().toISOString()
              } catch (error) { if (!abort.signal.aborted && generation === summaryGeneration && directory === directoryGeneration) { delete summary.count; summary.loadError = failureMessage(error) } }
              finally { if (!abort.signal.aborted && generation === summaryGeneration && directory === directoryGeneration) { summary.loading = false; updated() } }
            }))
            const active = () => !abort.signal.aborted && generation === summaryGeneration && directory === directoryGeneration
            const skill = categories.find(row => row.category === 'skill')!
            if (supportsTwoLevelSkillDiscovery(target?.version) && active() && !skill.loadError) {
              try { const value = await readInventory(queryDirectory, fresh, 'skill'); if (!active()) return; applyInventory(value, 'skill'); skill.readAt = value.readAt; if (value.issues?.length) skill.description += ' · ' + value.issues.map(issue => issue.message).join('；') }
              catch (error) { if (!active()) return; skill.description += ' · 原生发现未完成：' + (failureMessage(error)) }
              updated()
            }
          },
          async setWorkingDirectory(cwd, updated, fresh) {
            workingDirectory = cwd
            ++directoryGeneration
            if (!target) return
            await instance.refreshSummary?.(updated, fresh)
          },
          facts: [
            { label: '运行设备', value: terminal.hostname },
            { label: '系统用户', value: terminal.user },
            { label: '程序位置', value: installation.entry },
            { label: '实际程序', value: installation.target },
            { label: '配置目录', value: target?.configRoot ?? '尚未确认' },
            { label: '接入方式', value: installation.method },
          ],
          categories,
          startup: {
            cwd: terminal.cwd, terminals: terminal.terminals, selectedTerminal: terminal.selectedTerminal, launchLabel: terminal.mode === 'instructions' ? '启动指引' : '启动 iCode',
            hint: terminal.mode === 'instructions' ? (status.platform.startsWith('linux-') ? `${HEADLESS_LINUX_ICODE_GUIDANCE}也可点击「启动指引」查看本实例启动命令。` : '读取当前实例的启动命令，在该设备终端执行。') : '',
            disabledReason: status.discovery?.state === 'failed' ? status.discovery.error ?? 'iCode 原生探测失败，请重新检查' : installation.error ?? terminal.terminalError,
            chooseDirectory: cwd => context.terminal({ action: 'terminal.choose-directory', cwd: cwd ?? terminal.cwd }),
            async selectTerminal(value) { await context.terminal({ action: 'terminal.select', terminal: value }); terminal.selectedTerminal = value },
            launch: input => context.terminal({ action: 'terminal.launch', adapterId: 'chrys', instanceId, ...input }),
          },
          ...(configurationPort ? { configurationPort } : {}),
          mountConfiguration(container) {
            const note = document.createElement('p')
            note.className = ui.note
            note.textContent = '当前 iCode 接口尚未提供 Plugin 管理能力'
            container.replaceChildren(note)
            return { activate() {}, selectCategory() {}, hasDrafts: () => false, isBusy: () => false, getTargetLabel: () => target?.entry, dispose() { container.replaceChildren() } }
          },
          mountMaintenance(container, child) {
            const disposeLifecycle = mountLifecycle(container, child, changed, { view: 'maintenance', refreshEnvironment: context.refreshEnvironment, request: boundRequest, upgrade, updates, instanceEntry: installation.entry })
            const view = container.querySelector<HTMLElement>('[data-lifecycle-view=maintenance]')
            const disposeRemoval = view ? mountRemoval(view, context, instanceId, 'iCode') : () => {}
            return () => { disposeRemoval(); disposeLifecycle(); container.replaceChildren() }
          },
        }
        updateCallbacks.set(installation.entry, () => {
          const action = updateAction(lastStatus!, installation)
          instance.updateLabel = action.updateLabel
          instance.update = action.update
          summaryUpdated?.()
        })
        instances.push(instance)
      }
      for (const installation of removedInstallations) {
        instances.push(detached(installation))
      }
      const primaryEntry = attachedInstallations.find(item => !(status.installed === false && status.discovery?.selected === item.entry))?.entry
      updates.read(status, Boolean(primaryEntry), options?.fresh, primaryEntry)
      return instances
    },
    mountInstallation(container, child, updated) {
      return mountIcodeAdoption(container, context, child, updated, changed, 'install', upgrade)
    },
    mountAdoption(container, child, updated) {
      return mountIcodeAdoption(container, context, child, updated, changed, 'existing', upgrade)
    },
    dispose() { abort.abort(); updates.dispose(); upgrade.dispose() },
  }
}
