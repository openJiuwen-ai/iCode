// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import { checkedResourcePageMeta, checkedResourcePageQuery, resourceQueryTextLimit, type ResourcePageMeta } from '../../shared/pagination.js'
import { resourcePagination, resourceSearch } from './resource-pagination.js'
import { matchesPendingMcp, type McpOperationTarget, checkedLocalResourceListPage, type LocalResourceListPage, checkedLocalContentCheck } from '../../shared/local-resource-contract.js'
import { ResourceUiProvider } from './resource-ui-provider.js'
import { McpCreate, mcpEditingForm, newMcpOperationId, type McpUploadResult } from './mcp-create.js'
import { manageMcpPrograms, mcpDirectory } from './mcp-program-manager.js'
import { type McpInstallationView, mcpCopyNotice, mcpDeletionNotice, type McpRemovalChoice } from '../../shared/local-resource-contract.js'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Tabs, Tooltip } from 'antd'
import { firstResourceTab } from './discovery-model.js'
import { SkillDiscovery } from './skill-discovery.js'
import { SkillFiles } from './skill-files.js'
import type { SkillFileCommand, SkillFileSelection, SkillFileView } from '../skill-file-operations.js'
import { discoveryClient, type DiscoveryPageApi, type DiscoveryCommand } from '../../shared/discovery-commands.js'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { UI_BUNDLE_UPLOAD_API_VERSION, actionWarning, confirmAction as confirmUiAction, mountUiOverlay, ui, uiIconSvg, uiMonogramFor, uiToneForKey, type ConfirmActionOptions, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { requireUiState, type UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState, classifyBusinessFailure } from '@icode-teams/plugin-sdk/foundation/identity'
import { resourceInteractionState, refreshResourceResult, StaleResourceInteraction, type InteractionScope } from './interaction-state.js'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET, checkedConfigurationTarget, type SharedSkillDiscovery, configurationApplicationKey, type ResourceApplyView, type ResourceApplyTarget, type ResourceApplyRow, checkedConfigurationLibraryStatus, type ConfigurationLibraryStatus } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedSharedSkillDiscovery, checkedResourceApplyView, checkedLocalApplyResult, checkedAcquisitionResult, checkedSquareAcquisitionPage, checkedMarketAcquisitionPage, type AcquisitionResult, type PendingSync, type MarketAcquisitionPage, type SquareAcquisitionPage, checkedLocalResourcePage, checkedPublication, checkedRemovalResult, checkedRemoveCascadeResult, checkedUpdateCheck, checkedLocalCopyResult, checkedPublishPreparation, checkedPublishReceipt, copyNameError, type CascadeUnapplyStep, type LocalResourcePage, type UpdateBasis, type PublishPreparation, type PublishTarget, type PublishReceipt } from '../../shared/local-resource-contract.js'
import { pathTooltip } from './path-tooltip.js'
import { LocalResourceInfo, ResourceDescription } from './resource-description.js'
import { resourceAddMenu } from './resource-add-menu.js'
import { agentConfigurationLink, myResourcesLink } from '@icode-teams/internal-agent-domain/resource-entry-navigation'
import { configurationSaveLabel, configurationChangeDetails } from './configuration-messages.js'
import { parseChrysApplicationNativeId } from '@icode-teams/internal-agent-domain/chrys-configuration'

import { modelProviders, modelDefaults, modelFormat, modelApiKeyReference, maskModel, normalizeModelValues } from '@icode-teams/internal-agent-domain/chrys-model'
import { parseChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { showModelForm, type ModelFields } from './model-form.js'
import { showPublished, showPublishWizard } from './publish-wizard.js'
import { checkedRestoreHistoryPage, type RestoreHistoryRow, checkedPublicationManagementPage, type PublicationAction, type PublicationManagementCard, type PublicationManagementPage, type PublicationOwnershipChoice, type PublishedResource, type ResourceOwner, type ResourceVisibility } from '@icode-teams/internal-agent-domain/agent-resources'
import type { ResourceRemovalPlan, UnapplyPlan, UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import { describeUnapplyEffects, describeUnapplyPlan, describeUnapplyResult, runApplicationUnapply, unapplyConfirmation } from './application-unapply.js'
import { supportsStructuredModelEditor } from '../../shared/native-template.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_BUNDLE_UPLOAD_API_VERSION
export const uiExtensions = { provides: [], consumes: [accountIdentityState] }
export const contributions: SlotContribution[] = [
  { id: 'agent-resource-market', slot: 'page', hostPage: 'resources', title: '资源广场', icon: 'appstore', layout: 'catalog' },
  { id: 'agent-resource-published', slot: 'page', hostPage: 'publications', title: '我的发布', icon: 'publications' },
  { id: 'agent-resource-local', slot: 'page', hostPage: 'subscriptions', title: '我的资源', icon: 'subscriptions' },
]
type Identity = { account: { userId: string; username: string }; roster: { groups: Array<{ id: string; name: string; myRole: string }> } }
type LocalState = LocalResourcePage
type MarketEntry = Extract<MarketAcquisitionPage, {state:'ok'}>['items'][number]
class ResourceResultUnconfirmed extends Error {}
type ObtainConflict = import('../../shared/local-resource-contract.js').AcquisitionConflict
type ApplyTarget = ResourceApplyTarget
const applicationTargetLabel = (target: ApplyTarget, row?: ResourceApplyRow) => !row ? `${target.name} · 未解析目标`
  : row.applicationTarget !== undefined || target.rows.length > 1 ? `${target.name} · ${row.label}` : target.name
type CatalogResource = LocalState['catalog']['resources'][number]
const labels: Record<string, string> = { agent: 'Agent', model: 'Model', skill: 'Skill', mcp: 'MCP', plugin: 'Agent 插件' }
const marketLabels: Record<string, string> = { ...labels, plugin: 'Plugin' }
type AdapterSummary = { id: string; name: string; toolType?: string }
const CATEGORY_VISUALS: Record<string, { tone: string; icon: 'bot' | 'cpu' | 'sparkles' | 'plug' | 'box' }> = {
  agent: { tone: 'var(--ui-color-cat-4)', icon: 'bot' },
  model: { tone: 'var(--ui-color-cat-3)', icon: 'cpu' },
  skill: { tone: 'var(--ui-color-cat-1)', icon: 'sparkles' },
  mcp: { tone: 'var(--ui-color-cat-2)', icon: 'plug' },
  plugin: { tone: 'var(--ui-color-cat-5)', icon: 'box' },
}
const USERS_ICON_SVG = uiIconSvg('users', 13)
const GRID_VIEW_SVG = uiIconSvg('layout-grid', 14)
const LIST_VIEW_SVG = uiIconSvg('list', 14)
function formatSubscriberCount(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(count)
}
function subscriberCountBadge(doc: Document, count: number | undefined): HTMLSpanElement | null {
  if (typeof count !== 'number') return null
  const badge = doc.createElement('span')
  badge.className = 'arc-sub-count'
  badge.dataset.subscriberCount = String(count)
  badge.title = `${count} 人获取`
  badge.setAttribute('aria-label', `${count} 人获取`)
  badge.innerHTML = `${USERS_ICON_SVG}<span>${formatSubscriberCount(count)}</span>`
  return badge
}
function categoryIconTile(doc: Document, category: string, className = 'resource-icon', size = 16): HTMLSpanElement {
  const visual = CATEGORY_VISUALS[category] ?? CATEGORY_VISUALS.skill
  const tile = doc.createElement('span')
  tile.className = className
  tile.dataset.categoryTile = category
  tile.setAttribute('aria-hidden', 'true')
  tile.style.color = visual.tone
  tile.style.background = `color-mix(in srgb, ${visual.tone} 12%, transparent)`
  tile.style.border = `1px solid color-mix(in srgb, ${visual.tone} 22%, transparent)`
  tile.innerHTML = uiIconSvg(visual.icon, size)
  return tile
}
const formatObtainPlanEntry = (entry: { resource: PublishedResource; version: string; files: string[] }): string =>
  `${entry.resource.name}@${entry.version}（${entry.files.length > 0 ? `${entry.files.length} 个文件` : `${marketLabels[entry.resource.category] ?? labels[entry.resource.category] ?? '资源'}配置`}）`
const serializedTargetTuplePattern = /^\["(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})+","(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})+"\]$/
const formatApplicationTargetWith = (adapterLabels: Readonly<Record<string, string>>, linkTarget: string, entry?: ApplyTarget): string => {
  if (entry) return `${entry.name}（${entry.owner.adapterId}）`
  if (serializedTargetTuplePattern.test(linkTarget)) {
    const [adapterId, instanceId] = JSON.parse(linkTarget) as [string, string]
    const adapter = adapterLabels[adapterId] ?? adapterId
    return `${adapter}（${instanceId}）`
  }
  return ''
}
const longCallTimeoutMs = 600_000
const inlineWarning = (doc: Document): HTMLParagraphElement => { const element = doc.createElement('p'); element.style.display = 'none'; element.style.margin = '0'; element.style.padding = '8px 12px'; element.style.borderRadius = 'var(--ui-radius)'; element.style.background = 'var(--ui-color-danger-soft)'; element.style.color = 'var(--ui-color-danger)'; element.style.fontSize = 'var(--ui-font-size-caption)'; return element }

const versionDescending = (a: string, b: string): number => {
  const left = a.split('.'), right = b.split('.')
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const l = left[index] ?? '', r = right[index] ?? ''
    const diff = l !== '' && r !== '' && Number.isFinite(Number(l)) && Number.isFinite(Number(r))
      ? Number(l) - Number(r)
      : l < r ? -1 : l > r ? 1 : 0
    if (diff !== 0) return diff
  }
  return a < b ? -1 : a > b ? 1 : 0
}
const confirmAction = (options: ConfirmActionOptions) => confirmUiAction({ ...options, autoCopy: false })
function mountResourceOverlay(overlay: HTMLElement, signal: AbortSignal, onClose?: () => void) {
  overlay.dataset.noCopy = ''
  return mountUiOverlay(overlay, signal, onClose)
}
export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  return mountResourcePage(container, context, context.remoteEndpoint ? undefined : discoveryClient)
}

export function mountResourcePage(container: HTMLElement, context: ObservedUiMountContext, discovery?: typeof discoveryClient) {
  const signal = context.signal, doc = container.ownerDocument
  if (!container.hasAttribute('data-no-copy')) {
    container.dataset.noCopy = ''
    signal.addEventListener('abort', () => { delete container.dataset.noCopy }, { once: true })
  }
  const interaction = resourceInteractionState(requireUiState(context), signal)
  let syncHints = new AbortController()
  const hintRoot = (host: HTMLElement, lifetime = syncHints.signal) => {
    const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    lifetime.addEventListener('abort', () => root.unmount(), { once: true })
    return root
  }
  const clearHints = () => {
    syncHints.abort()
    syncHints = new AbortController()
  }
  signal.addEventListener('abort', clearHints, { once: true })
  const resourceDescription = (text: string) => {
    const host = doc.createElement('div'); host.style.display = 'contents'
    const root = hintRoot(host)
    root.render(createElement(ResourceDescription, { text }))
    return host
  }
  const page = context.contributionId
  const mode = page === 'agent-resource-published' ? 'published' : page === 'agent-resource-local' ? 'local' : 'market'
  class LegacyLibraryBlocked extends Error {
    constructor() { super('本机资源库需要升级，本次公共资源操作未执行。') }
  }
  let blockedLibrary: Extract<ConfigurationLibraryStatus, { state: 'legacy' }> | undefined
  let libraryDialogs = new AbortController()
  const localDialogSignal = () => AbortSignal.any([signal, libraryDialogs.signal])
  let libraryEpoch = 0
  let blockedPanel: HTMLElement | undefined
  let publishActionHost: HTMLElement | undefined
  const previousVisibility = new Map<HTMLElement, boolean>()
  const restoreBlockedVisibility = () => {
    for (const [element, hidden] of previousVisibility) element.hidden = hidden
    previousVisibility.clear()
  }
  const restoreLibraryPage = () => {
    blockedLibrary = undefined; libraryEpoch++
    blockedPanel?.remove(); blockedPanel = undefined
    restoreBlockedVisibility(); redrawIdentity()
  }
  const showBlockedLibrary = (status: Extract<ConfigurationLibraryStatus, { state: 'legacy' }>, expanded = false) => {
    const local = mode === 'local'
    blockedLibrary = status
    blockedPanel?.remove()
    if (local) {
      for (const element of container.children) if (element instanceof HTMLElement && element.tagName !== 'STYLE') {
        if (!previousVisibility.has(element)) previousVisibility.set(element, element.hidden)
        element.hidden = true
      }
    } else if (mode === 'published' && publishActionHost) {
      if (!previousVisibility.has(publishActionHost)) previousVisibility.set(publishActionHost, publishActionHost.hidden)
      publishActionHost.hidden = true
    }
    const panel = doc.createElement('section'); panel.className = local ? ui.section : 'resource-upgrade-notice'; panel.setAttribute('data-legacy-library', '')
    const heading = doc.createElement(local ? 'h3' : 'strong')
    heading.textContent = status.pendingBackup ? '本机资源库升级尚未完成' : '本机资源库需要升级'
    const summary = doc.createElement(local ? 'p' : 'span')
    summary.textContent = local ? '升级后即可继续管理本机资源。原有资源、应用关系和 Agent 配置均已保留。'
      : mode === 'market' ? '暂时无法获取、订阅或更新资源。' : '暂时无法发布本机资源或重试发布。'
    const guide = doc.createElement('div'); guide.hidden = true
    const detail = doc.createElement('p')
    detail.textContent = status.pendingBackup ? '上次资源库升级尚未完成，请使用 teams-resource-upgrade Skill 继续升级或恢复备份。'
      : '请联系维护人员，或在安装了 teams-resource-upgrade 技能的助手中请求升级本机资源库。请提供以下路径，无需发送文件内容。'
    const paths = doc.createElement('pre'); paths.style.whiteSpace = 'pre-wrap'; paths.style.overflowWrap = 'anywhere'; paths.textContent = [...status.paths, ...(status.pendingBackup ? [status.pendingBackup] : [])].join('\n')
    guide.append(detail, paths)
    const actions = doc.createElement('div'); actions.className = ui.actions
    const toggle = doc.createElement('button'); toggle.type = 'button'; toggle.className = local ? ui.buttonPrimary : ui.button
    const expandGuide = (expanded: boolean) => {
      guide.hidden = !expanded
      toggle.setAttribute('aria-expanded', String(expanded))
      toggle.textContent = expanded ? '收起升级方法' : '查看升级方法'
    }
    expandGuide(expanded)
    toggle.addEventListener('click', () => expandGuide(guide.hidden))
    const refresh = button('重新检查', async trigger => {
      trigger.textContent = '正在检查…'
      try {
        const fresh = checkedConfigurationLibraryStatus(await call({ action: 'local.legacy-status' }))
        if (panel !== blockedPanel) return
        if (fresh.state === 'legacy') showBlockedLibrary(fresh, true)
        else restoreLibraryPage()
      } finally { trigger.textContent = '重新检查' }
    })
    actions.append(toggle, refresh)
    if (local) actions.append(button('前往资源广场', () => navigate('#resources')))
    panel.append(heading, summary, actions, guide); blockedPanel = panel; container.prepend(panel)
  }
  const syncBrowseNotice = (upgrade: unknown) => {
    if (upgrade === undefined) {
      blockedPanel?.remove(); blockedPanel = undefined; blockedLibrary = undefined
      restoreBlockedVisibility()
      return
    }
    const status = checkedConfigurationLibraryStatus(upgrade)
    if (status.state !== 'legacy') throw new Error('资源库升级提示无效，请重新检查')
    if (blockedLibrary?.pendingBackup === status.pendingBackup && blockedLibrary?.paths.join('\n') === status.paths.join('\n')) return
    showBlockedLibrary(status)
  }
  container.className = ui.list
  container.dataset.resourcePage = ''
  const dialogStyle = doc.createElement('style')
  dialogStyle.textContent = `.resource-dialog .ui-dialog-card{gap:16px;width:min(680px,calc(100% - 2 * var(--ui-block-padding-x)));max-height:85vh;padding:22px 26px;border-radius:14px;overflow:auto;min-width:0;overflow-wrap:anywhere;scrollbar-width:none}.resource-dialog .ui-dialog-card::-webkit-scrollbar{display:none}.resource-dialog .ui-dialog-card h3{margin:0;font-size:18px;font-weight:650;letter-spacing:-.01em;padding-bottom:12px;border-bottom:1px solid var(--ui-color-divider)}.resource-dialog .arc-dialog-section{padding-top:12px;border-top:1px solid var(--ui-color-divider);font-size:13.5px;font-weight:650;color:var(--ui-color-text)}.resource-dialog .arc-dialog-section .arc-warmup-note{margin-left:var(--ui-space-2)}.resource-dialog .ui-field{gap:7px}.resource-dialog .ui-field input,.resource-dialog .ui-field select{box-sizing:border-box;width:100%}.resource-dialog .ui-field input{padding:5px 11px}.resource-dialog .ui-field select{display:block;padding:5px 32px 5px 11px;line-height:1.4;color:var(--ui-color-text);background-color:var(--ui-color-surface);background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%237a8699%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center;background-size:16px 16px;appearance:none;-webkit-appearance:none}.resource-dialog .ui-actions{margin-top:2px}.resource-dialog .ui-actions button{padding:6px 16px}.resource-dialog .role-select{box-sizing:border-box;flex:1;min-width:0;font:inherit;height:34px;padding:0 32px 0 12px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background-color:var(--ui-color-surface);background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%237a8699%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center;background-size:16px 16px;color:var(--ui-color-text);appearance:none;-webkit-appearance:none}@keyframes resource-spin{to{transform:rotate(360deg)}}.resource-loading{display:flex;align-items:center;gap:10px;justify-content:center;padding:var(--ui-space-2) 0;font-size:1rem;font-weight:600;color:var(--ui-color-text)}.resource-loading::before{content:"";width:16px;height:16px;border:2px solid var(--ui-color-border);border-top-color:var(--ui-color-primary);border-radius:50%;animation:resource-spin .7s linear infinite;flex:0 0 auto}.resource-dialog .arc-kv{display:grid;grid-template-columns:96px 1fr;gap:8px 14px;padding:12px 14px;border-radius:10px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);font-size:13px;margin:0}.resource-dialog .arc-kv dt{align-self:start;justify-self:start;padding:1px 0;color:var(--ui-color-muted);font-size:12px;font-weight:500;white-space:nowrap}.resource-dialog .arc-kv dd{margin:0;overflow-wrap:anywhere;color:var(--ui-color-text)}.resource-dialog .arc-versions{display:grid;gap:10px;max-height:280px;overflow-y:auto;padding-right:var(--ui-space-1)}.resource-dialog .arc-version{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;padding:12px 14px;border:1px solid var(--ui-color-border);border-radius:10px;background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);font-size:13px}.resource-dialog .arc-version code{font-family:var(--ui-font-family-mono);font-size:.92em;background:var(--ui-color-fill);padding:1px 6px;border-radius:5px}.resource-dialog .arc-version .vsum{flex:1 1 100%;color:var(--ui-color-text-secondary);min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.resource-dialog .arc-version .vsum:empty{display:none}.resource-dialog .arc-version .ui-actions{margin-left:auto;display:flex;gap:var(--ui-space-1)}`; dialogStyle.textContent += `.arc-spin{display:inline-flex;align-items:center;justify-content:center;width:1em;height:1em;border:2px solid var(--ui-color-border);border-top-color:var(--ui-color-primary);border-radius:50%;animation:resource-spin .7s linear infinite;flex:0 0 auto;vertical-align:-2px}.resource-dialog .arc-row-pending{display:flex;align-items:center;gap:var(--ui-space-1);color:var(--ui-color-muted);margin:0}.resource-dialog .arc-row-pending .arc-spin{width:12px;height:12px}.resource-dialog [data-apply][data-busy],.resource-dialog [data-cancel][data-busy]{display:inline-flex;align-items:center;gap:6px;pointer-events:none}.arc-warmup-note{display:inline-flex;align-items:center;gap:10px;color:var(--ui-color-primary-deep);font-size:var(--ui-font-size-note);font-weight:600;white-space:nowrap;padding:3px 12px;border-radius:999px;background:var(--ui-color-primary-soft)}.arc-warmup-note[hidden]{display:none}.arc-warmup-note .arc-spin{width:12px;height:12px;border-color:var(--ui-color-primary-soft);border-top-color:var(--ui-color-primary)}`
  dialogStyle.textContent += `.resource-apply-entry[aria-busy='true']{display:inline-flex;align-items:center;gap:6px}.resource-apply-entry[aria-busy='true']::before{content:'';width:1em;height:1em;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:resource-spin .7s linear infinite;flex:none}.resource-toast{position:fixed;bottom:var(--ui-space-3,16px);right:var(--ui-space-3,16px);z-index:1200;width:min(380px,calc(100vw - 2 * var(--ui-space-3,16px)));padding:var(--ui-space-2,12px) var(--ui-space-3,16px);background:var(--ui-color-elevated);border:1px solid var(--ui-color-border);border-left:3px solid var(--ui-color-success);border-radius:var(--ui-radius-framework,8px);box-shadow:var(--ui-shadow-card);display:grid;gap:var(--ui-space-2,12px);color:var(--ui-color-text)}.resource-toast h3{margin:0;font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-text)}.resource-toast p{margin:0;color:var(--ui-color-text-secondary);white-space:pre-line;overflow-wrap:anywhere}.resource-toast .ui-actions{justify-content:flex-end;gap:var(--ui-space-1,8px)}#agent-resource-published{padding-top:var(--ui-space-1)}#agent-resource-published article.ui-section{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}#agent-resource-published article.ui-section>h3,#agent-resource-published article.ui-section>.arc-pub-heading{grid-column:1;min-width:0}#agent-resource-published article.ui-section>.resource-badge{grid-column:2;justify-self:end}#agent-resource-published article.ui-section>:not(h3):not(.arc-pub-heading):not(.resource-badge){grid-column:1 / -1}#agent-resource-published .resource-badge{display:inline-block;font-size:var(--ui-font-size-caption);line-height:1.7;padding:1px 10px;border-radius:999px;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);white-space:nowrap}#agent-resource-published .resource-badge-ok{background:var(--ui-color-success-soft);color:var(--ui-color-success)}#agent-resource-published .resource-badge-mute{background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}#agent-resource-published .resource-badge-danger{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}.resource-dialog .arc-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding-bottom:var(--ui-space-2);border-bottom:1px solid var(--ui-color-divider)}.resource-dialog .arc-dialog-head h3{margin:0;padding-bottom:0;border-bottom:0}.resource-dialog .arc-dialog-close{border:0;background:transparent;color:var(--ui-color-muted);font-size:18px;line-height:1;padding:4px 8px;min-height:0;border-radius:var(--ui-radius);cursor:pointer}.resource-dialog .arc-dialog-close:hover{background:var(--ui-color-fill);color:var(--ui-color-text)}.resource-dialog .arc-dialog-footer{padding-top:var(--ui-space-2);margin-top:var(--ui-space-2);border-top:1px solid var(--ui-color-divider)}.resource-dialog .arc-version-row{display:flex;align-items:center;gap:var(--ui-space-2);flex-wrap:wrap;padding:8px 10px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius)}.resource-dialog .arc-version-badge{display:inline-block;font-size:var(--ui-font-size-caption);line-height:1.6;padding:0 8px;border-radius:999px;background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap}.resource-dialog .arc-version-badge-ok{background:var(--ui-color-success-soft);color:var(--ui-color-success)}.resource-dialog .arc-version-badge-danger{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}.resource-dialog .arc-mcp-notice{margin:2px 0 0;font-size:var(--ui-font-size-caption);color:var(--ui-color-warning)}.resource-dialog .arc-submit-busy{display:inline-flex;align-items:center;gap:6px}.resource-dialog pre.arc-code{margin:0;padding:var(--ui-space-2);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken);color:var(--ui-color-text);font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto}.resource-dialog .arc-required-mark{color:var(--ui-color-danger);margin-left:2px;font-weight:700}.resource-restore-card{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap}.resource-restore-title{display:inline-flex;align-items:center;gap:var(--ui-space-1);min-width:0}.resource-restore-title h3{margin:0}#agent-resource-local article.ui-section>p.ui-note{margin:6px 0 var(--ui-space-1,8px)}#agent-resource-local article.ui-section>.ui-actions{margin-top:var(--ui-space-2,12px)}.arc-model-params{margin:var(--ui-space-1,8px) 0 var(--ui-space-2,12px);min-width:0}.arc-model-params-edit{margin:4px 0 0;padding-top:var(--ui-space-2,12px);padding-bottom:2px;border-top:1px solid var(--ui-color-divider)}.arc-param-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.arc-param-chip{display:inline-flex;align-items:center;padding:1px 9px;border-radius:999px;background:var(--ui-color-fill);border:1px solid var(--ui-color-border);color:var(--ui-color-text-secondary);font-size:var(--ui-font-size-caption);line-height:1.6;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.arc-param-chip-mono{font-family:var(--ui-font-family-mono)}.arc-param-toggle{margin-left:2px;border:0;background:transparent;padding:2px 6px;min-height:0;color:var(--ui-color-primary);font-size:var(--ui-font-size-caption);font-weight:600;cursor:pointer}.arc-param-toggle:hover{text-decoration:underline;background:transparent}.arc-model-params-edit .arc-param-toggle{margin-left:0;padding-left:0}.arc-param-panel{margin-top:var(--ui-space-1);padding-top:var(--ui-space-2);border-top:1px solid var(--ui-color-divider)}.arc-param-panel[hidden]{display:none}#agent-resource-local .arc-model-params dl.arc-param-grid,.arc-model-params dl.arc-param-grid{margin:0;padding:0;background:transparent;border-radius:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px 16px;font-size:var(--ui-font-size-caption);align-items:start}.arc-param-item{display:flex;flex-direction:column;gap:2px;min-width:0}.arc-param-item dt{color:var(--ui-color-muted);font-weight:500}.arc-param-item dd{margin:0;color:var(--ui-color-text);font-family:var(--ui-font-family-mono);overflow-wrap:anywhere;white-space:pre-wrap}.arc-param-footnote{margin:var(--ui-space-1) 0 0;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}.arc-param-warn{color:var(--ui-color-warning)}.resource-dialog .arc-model-adv-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2)}.resource-dialog .arc-model-switch-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-1) var(--ui-space-2);margin-top:var(--ui-space-2);padding-top:var(--ui-space-2);border-top:1px dashed var(--ui-color-divider)}.resource-dialog .arc-model-switch{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:4px 0;font-size:var(--ui-font-size-note);color:var(--ui-color-text);cursor:pointer}.resource-dialog .arc-model-switch input[type=checkbox]{appearance:none;width:40px;height:22px;min-height:0;flex:0 0 auto;padding:0;border:0;border-radius:999px;background:var(--ui-color-border);position:relative;cursor:pointer}.resource-dialog .arc-model-switch input[type=checkbox]::after{content:"";position:absolute;width:18px;height:18px;left:2px;top:2px;border-radius:999px;background:var(--ui-color-surface);box-shadow:inset 0 0 0 1px var(--ui-color-border);transition:transform .12s}.resource-dialog .arc-model-switch input[type=checkbox]:checked{background:var(--ui-color-primary)}.resource-dialog .arc-model-switch input[type=checkbox]:checked::after{transform:translateX(18px)}.resource-dialog .arc-model-switch input[type=checkbox]:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:2px}@media(max-width:560px){.resource-dialog .arc-model-adv-grid,.resource-dialog .arc-model-switch-grid{grid-template-columns:1fr}}`
  dialogStyle.textContent += `
.ui-list[data-resource-page]{display:flex;flex-direction:column;gap:var(--ui-space-inner);min-height:100%;min-width:0}
[data-resource-page]>:not([data-resource-results]){flex:none}
[data-resource-page] [data-resource-results]{flex:none;min-width:0;display:grid;align-content:start;gap:var(--ui-space-inner)}
[data-resource-page] [data-resource-results][data-empty=true]{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:stretch}
[data-resource-page] [data-resource-results].resource-market-results{display:flex;flex-direction:column;justify-content:flex-start}
[data-resource-page] .resource-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:var(--ui-space-2);flex:1;min-width:0;width:100%;padding:var(--ui-space-3);text-align:center}
[data-resource-page] .resource-empty h3,[data-resource-page] .resource-empty p{margin:0;max-width:40rem;overflow-wrap:anywhere}
[data-resource-page] .resource-empty>.ui-actions{justify-content:center}
[data-resource-page] [data-resource-results][data-empty=true]>.resource-empty{padding-block-end:clamp(var(--ui-space-3),12vh,calc(var(--ui-space-3) * 4))}
[data-resource-page] .resource-upgrade-notice{display:flex;align-items:center;flex-wrap:wrap;gap:var(--ui-space-2);background:var(--ui-color-warning-soft);border-radius:var(--ui-radius);padding:var(--ui-space-2) var(--ui-space-inner);font-size:var(--ui-font-size-note)}
.resource-dialog .arc-mcp-directory{min-width:0;overflow-wrap:anywhere;color:var(--ui-color-text-secondary);font-size:var(--ui-font-size-note);line-height:1.6}
.resource-dialog .arc-mcp-directory code{user-select:text;font-size:var(--ui-font-size-caption)}
.resource-dialog .arc-mcp-directory button{display:inline-grid;place-items:center;vertical-align:middle;position:relative;width:24px;min-width:0;height:24px;min-height:0;margin-inline-start:4px;padding:0;border:0;border-radius:var(--ui-radius);background:transparent;color:var(--ui-color-text-secondary);cursor:pointer}
.resource-dialog .arc-mcp-directory button:is(:hover,:focus-visible){color:var(--ui-color-primary);background:var(--ui-color-primary-soft)}
.resource-dialog .arc-mcp-directory button:before,.resource-dialog .arc-mcp-directory button:after{content:'';position:absolute;box-sizing:border-box;width:10px;height:12px;border:1.5px solid currentColor;border-radius:2px;transform:translate(2px,2px)}
.resource-dialog .arc-mcp-directory button:before{transform:translate(-2px,-2px);clip-path:polygon(0 0,100% 0,100% 22%,28% 22%,28% 100%,0 100%)}
.resource-dialog .arc-mcp-directory button.is-copied:before{display:none}
.resource-dialog .arc-mcp-directory button.is-copied:after{width:7px;height:13px;border-width:0 2px 2px 0;border-radius:0;transform:translateY(-1px) rotate(45deg);color:var(--ui-color-success)}
[data-resource-page] .resource-upgrade-notice strong{color:var(--ui-color-warning)}
[data-resource-page] .resource-upgrade-notice>.ui-actions{margin:0 0 0 auto}
[data-resource-page] .resource-upgrade-notice>div:not(.ui-actions){flex-basis:100%;min-width:0}
[data-resource-page] [hidden]{display:none!important}
.arc-page-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:0 0 4px}
.arc-page-head-actions[hidden],.arc-head-count[hidden],.resource-added[hidden]{display:none}
.arc-page-head-left{display:inline-flex;flex-wrap:wrap;align-items:center;gap:10px;min-width:0}
.arc-page-head h2{margin:0;font-size:22px;font-weight:650;letter-spacing:-.015em;line-height:1.25;color:var(--ui-color-text)}
.arc-head-count{display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--ui-color-muted);padding:1px 8px;border-radius:999px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);white-space:nowrap}
.arc-head-count:empty{display:none}
.arc-page-head-actions{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.arc-cat-tile{width:32px;height:32px;border-radius:8px;flex:none;display:inline-grid;place-items:center}
.arc-cat-tile-lg{width:46px;height:46px;border-radius:11px;flex:none;display:inline-grid;place-items:center}
.arc-sub-count{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--ui-color-muted);white-space:nowrap;flex:none}
.arc-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding-bottom:16px;border-bottom:1px solid var(--ui-color-divider)}
.arc-detail-identity{display:flex;align-items:flex-start;gap:14px;min-width:0;flex:1}
.arc-detail-title-wrap{display:grid;gap:4px;min-width:0;flex:1}
.arc-detail-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.resource-dialog .ui-dialog-card .arc-detail-title-row h3{margin:0;padding:0;border:0;font-family:var(--ui-font-family-mono);font-size:19px;font-weight:680;letter-spacing:-.015em;color:var(--ui-color-text)}
.arc-detail-desc{margin:0;font-size:13px;color:var(--ui-color-muted);line-height:1.55;overflow-wrap:anywhere}
.arc-detail-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:0}
.arc-detail-metric{display:grid;gap:3px;padding:10px 12px;border-radius:9px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);min-width:0}
.arc-detail-metric dt{font-size:11.5px;font-weight:500;color:var(--ui-color-muted)}
.arc-detail-metric dd{margin:0;font-size:13px;font-weight:600;color:var(--ui-color-text);overflow-wrap:anywhere}
.arc-detail-metric dd.mono{font-family:var(--ui-font-family-mono)}
.arc-detail-sec-head{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;font-weight:650;color:var(--ui-color-text)}
.resource-dialog .arc-versions-card{background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden;max-height:300px;overflow-y:auto}
.resource-dialog .arc-versions-card .arc-version{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:12px 16px;border:0;border-bottom:1px solid var(--ui-color-divider);border-radius:0;box-shadow:none;background:transparent;font-size:13px}
.resource-dialog .arc-versions-card .arc-version:last-child{border-bottom:0}
.resource-dialog .arc-versions-card .arc-version-main{display:grid;gap:4px;min-width:0;flex:1}
.resource-dialog .arc-versions-card .arc-version-top{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.resource-dialog .arc-versions-card .arc-version-top strong{font-family:var(--ui-font-family-mono);font-size:13px;font-weight:650;color:var(--ui-color-text)}
.resource-dialog .arc-versions-card .arc-version-meta{font-size:12px;color:var(--ui-color-muted);font-variant-numeric:tabular-nums}
.resource-dialog .arc-versions-card .vsum{font-size:12.5px;color:var(--ui-color-text-secondary);line-height:1.5}
.resource-dialog .arc-versions-card .ui-actions{margin-top:0;flex:none}
.arc-table-card{background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden;min-width:0}
.arc-table-head{display:grid;align-items:center;gap:12px;padding:9px 16px;background:var(--ui-color-table-header);border-bottom:1px solid var(--ui-color-divider);font-size:12px;font-weight:600;color:var(--ui-color-muted)}
.arc-local-head,.arc-local-row{grid-template-columns:minmax(180px,2fr) 68px minmax(96px,1fr) 74px minmax(76px,.85fr) 64px minmax(170px,auto)}
.arc-applied-tiles{display:inline-flex;align-items:center;gap:4px;padding:2px 4px;border:1px solid transparent;border-radius:7px;background:transparent;cursor:pointer;font:inherit;color:var(--ui-color-muted)}
.arc-applied-tiles:hover{border-color:var(--ui-color-border);background:var(--ui-color-fill)}
.arc-applied-tile{width:20px;height:20px;border-radius:5px;font-size:10px}
.arc-pub-head,.arc-pub-row{grid-template-columns:minmax(180px,2.1fr) 70px 88px 80px 66px 86px 124px minmax(186px,auto)}
.arc-num-cell{text-align:right;font-variant-numeric:tabular-nums;font-size:13px;font-weight:500;color:var(--ui-color-text-secondary);white-space:nowrap}
.arc-num-cell.is-empty{color:var(--ui-color-faint)}
.arc-table-card .arc-local-row,.arc-table-card .arc-pub-row{display:grid;align-items:center;gap:8px 12px;padding:11px 16px;border:0;border-radius:0;box-shadow:none;background:transparent;border-bottom:1px solid var(--ui-color-divider);transition:background-color .12s ease;min-width:0}
.arc-table-card .arc-local-row:last-child,.arc-table-card .arc-pub-row:last-child{border-bottom:0}
.arc-table-card .arc-local-row:hover,.arc-table-card .arc-pub-row:hover{background:var(--ui-color-surface-sunken)}
.arc-row-name{display:flex;align-items:center;gap:10px;min-width:0}
.arc-row-name-text{display:grid;gap:2px;min-width:0}
.arc-row-name-line{display:flex;align-items:center;gap:6px;min-width:0}
.arc-row-name h3{margin:0;font-family:var(--ui-font-family-mono);font-size:13.5px;font-weight:650;letter-spacing:-.01em;color:var(--ui-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.arc-row-sub{margin:0;font-size:12px;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.arc-row-sub:empty{display:none}
.arc-type-pill{display:inline-flex;align-items:center;justify-content:center;padding:2px 7px;border-radius:6px;font-size:11.5px;font-weight:550;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);color:var(--ui-color-text-secondary);white-space:nowrap;width:fit-content}
.arc-scope-pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:550;background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap;width:fit-content}
.arc-scope-pill.is-public{background:var(--ui-color-info-soft);color:var(--ui-color-info)}
.arc-scope-pill.is-group{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
.arc-ver-mono{font-family:var(--ui-font-family-mono);font-size:12px;color:var(--ui-color-text-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.arc-time-cell{font-size:12px;color:var(--ui-color-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.arc-dot-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:550;white-space:nowrap;width:fit-content;background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}
.arc-dot-badge::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.arc-dot-badge.is-ok{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
.arc-dot-badge.is-danger{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
.arc-row-ops{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}
.arc-row-ops :is(.ui-button,.ui-button-secondary,.ui-button-primary,.ui-button-danger){height:26px;min-height:26px;padding:0 9px;font-size:12px;box-sizing:border-box}
.arc-row-extra{grid-column:1 / -1;min-width:0}
.arc-local-row .arc-model-params{margin:2px 0 0}
.arc-local-row .arc-apps-wrap{margin-top:4px;border:1px solid var(--ui-color-divider);border-radius:8px;background:var(--ui-color-surface-sunken);overflow:hidden}
@media(max-width:1040px){.arc-table-head{display:none}.arc-local-row,.arc-pub-row{grid-template-columns:minmax(0,1fr);gap:8px}.arc-num-cell{text-align:left}.arc-row-ops{justify-content:flex-start}}`
  let dismissActiveToast: (() => void) | undefined
  const message = (kind: 'success' | 'warning' | 'info' | 'error', title: string, detail: string, retry?: () => Promise<void>, option?: { label: string; onClick: () => void } | { extra: string }): Promise<void> => new Promise(resolve => {
    const messageSignal = interaction.capture().signal
    if ((kind === 'success' || kind === 'warning') && !retry) {
      dismissActiveToast?.()
      const action = option && 'label' in option ? option : undefined
      const extra = option && 'extra' in option ? option.extra : undefined
      const toast = doc.createElement('aside'); toast.className = 'resource-toast'; toast.setAttribute('role', 'status'); toast.setAttribute('aria-live', 'polite'); toast.setAttribute('aria-label', title)
      if (kind === 'warning') toast.style.borderLeftColor = 'var(--ui-color-warning)'
      const heading = doc.createElement('h3'); heading.textContent = title
      const body = doc.createElement('p'); body.className = ui.note; body.textContent = detail
      const actions = doc.createElement('div'); actions.className = ui.actions
      let closed = false
      let unmountToast = () => { toast.remove() }
      const finish = () => { if (closed) return; closed = true; if (dismissActiveToast === finish) dismissActiveToast = undefined; unmountToast(); resolve() }
      dismissActiveToast = finish
      if (action) {
        const primary = doc.createElement('button'); primary.type = 'button'; primary.className = ui.buttonPrimary; primary.textContent = action.label
        primary.addEventListener('click', () => { finish(); action.onClick() }, { once: true })
        actions.append(primary)
      }
      const ok = doc.createElement('button'); ok.type = 'button'; ok.className = action ? ui.button : ui.buttonPrimary; ok.textContent = '知道了'
      ok.addEventListener('click', finish, { once: true })
      actions.append(ok); toast.append(heading, body)
      if (extra) {
        const details = doc.createElement('details'), summary = doc.createElement('summary'), info = doc.createElement('p')
        summary.textContent = '查看详情'
        info.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:25vh;overflow:auto'
        info.textContent = extra
        details.append(summary, info)
        toast.append(details)
      }
      toast.append(actions); unmountToast = mountResourceOverlay(toast, messageSignal, finish)
      return
    }
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', title)
    const returnFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    const form = doc.createElement('form'); form.className = ui.dialogCard
    const heading = doc.createElement('h3'); heading.textContent = title; heading.tabIndex = -1; if (kind === 'error') heading.style.color = 'var(--ui-color-danger)'
    const body = doc.createElement('p'); body.className = ui.note; body.style.whiteSpace = 'pre-line'; body.textContent = detail
    const actions = doc.createElement('div'); actions.className = ui.actions
    const ok = doc.createElement('button'); ok.type = 'submit'; ok.className = ui.buttonPrimary; ok.textContent = '知道了'
    let closed = false
    let unmountOverlay = () => { overlay.remove() }
    const finish = () => { if (closed) return; closed = true; unmountOverlay(); if (returnFocus?.isConnected) returnFocus.focus(); resolve() }
    form.addEventListener('submit', event => { event.preventDefault(); finish() }, { once: true })
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish() }
      if (event.key === 'Tab') {
        event.preventDefault()
        const controls = [...actions.querySelectorAll<HTMLButtonElement>('button')]
        const current = controls.indexOf(doc.activeElement as HTMLButtonElement)
        controls[current < 0 ? event.shiftKey ? controls.length - 1 : 0 : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus()
      }
    })
    if (retry) {
      const refresh = doc.createElement('button'); refresh.type = 'button'; refresh.className = ui.button; refresh.textContent = '重试刷新'
      refresh.addEventListener('click', () => { finish(); void run(retry) }, { once: true })
      actions.append(refresh)
    }
    actions.append(ok); form.append(heading, body, actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, messageSignal, finish); heading.focus({ preventScroll: true }); form.scrollTop = 0
  })
  const run = async (work: () => Promise<void>, scope = interaction.capture()) => { try { await work() } catch (error) { if (scope.current() && !(error instanceof StaleResourceInteraction) && !(error instanceof LegacyLibraryBlocked)) await message('error', error instanceof ResourceResultUnconfirmed ? '结果尚未确认' : '操作失败', failureMessage(error)) } }
  const waitForPressEnd = async (list: HTMLElement, current: () => boolean) => {
    while (current() && list.querySelector(':active')) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  }
  const listPending = (target: HTMLElement, loaded: boolean) => {
    if (loaded) return
    target.dataset.empty = 'true'
    const status = resourceEmpty('正在读取资源…'); status.setAttribute('role', 'status')
    target.replaceChildren(status)
  }
  const listFailed = (target: HTMLElement, loaded: boolean, error: unknown, retry: () => Promise<void>, subject = '资源') => {
    if (loaded || error instanceof LegacyLibraryBlocked || error instanceof StaleResourceInteraction) return
    target.dataset.empty = 'true'
    const retryButton = button('重试', retry)
    const classified = classifyBusinessFailure(error)
    if (classified.kind === 'offline') {
      const status = resourceEmpty('云端服务暂不可达', [retryButton], `暂无法读取${subject}，请恢复网络后重试。`)
      status.setAttribute('role', 'alert')
      const note = status.querySelector<HTMLElement>('p'); if (note) note.title = reasonOf(error)
      target.replaceChildren(status)
      return
    }
    const status = resourceEmpty(`读取资源失败：${reasonOf(error)}`, [retryButton]); status.setAttribute('role', 'alert')
    target.replaceChildren(status)
  }
  let buttonSequence = 0
  const applicationKey = (resourceId: string) => `local.application:${resourceId}`
  const button = (label: string, work: (trigger: HTMLButtonElement) => Promise<void>, key?: string) => {
    const value = doc.createElement('button'); value.type = 'button'; value.className = ui.button; value.textContent = label
    const actionKey = key ?? `button:${++buttonSequence}`
    interaction.bind(value, actionKey)
    value.addEventListener('click', () => void run(() => interaction.busy(actionKey, () => work(value))), { signal })
    return value
  }
  const resourceEmpty = (title: string, actions: HTMLElement[] = [], detail?: string) => {
    const state = doc.createElement('section'); state.className = 'resource-empty'; state.dataset.resourceEmpty = ''
    const heading = doc.createElement('h3'); heading.textContent = title; state.append(heading)
    if (detail) { const note = doc.createElement('p'); note.className = ui.note; note.textContent = detail; state.append(note) }
    if (actions.length) { const row = doc.createElement('div'); row.className = ui.actions; row.append(...actions); state.append(row) }
    return state
  }
  const select = (choices: Array<[string, string]>) => { const value = doc.createElement('select'); value.className = ui.field; for (const [id, label] of choices) { const option = doc.createElement('option'); option.value = id; option.textContent = label; value.append(option) } return value }
  const call = async <T>(command: Record<string, unknown>, options?: { timeoutMs?: number; identity?: PublishPreparation['identity'] }): Promise<T> => {
    if (mode === 'local' && blockedLibrary && !['local.legacy-status', 'identity', 'local.account'].includes(String(command.action))) throw new LegacyLibraryBlocked()
    const epoch = libraryEpoch
    const budget = options?.timeoutMs ?? 60_000
    const accountRead = !String(command.action).startsWith('local.') && !['market.list', 'market.login'].includes(String(command.action))
    const scope = interaction.capture()
    const expected = options?.identity ?? (accountRead ? interaction.account().identity : undefined)
    try {
      const { response, value } = await context.observation.tracedJson<{ result: T; error?: string; status?: unknown; code?: unknown }>('agent.resources.http', `/api/bundles/agent-resources/${expected ? 'call-bound' : 'call'}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(options?.timeoutMs ? { 'x-icode-business-call-timeout-ms': String(options.timeoutMs) } : {}), ...(expected ? { 'x-icode-expected-identity': JSON.stringify(expected) } : {}) }, body: JSON.stringify(command), signal: AbortSignal.any([signal, AbortSignal.timeout(budget + 5_000)]) })
      if (accountRead && !options?.identity) scope.check()
      if (!response.ok) {
        const status = typeof value.status === 'number' && Number.isSafeInteger(value.status) && value.status >= 400 && value.status < 600 ? value.status : response.status
        const code = typeof value.code === 'string' && value.code ? value.code : undefined
        throw withDiagnosticId(Object.assign(new Error((value.error ?? '').replace(/^business request failed \(\d+\)(?:: )?/, '') || `资源请求失败 (${status})`), { status, ...(code ? { code } : {}) }), response)
      }
      if (!Object.hasOwn(value, 'result')) throw withDiagnosticId(new ResourceResultUnconfirmed('资源回复缺少结果，请刷新核实'), response)
      if (command.action !== 'local.legacy-status' && value.result && typeof value.result === 'object' && (value.result as { guard?: unknown }).guard === 'resource-library-status-v1' && (value.result as { state?: unknown }).state === 'legacy') {
        if (epoch !== libraryEpoch) throw new StaleResourceInteraction()
        const status = checkedConfigurationLibraryStatus(value.result)
        libraryEpoch++; interaction.invalidatePage(); libraryDialogs.abort(); libraryDialogs = new AbortController()
        if (status.state === 'legacy') showBlockedLibrary(status)
        throw new LegacyLibraryBlocked()
      }
      return (['local.list', 'local.detail'].includes(command.action as string) ? checkedLocalResourcePage(value.result) : value.result) as T
    } catch (error) {
      if (error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name) && !signal.aborted) throw withDiagnosticId(new ResourceResultUnconfirmed('请求超时，结果尚未确认：操作可能仍在后台执行，稍后刷新查看实际状态'), error)
      if (error instanceof TypeError || error instanceof SyntaxError) throw withDiagnosticId(new ResourceResultUnconfirmed(`请求未取得有效回复，结果尚未确认：${error.message}；请刷新核实，不要直接重复提交`), error)
      throw error
    }
  }
  const adapterLabels: Record<string, string> = {}
  const adapterList: AdapterSummary[] = []
  let adaptersLoaded = false
  let adaptersPromise: Promise<void> | undefined
  const formatApplicationTarget = (linkTarget: string, entry?: ApplyTarget): string =>
    formatApplicationTargetWith(adapterLabels, linkTarget, entry)
  const recordAdapters = (entries: readonly AdapterSummary[]): boolean => {
    let changed = false
    for (const entry of entries) {
      if (!entry.id || !entry.name) continue
      if (adapterLabels[entry.id] !== entry.name) {
        adapterLabels[entry.id] = entry.name
        changed = true
      }
      const existing = adapterList.find(item => item.id === entry.id)
      if (!existing) {
        adapterList.push({ id: entry.id, name: entry.name, ...(entry.toolType ? { toolType: entry.toolType } : {}) })
        changed = true
      } else if (existing.name !== entry.name || (entry.toolType && existing.toolType !== entry.toolType)) {
        existing.name = entry.name
        if (entry.toolType) existing.toolType = entry.toolType
        changed = true
      }
    }
    return changed
  }
  const loadAdapters = async (): Promise<boolean> => {
    if (adaptersLoaded) return false
    let updated = false
    adaptersPromise ??= call<{ adapters?: AdapterSummary[] }>({ action: 'local.adapters' }).then(result => {
      adaptersLoaded = true
      if (Array.isArray(result?.adapters) && recordAdapters(result.adapters)) {
        updated = true
      }
    }).finally(() => {
      if (!adaptersLoaded) adaptersPromise = undefined
    })
    await adaptersPromise
    return updated
  }
  const ensureAdaptersLoaded = (onUpdate?: () => void) => {
    if (adaptersLoaded) return
    void run(async () => {
      if (await loadAdapters() && !signal.aborted) onUpdate?.()
    })
  }
  const obtainedMessage = (resourceName: string, pending: PendingSync, warnings: string[] = []) => {
    const base = `「${resourceName}」已获取到我的资源` + (pending.state === 'known' && pending.count ? `。已应用 ${pending.count} 个目标待同步，Agent 在同步前继续使用当前版本。` : '')
    return warnings.length ? `${base}\n注意：${warnings.join('；')}` : base
  }
  const acquisitionFailure = (result: Extract<AcquisitionResult,{state:'partial'|'unconfirmed'}>) => `${result.message}${result.written.length ? `；此前已完成：${result.written.map(item => `${item.id}@${item.version}`).join('、')}` : ''}${result.copies.length ? `；已保留副本：${result.copies.map(item => item.name).join('、')}` : ''}；请刷新核实，不要直接重复提交`
  const acquire = async (command: Record<string,unknown>, scope: InteractionScope, continuation?: '应用' | '同步'): Promise<Exclude<AcquisitionResult,{state:'conflict'}> | {state:'cancelled'} | {state:'failed';message:string}> => {
    const read = async (request: Record<string,unknown>) => {
      scope.check()
      const value = await call<unknown>(request,accountOptions(scope))
      if (command.action === 'acquisition.restore' && value && typeof value === 'object' && (value as {state?:unknown}).state === 'failed' && typeof (value as {message?:unknown}).message === 'string') return value as {state:'failed';message:string}
      try { return checkedAcquisitionResult(value) } catch (error) { throw new ResourceResultUnconfirmed(reasonOf(error)) }
    }
    const first = await read(command)
    if (first.state !== 'conflict') return first
    scope.check()
    const names = await call<string[]>({ action: 'local.names' })
    scope.check()
    const decision = await obtainConflictDialog(first.conflicts, !!command.restoreTarget, continuation, names)
    if (!decision) return {state:'cancelled'}
    const next = await read({...command,conflictResolution:{basis:first.basis,choice:decision.choice === 'overwrite' ? 'overwrite' : 'copy',...(decision.names ? {names:decision.names} : {})}})
    if (next.state === 'conflict') throw new ResourceResultUnconfirmed('覆盖结果未确认，请刷新核实；本次不再重复确认或重试')
    return next
  }
  const operationError = (error: unknown, suffix: string) => error instanceof LegacyLibraryBlocked || error instanceof StaleResourceInteraction ? error : new (error instanceof ResourceResultUnconfirmed ? ResourceResultUnconfirmed : Error)(`${failureMessage(error)}${suffix}`)
  const checkedModelWrite = (value: unknown, name: string, localId?: string): CatalogResource => {
    const resource = value as CatalogResource | undefined
    if (!resource || typeof resource.id !== 'string' || !resource.id || localId !== undefined && resource.id !== localId || typeof resource.revision !== 'string' || !resource.revision || resource.category !== 'model' || resource.name !== name.trim() || resource.payload?.kind !== 'native') throw new ResourceResultUnconfirmed('模型保存结果尚未确认，请刷新核实，不要直接重复保存')
    return resource
  }
  const copyLocal = async (localId: string, name: string, selection?: SkillFileSelection) => {
    const value = await call<unknown>({ action: 'local.copy', localId, name, ...(selection ? { selection } : {}) })
    let result
    try { result = checkedLocalCopyResult(value) } catch (error) { throw new ResourceResultUnconfirmed(reasonOf(error)) }
    if (result.resource.id === localId || result.resource.name !== name) throw new ResourceResultUnconfirmed('副本对象与请求不符，请刷新核实')
    return result
  }
  const subscribeMarket = async (remoteId: string, kind: 'mcp' | 'skill', options: { skillId?: string; version?: string; publisherId?: string; updateBasis?: UpdateBasis; restoreTarget?: NonNullable<LocalResourcePage['cards'][string]['recovery']>['target'] } = {}, scope = interaction.account()) => {
    const result = await acquire({action:'resource.subscribe',kind,remoteId,...options},scope)
    if (result.state === 'cancelled') return {ok:false as const}
    if (result.state === 'failed') throw new Error(result.message)
    if (result.state !== 'ok') throw new ResourceResultUnconfirmed(acquisitionFailure(result))
    return {ok:true as const,credentials:result.credentials,warnings:result.warnings,pendingSync:result.pendingSync}
  }
  const credentialNote = (credentials: string[]) => credentials.length ? `，使用前需在目标 Agent 中填写凭据：${credentials.join('、')}` : ''
  const warningNote = (warnings: string[]) => warnings.length ? `；注意：${warnings.join('；')}` : ''
  const checkResourceUpdate = async (localId: string, resourceName: string): Promise<{ updated: false } | { updated: true; successDetail: string; warnings: string[] }> => {
    const scope = interaction.account()
    const check = checkedUpdateCheck(await call<unknown>({ action: 'resource.check-update', localId }, accountOptions(scope)))
    scope.check()
    if (check.state === 'same') { void message('info', '检查更新', `「${resourceName}」来源版本与本机记录相同；本次未核验本机文件或 Agent 内容。`); return { updated: false } }
    if (check.state !== 'available') { void message('info', '检查更新', `「${resourceName}」：${check.message}`); return { updated: false } }
    const next = check.next
    if (next.updateBasis.localId !== localId) throw new Error('更新回复与当前资源不符，请重新检查更新')
    const publisher = check.publishedBy ? (await publisherNameOf([check.publishedBy])).get(check.publishedBy) : undefined
    if (!await confirmAction({ title: '获取来源版本', signal: scope.signal, message: `「${resourceName}」：本机记录 ${check.recordedVersion} → 准备获取 ${check.targetVersion}。${publisher ? `发布者 ${publisher}。` : ''}获取后更新本机资源，已应用目标需手动同步。${check.recordedVersionVisible ? '' : '本机记录版本当前已不在来源可见版本中。'}` })) return { updated: false }
    if (next.action === 'resource.subscribe') {
      const result = await subscribeMarket(next.remoteId, next.kind, { ...(next.skillId ? { skillId: next.skillId } : {}), ...(next.publisherId ? { publisherId: next.publisherId } : {}), version: next.version, updateBasis: next.updateBasis }, scope)
      if (!result.ok || !scope.current()) return { updated: false }
      return { updated: true, successDetail: `「${resourceName}」已获取市场版本 ${next.version}；已应用目标需手动同步${credentialNote(result.credentials)}${warningNote(result.warnings)}`, warnings: result.warnings }
    }
    const result = await resolveObtain(next.id, next.version, next.updateBasis, scope)
    if (!result.done || !scope.current()) return { updated: false }
    return { updated: true, successDetail: obtainedMessage(resourceName, result.pendingSync, result.warnings), warnings: result.warnings }
  }
  let identity: Identity | undefined
  const loadIdentity = async (scope = interaction.account()) => {
    if (identity) return
    const loaded = await call<Identity>({ action: 'identity' }, { identity: scope.identity })
    scope.check()
    if (loaded.account.userId !== scope.identity.subject) throw new Error('读取期间账号身份已变化')
    identity = loaded
  }
  const shortId = (id: string) => id.length > 18 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
  const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim().split(/\r?\n/)[0] ?? ''
  const unresolvedLabel = (subject: string, error: unknown) => `发布者 ID：${shortId(subject)}（名称解析失败：${reasonOf(error)}）`
  const unresolvedGroupLabel = (groupId: string, error: unknown) => `群组 ID：${shortId(groupId)}（名称解析失败：${reasonOf(error)}）`
  const ownerLabels = new Map<string, string>()
  const ownerLabelOf = (owner: ResourceOwner) => owner.kind === 'personal' ? ownerLabels.get(`p:${owner.subject}`) ?? `发布者 ID：${shortId(owner.subject)}` : ownerLabels.get(`g:${owner.groupId}`) ?? `群组 ID：${shortId(owner.groupId)}`
  const ownerElement = (owner: ResourceOwner) => {
    const element = doc.createElement('span'); element.className = 'resource-owner'; element.dataset.resourceOwnerKey = owner.kind === 'personal' ? `p:${owner.subject}` : `g:${owner.groupId}`; element.textContent = ownerLabelOf(owner)
    return element
  }
  const refreshRenderedOwners = () => {
    for (const element of container.querySelectorAll<HTMLElement>('[data-resource-owner-key]')) {
      const name = ownerLabels.get(element.dataset.resourceOwnerKey!)
      if (name !== undefined) element.textContent = name
    }
  }
  const refreshOwnerLabels = async (publications: readonly Pick<PublishedResource, 'owner'>[], scope = interaction.capture()) => {
    scope.check()
    const subjects = new Set<string>(), groupIds = new Set<string>()
    for (const item of publications) { if (item.owner.kind === 'personal') subjects.add(item.owner.subject); else groupIds.add(item.owner.groupId) }
    if (!identity) {
      try { await loadIdentity() }
      catch (error) {
        scope.check()
        for (const subject of subjects) ownerLabels.set(`p:${subject}`, unresolvedLabel(subject, error))
        scope.check()
    for (const groupId of groupIds) ownerLabels.set(`g:${groupId}`, unresolvedGroupLabel(groupId, error))
        return
      }
      if (!identity) return
    }
    scope.check()
    for (const groupId of groupIds) ownerLabels.set(`g:${groupId}`, identity.roster.groups.find(group => group.id === groupId)?.name ?? `群组 ID：${shortId(groupId)}`)
    const missing = [...subjects].filter(subject => !ownerLabels.has(`p:${subject}`))
    if (!missing.length) return
    try { for (const [subject, name] of await publisherNameOf(missing)) ownerLabels.set(`p:${subject}`, name) }
    catch (error) { scope.check(); for (const subject of missing) ownerLabels.set(`p:${subject}`, unresolvedLabel(subject, error)) }
  }
  const formatDateTime = (iso: string) => iso.slice(0, 19).replace('T', ' ')
  const publisherNames = new Map<string, string>()
  const publisherNameOf = async (subjects: readonly string[], scope = interaction.capture()): Promise<ReadonlyMap<string, string>> => {
    scope.check()
    if (!identity) await loadIdentity()
    const account = identity?.account
    if (!account) throw new Error('账号身份不可用')
    const resolved = new Map<string, string>()
    const missing: string[] = []
    for (const subject of new Set(subjects)) {
      if (subject === account.userId) { resolved.set(subject, account.username); continue }
      const cached = publisherNames.get(subject)
      if (cached !== undefined) { resolved.set(subject, cached); continue }
      missing.push(subject)
    }
    if (missing.length) {
      let failure: unknown
      try {
        for (let offset = 0; offset < missing.length; offset += 100) {
          const users = await call<Array<{ id: string; username: string }>>({ action: 'directory.lookup', userIds: missing.slice(offset, offset + 100) })
          scope.check()
          for (const user of users) publisherNames.set(user.id, user.username)
        }
      } catch (error) { scope.check(); failure = error }
      for (const subject of missing) resolved.set(subject, publisherNames.get(subject) ?? (failure === undefined ? `发布者 ID：${shortId(subject)}` : unresolvedLabel(subject, failure)))
    }
    return resolved
  }
  let redrawIdentity = () => {}
  interaction.subscribe(() => {
    identity = undefined; ownerLabels.clear(); publisherNames.clear()
    redrawIdentity()
  })
  const hasOpenModal = () => doc.querySelector('[role="dialog"][aria-modal="true"]') !== null
  const bindAutoRefresh = (hostPage: 'resources' | 'subscriptions', trigger: () => void): (() => void) => {
    const win = doc.defaultView
    const listeners = new AbortController()
    const listenerSignal = AbortSignal.any([signal, listeners.signal])
    const routeMatches = (hash: string) => hash.replace(/^#\/?/, '').split('?')[0] === hostPage
    const onVisibility = () => { if (doc.visibilityState === 'visible') trigger() }
    const onFocus = () => { trigger() }
    const onHashChange = () => { if (win && routeMatches(win.location.hash)) trigger() }
    doc.addEventListener('visibilitychange', onVisibility, { signal: listenerSignal })
    win?.addEventListener('focus', onFocus, { signal: listenerSignal })
    win?.addEventListener('hashchange', onHashChange, { signal: listenerSignal })
    const unsubscribeNav = context.navigation?.subscribe?.(() => {
      if (context.navigation?.current?.()?.path === hostPage) trigger()
    })
    const dispose = () => { listeners.abort(); unsubscribeNav?.() }
    signal.addEventListener('abort', dispose, { once: true })
    return dispose
  }
  const accountOptions = (scope: InteractionScope) => {
    if (!scope.identity) throw new Error('请先登录 Teams 账号')
    return { identity: scope.identity, timeoutMs: longCallTimeoutMs }
  }
  const completed = async (scope: InteractionScope, fact: string, refreshPage: () => Promise<void>, warnings: string[] = []): Promise<boolean> => {
    if (!scope.current()) return false
    let refreshed = true
    await refreshResourceResult(refreshPage, error => {
      refreshed = false
      return scope.current() ? message('info', '操作已完成，刷新失败', `${fact}。页面刷新失败：${reasonOf(error)}${warningNote(warnings)}；请重试刷新。`, async () => { await completed(scope, fact, refreshPage, warnings) }) : undefined
    })
    return refreshed && scope.current()
  }
  const remoteKey = (action: string, id: string) => JSON.stringify([action, interaction.capture().identity?.serviceBindingId, id])
  const sameFields = (actual: object, expected: unknown) => expected !== null && typeof expected === 'object' && Object.keys(actual).length === Object.keys(expected).length && Object.entries(actual).every(([key, value]) => (expected as Record<string, unknown>)[key] === value)
  const mutatePublication = async (command: Record<string, unknown>, scope: InteractionScope, refreshPage: () => Promise<void>, fact: string) => {
    scope.check()
    let result: unknown
    try { result = await call(command, accountOptions(scope)) }
    catch (error) {
      scope.check()
      let refreshFailure = ''
      try { await refreshPage() } catch (refreshError) { refreshFailure = `；刷新失败：${reasonOf(refreshError)}` }
      scope.check()
      throw operationError(error, refreshFailure)
    }
    let receipt: PublishedResource
    try {
      receipt = checkedPublication(result)
      const release = command.version ? receipt.versions.find(item => item.version === command.version) : undefined
      if (receipt.id !== command.id
        || command.action === 'resource.withdraw' && receipt.status !== 'withdrawn'
        || command.action === 'resource.relist' && receipt.status !== (receipt.versions.length ? 'published' : 'draft')
        || command.action === 'version.withdraw' && release?.withdrawn !== true
        || command.action === 'version.relist' && (!release || release.withdrawn === true)
        || command.action === 'resource.ownership' && (!sameFields(receipt.owner, command.owner) || !sameFields(receipt.visibility, command.visibility))) throw new Error('返回的发布物与操作目标或终态不符')
    } catch (error) { throw new ResourceResultUnconfirmed(`${reasonOf(error)}；操作结果尚未确认，请刷新核实，不要直接重复提交`) }
    await completed(scope, fact, refreshPage)
  }

  const modelBasicParamLabels: ReadonlyArray<[string, string]> = [
    ['provider', '服务商'],
    ['model_id', '模型 ID'],
    ['base_url', '服务地址'],
    ['api_key', 'API 密钥'],
  ]
  const modelSharedAdvancedParamLabels: ReadonlyArray<[string, string]> = [
    ['api_style', 'API 样式'],
    ['max_context_tokens', '最大上下文'],
    ['max_output_tokens', '最大输出'],
    ['vision', '视觉输入'],
    ['stream', '流式输出'],
    ['stream_requires_finish_reason', '检查流式结束原因'],
    ['thinking_block_binding', '思考块处理'],
    ['auto_interleaved_thinking', '自动交错思考'],
    ['http_connect_timeout', '连接超时（秒）'],
    ['http_read_timeout', '读取超时（秒）'],
    ['http_max_retries', '最大重试次数'],
  ]
  const modelApiStyleLabels = new Map<string, string>([['chat_completions', 'Chat Completions'], ['responses', 'Responses']])
  const modelThinkingLabels = new Map<string, string>([['auto', '自动'], ['drop_block', '丢弃失配块'], ['error', '报错'], ['off', '关闭']])
  const modelLocalOnlyKeys = new Set(['metadata', 'verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options'])
  const modelKnownKeys = new Set(['id', 'name', ...modelBasicParamLabels.map(([k]) => k), ...modelSharedAdvancedParamLabels.map(([k]) => k), ...modelLocalOnlyKeys])
  const modelProviderLabels = new Map<string, string>(modelProviders)
  const formatModelParamValue = (key: string, value: unknown): string => {
    if (key === 'provider' && typeof value === 'string') return modelProviderLabels.get(value) ?? value
    if (key === 'api_style' && typeof value === 'string') return modelApiStyleLabels.get(value) ?? value
    if (key === 'thinking_block_binding' && typeof value === 'string') return modelThinkingLabels.get(value) ?? value
    if (typeof value === 'boolean') return value ? '是' : '否'
    if (typeof value === 'string') return value
    if (typeof value === 'number') return String(value)
    return JSON.stringify(value)
  }
  const formatTokenChip = (value: number): string => value >= 1000 && value % 1000 === 0 ? `${value / 1000}K 上下文` : `${value} 上下文`
  const hasModelValue = (record: Record<string, unknown>, key: string): boolean => Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== ''
  const expandedModelParams = new Set<string>()
  const expandedDescriptions = new Set<string>()
  const renderModelParametersView = (resourceId: string, content: string, format: string): HTMLElement | null => {
    let masked: Record<string, unknown>
    try {
      const normalized = normalizeModelValues(parseChrysConfiguration(content, modelFormat(format)))
      const effective: Record<string, unknown> = { ...modelDefaults, ...normalized }
      masked = maskModel(effective)
    } catch (error) {
      const box = doc.createElement('div'); box.className = 'arc-model-params'
      const note = doc.createElement('p'); note.className = ui.note; note.style.color = 'var(--ui-color-danger)'; note.style.margin = '0'
      note.textContent = `模型参数解析失败：${failureMessage(error)}`
      box.append(note)
      return box
    }
    const present = (key: string) => hasModelValue(masked, key)
    const sharedRows = [
      ...modelBasicParamLabels,
      ...modelSharedAdvancedParamLabels,
    ].filter(([key]) => present(key)).map(([key, label]) => [label, formatModelParamValue(key, masked[key])] as [string, string])
    const extraKeys = Object.keys(masked).filter(key => !modelKnownKeys.has(key) && present(key))
    if (!sharedRows.length && !extraKeys.length) return null
    const box = doc.createElement('div'); box.className = 'arc-model-params'
    const bar = doc.createElement('div'); bar.className = 'arc-param-bar'
    const chips: Array<{ text: string; mono?: boolean }> = []
    if (present('provider')) chips.push({ text: formatModelParamValue('provider', masked.provider) })
    if (present('model_id')) chips.push({ text: String(masked.model_id), mono: true })
    if (typeof masked.max_context_tokens === 'number') chips.push({ text: formatTokenChip(masked.max_context_tokens) })
    if (masked.vision === true) chips.push({ text: '视觉' })
    if (typeof masked.http_read_timeout === 'number') chips.push({ text: `${masked.http_read_timeout}s 超时` })
    if (chips.length < 3 && present('api_style')) chips.push({ text: formatModelParamValue('api_style', masked.api_style) })
    for (const item of chips.slice(0, 4)) {
      const chip = doc.createElement('span')
      chip.className = item.mono ? 'arc-param-chip arc-param-chip-mono' : 'arc-param-chip'
      chip.textContent = item.text
      chip.title = item.text
      bar.append(chip)
    }
    const toggle = doc.createElement('button'); toggle.type = 'button'; toggle.className = 'arc-param-toggle'
    const collapsedLabel = '模型参数 ▾'
    const expandedLabel = '收起参数 ▴'
    const expanded = expandedModelParams.has(resourceId)
    toggle.textContent = expanded ? expandedLabel : collapsedLabel
    toggle.setAttribute('aria-expanded', String(expanded))
    bar.append(toggle)

    const panel = doc.createElement('div'); panel.className = 'arc-param-panel'; panel.hidden = !expanded
    if (sharedRows.length) {
      const grid = doc.createElement('dl'); grid.className = 'arc-param-grid'
      for (const [label, value] of sharedRows) {
        const item = doc.createElement('div'); item.className = 'arc-param-item'
        const dt = doc.createElement('dt'); dt.textContent = label
        const dd = doc.createElement('dd'); dd.textContent = value
        item.append(dt, dd); grid.append(item)
      }
      panel.append(grid)
    }
    if (extraKeys.length) {
      const warn = doc.createElement('p'); warn.className = 'arc-param-footnote arc-param-warn'
      warn.textContent = `另含未验证字段：${extraKeys.join('、')}（暂不支持发布）`
      panel.append(warn)
    }
    toggle.addEventListener('click', () => {
      const next = panel.hidden
      if (next) expandedModelParams.add(resourceId)
      else expandedModelParams.delete(resourceId)
      panel.hidden = !next
      toggle.setAttribute('aria-expanded', String(next))
      toggle.textContent = next ? expandedLabel : collapsedLabel
    })
    box.append(bar, panel)
    return box
  }

  const modelForm = (title: string, onSubmit: (model: ModelFields) => Promise<void>, initial: Partial<ModelFields> = {}, submitText = '保存', existingProfile?: Record<string, unknown>) => showModelForm({
    title, initial, existingProfile, submitText, signal: localDialogSignal(), onSubmit,
    failure: error => ({ message: reasonOf(error), unconfirmed: error instanceof ResourceResultUnconfirmed }),
  })
  function pick(title: string, label: string, choices: Array<[string, string]>, initial = ''): Promise<string | null> { return new Promise(resolve => {
    const dialogSignal = AbortSignal.any([interaction.capture().signal, libraryDialogs.signal])
    const returnFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard
    const heading = doc.createElement('h3'); heading.textContent = title
    const field = doc.createElement('label'); field.className = ui.field; field.textContent = label
    const input = select(choices); input.value = initial || choices[0]?.[0] || ''; input.setAttribute('aria-label', label); field.append(input)
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonPrimary; submit.textContent = '继续'
    let unmountOverlay = () => { overlay.remove() }
    const finish = (value: string | null) => { dialogSignal.removeEventListener('abort', abort); unmountOverlay(); if (returnFocus?.isConnected) returnFocus.focus(); resolve(value) }
    const abort = () => finish(null)
    dialogSignal.addEventListener('abort', abort, { once: true })
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); abort() } }, { signal: dialogSignal })
    cancel.addEventListener('click', () => finish(null), { once: true })
    form.addEventListener('submit', event => { event.preventDefault(); finish(input.value) }, { once: true })
    actions.append(cancel, submit); form.append(heading, field, actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); input.focus()
  }) }
  const ownershipDialog = (view: PublicationManagementCard, choices: PublicationOwnershipChoice[]): Promise<{ owner: ResourceOwner; visibility: ResourceVisibility } | null> => new Promise(resolve => {
    const dialogSignal = interaction.capture().signal
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard
    const heading = doc.createElement('h3'); heading.textContent = `归属与共享范围：${view.publication.name}`
    const ownerField = doc.createElement('label'); ownerField.className = ui.field; ownerField.textContent = '归属'
    const ownerSearch = doc.createElement('input'); ownerSearch.type = 'search'; ownerSearch.placeholder = '搜索归属团队或个人'; ownerSearch.setAttribute('aria-label', '搜索归属')
    const ownerSelect = select(choices.map(choice => [choice.key, choice.label])); ownerSelect.setAttribute('aria-label', '归属'); ownerSelect.value = view.ownership.ownerKey
    if (choices.length > 5) ownerField.append(ownerSearch)
    ownerField.append(ownerSelect)
    const scopeField = doc.createElement('label'); scopeField.className = ui.field; scopeField.textContent = '共享范围'
    const scopeSearch = doc.createElement('input'); scopeSearch.type = 'search'; scopeSearch.placeholder = '搜索共享范围或团队'; scopeSearch.setAttribute('aria-label', '搜索共享范围')
    const scopeSelect = select([]); scopeSelect.setAttribute('aria-label', '共享范围')
    scopeField.append(scopeSearch, scopeSelect)
    const warning = inlineWarning(doc)
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonPrimary; submit.textContent = '确定'
    let unmountOverlay = () => { overlay.remove() }
    const close = (value: { owner: ResourceOwner; visibility: ResourceVisibility } | null) => { dialogSignal.removeEventListener('abort', onAbort); unmountOverlay(); resolve(value) }
    const onAbort = () => close(null)
    dialogSignal.addEventListener('abort', onAbort, { once: true })
    cancel.addEventListener('click', () => close(null), { once: true })
    const selectedOwner = () => choices.find(choice => choice.key === ownerSelect.value) ?? choices[0]!
    const refreshWarning = () => {
      const reason = view.ownership.blockedOwnerKeys[ownerSelect.value] ?? view.ownership.blockedScopeKeys[scopeSelect.value]
      warning.textContent = reason ?? ''; warning.style.display = reason ? '' : 'none'; submit.disabled = !!reason
    }
    const renderOwners = () => {
      const q = ownerSearch.value.trim().toLowerCase()
      const previous = ownerSelect.value
      const filtered = q ? choices.filter(choice => choice.label.toLowerCase().includes(q) || choice.key.toLowerCase().includes(q)) : choices
      const list = filtered.length ? filtered : choices
      ownerSelect.replaceChildren(...list.map(choice => { const option = doc.createElement('option'); option.value = choice.key; option.textContent = choice.label; return option }))
      ownerSelect.value = list.some(choice => choice.key === previous) ? previous : list[0]!.key
    }
    const syncScopes = (initial = false) => {
      const owner = selectedOwner(), previous = initial ? view.ownership.scopeKey : scopeSelect.value
      const q = scopeSearch.value.trim().toLowerCase()
      scopeSearch.hidden = owner.scopes.length <= 5
      const filtered = q ? owner.scopes.filter(scope => scope.label.toLowerCase().includes(q) || scope.key.toLowerCase().includes(q)) : owner.scopes
      const list = filtered.length ? filtered : owner.scopes
      scopeSelect.replaceChildren(...list.map(scope => { const option = doc.createElement('option'); option.value = scope.key; option.textContent = scope.label; return option }))
      scopeSelect.value = list.some(scope => scope.key === previous) ? previous : (list.some(scope => scope.key === owner.defaultScopeKey) ? owner.defaultScopeKey : list[0]!.key)
      refreshWarning()
    }
    ownerSearch.addEventListener('input', () => { renderOwners(); syncScopes() }, { signal: dialogSignal })
    scopeSearch.addEventListener('input', () => syncScopes(), { signal: dialogSignal })
    ownerSelect.addEventListener('change', () => { scopeSearch.value = ''; syncScopes() }, { signal: dialogSignal })
    scopeSelect.addEventListener('change', refreshWarning, { signal: dialogSignal })
    syncScopes(true)
    form.addEventListener('submit', event => {
      event.preventDefault()
      if (submit.disabled) return
      const owner = selectedOwner(), scope = owner.scopes.find(scope => scope.key === scopeSelect.value)!
      close({ owner: owner.owner, visibility: scope.visibility })
    })
    actions.append(cancel, submit); form.append(heading, ownerField, scopeField, warning, actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); ownerSelect.focus()
  })
  const obtainConflictDialog = (conflicts: ObtainConflict[], restoring = false, continuation?: '应用' | '同步', existingNames: string[] = []): Promise<{ choice: 'overwrite' | 'copy'; names?: Record<string, string> } | null> => new Promise(resolve => {
    const dialogSignal = interaction.capture().signal
    if (dialogSignal.aborted) { resolve(null); return }
    const canCopy = conflicts.every(conflict => conflict.canCopy !== false)
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard; form.style.width = 'min(560px, 92vw)'
    const heading = doc.createElement('h3'); heading.textContent = canCopy ? 'Teams 中的资源有改动' : conflicts.length > 1 ? '这些资源需要恢复' : conflicts[0].problemKind === 'missing' ? '这份资源的文件不完整' : '这份资源的格式有误'
    const hint = doc.createElement('p'); hint.className = ui.note; hint.style.whiteSpace = 'pre-line'
    hint.textContent = conflicts.map(conflict => canCopy
      ? `「${conflict.name}」的文件和上次保存不一样，${continuation ? `继续${continuation}前需先恢复为` : restoring ? '即将恢复为' : '即将获取'} v${conflict.nextVersion}。直接${restoring ? '恢复' : '获取'}会丢弃当前改动；你也可以填一个名称，先把改动另存为新资源。`
      : `「${conflict.name}」${conflict.problem ?? '文件无法正常使用'}${continuation ? `，无法继续${continuation}` : ''}。是否重新下载 v${conflict.nextVersion} 覆盖${continuation ? '后继续' : ''}？`).join('\n')
    form.append(heading, hint)
    if (canCopy && conflicts.some(item => item.bundledMcp)) hint.textContent += '\n' + mcpCopyNotice
    const inputs = new Map<string, HTMLInputElement>()
    const copyFields = doc.createElement('div'); copyFields.style.display = 'flex'; copyFields.style.flexDirection = 'column'; copyFields.style.gap = 'var(--ui-space-1)'
    if (canCopy) for (const conflict of conflicts) {
      const field = doc.createElement('label'); field.className = ui.field; field.textContent = `${conflict.name} 副本名称`
      const input = doc.createElement('input'); input.autocomplete = 'off'; input.value = conflict.name.slice(0, conflict.category === 'skill' ? 58 : 154).replace(/-+$/, '') + '-local'
      input.setAttribute('aria-label', `${conflict.name} 副本名称`)
      field.append(input); copyFields.append(field); inputs.set(conflict.id, input)
    }
    const validation = doc.createElement('p'); validation.className = ui.note; validation.setAttribute('role', 'status')
    form.append(copyFields, validation)
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const overwrite = doc.createElement('button'); overwrite.type = 'button'; overwrite.className = ui.button; overwrite.textContent = restoring ? canCopy ? '放弃改动，恢复原版' : '恢复原版' : '覆盖本地内容并获取'
    const saveCopy = doc.createElement('button'); saveCopy.type = 'submit'; saveCopy.className = ui.buttonPrimary; saveCopy.textContent = restoring ? '另存一份再恢复' : '另存一份再获取'
    const validate = () => {
      const error = conflicts.map(conflict => copyNameError(inputs.get(conflict.id)?.value.trim(), conflict.category === 'skill')).find(Boolean)
      saveCopy.disabled = !canCopy || !!error
      const duplicate = [...inputs.values()].some(input => existingNames.includes(input.value.trim()))
      validation.textContent = canCopy ? error ?? (duplicate ? '已有同名资源，将保留两份独立资源。' : '') : ''
      return canCopy && !error
    }
    for (const input of inputs.values()) input.addEventListener('input', validate)
    validate()
    let unmountOverlay = () => { overlay.remove() }
    const finish = (value: { choice: 'overwrite' | 'copy'; names?: Record<string, string> } | null) => { dialogSignal.removeEventListener('abort', abort); unmountOverlay(); resolve(value) }
    const abort = () => finish(null)
    dialogSignal.addEventListener('abort', abort, { once: true })
    cancel.addEventListener('click', () => finish(null), { once: true })
    overwrite.addEventListener('click', () => finish({ choice: 'overwrite' }), { once: true })
    form.addEventListener('submit', event => {
      event.preventDefault()
      if (!validate()) return
      const names: Record<string, string> = {}
      for (const [id, input] of inputs) names[id] = input.value.trim()
      finish({ choice: 'copy', names })
    })
    actions.append(cancel, overwrite); if (canCopy) actions.append(saveCopy)
    form.append(actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); cancel.focus()
  })
  const resolveObtain = async (id: string, version: string, updateBasis?: UpdateBasis, scope = interaction.account(), restoreTarget?: NonNullable<LocalResourcePage['cards'][string]['recovery']>['target']) => {
    const result = await acquire({action:'resource.obtain',id,version,...(updateBasis ? {updateBasis} : {}),...(restoreTarget ? {restoreTarget} : {})},scope)
    if (result.state === 'cancelled') return {done:false as const}
    if (result.state === 'failed') throw new Error(result.message)
    if (result.state !== 'ok') throw new ResourceResultUnconfirmed(acquisitionFailure(result))
    if (!result.acquired.some(item => item.id === id && item.version === version)) throw new ResourceResultUnconfirmed('获取完成事实与目标不符，请刷新核实')
    return {done:true as const,warnings:result.warnings,pendingSync:result.pendingSync}
  }
  const goToLocalAction = (category: string, name: string) => context.navigation ? { label: '前往我的资源', onClick: () => { void context.navigation!.go(myResourcesLink(category, name)).catch(context.reportError) } } : undefined
  const goToPublishedAction = () => context.navigation ? { label: '前往我的发布', onClick: () => { void context.navigation!.go('#publications').catch(context.reportError) } } : undefined
  if (mode === 'market') {
    container.id = 'agent-resource-market'
    container.innerHTML = `<header class="arc-page-head"><span class="arc-page-head-left"><h2>资源广场</h2><span data-count class="arc-head-count"></span></span><span class="arc-page-head-actions" data-head-actions></span></header><div class="catalog-categories" data-categories role="group" aria-label="资源分类"></div><div class="page-toolbar" role="region" aria-label="资源工具栏"><input data-search type="search" aria-label="搜索资源" placeholder="搜索 Agent、MCP、Skill、模型、插件…"><span data-tools></span><span data-scopes role="group" aria-label="共享范围"></span><span data-view-toggle role="group" aria-label="视图切换"><button type="button" data-view="grid" aria-label="网格视图" aria-pressed="true">${GRID_VIEW_SVG}</button><button type="button" data-view="list" aria-label="列表视图" aria-pressed="false">${LIST_VIEW_SVG}</button></span></div><div data-results data-resource-results></div><div data-pagination hidden></div>`
    const style = doc.createElement('style')
    style.textContent = `#agent-resource-market{width:100%;max-width:none;min-width:0;box-sizing:border-box;gap:14px}
#agent-resource-market .market-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--ui-space-2)}
#agent-resource-market .market-head p{margin:0;font-size:var(--ui-font-size-caption);color:var(--ui-color-faint)}
#agent-resource-market .market-head button{flex:none}
#agent-resource-market .page-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:0;min-width:0}
#agent-resource-market .page-toolbar > .ui-button{flex:none;white-space:nowrap;height:32px;min-height:32px;padding:0 11px;font-size:12.5px}
#agent-resource-market [data-search]{flex:1 1 200px;min-width:150px;max-width:300px;height:32px;box-sizing:border-box;font:inherit;font-size:13px;padding:0 11px;border:1px solid var(--ui-color-border-strong);border-radius:8px;background:var(--ui-color-surface);color:var(--ui-color-text)}
#agent-resource-market [data-search]:focus{outline:none;border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft)}
#agent-resource-market [data-tools]{display:flex;flex:0 1 auto;min-width:0;gap:6px;flex-wrap:wrap}
#agent-resource-market select{width:auto;min-width:0;max-width:100%;height:32px;font:inherit;font-size:12.5px;padding:0 26px 0 10px;border:1px solid var(--ui-color-border-strong);border-radius:8px;background-color:var(--ui-color-surface);background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2714%27 height=%2714%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%237a8699%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 8px center;background-size:14px 14px;color:var(--ui-color-text);appearance:none;-webkit-appearance:none}
#agent-resource-market [data-view-toggle]{display:inline-flex;align-items:center;height:32px;padding:2px;gap:2px;box-sizing:border-box;border:1px solid var(--ui-color-divider);border-radius:8px;background:var(--ui-color-surface-sunken);margin-left:auto}
#agent-resource-market [data-view-toggle] button{display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--ui-color-muted);padding:0 7px;height:26px;min-height:0;width:auto;cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
#agent-resource-market [data-view-toggle] button:hover{color:var(--ui-color-text)}
#agent-resource-market [data-view-toggle] button[aria-pressed=true]{background:var(--ui-color-surface);color:var(--ui-color-text);box-shadow:var(--ui-shadow-block)}
#agent-resource-market .catalog-categories{display:flex;flex-wrap:wrap;gap:18px;margin-bottom:0;border-bottom:1px solid var(--ui-color-divider);padding-bottom:0}
#agent-resource-market .catalog-categories button{border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:transparent;color:var(--ui-color-text-secondary);font-size:13.5px;font-weight:500;padding:8px 2px;border-radius:0;min-height:0;width:auto;cursor:pointer;transition:color .14s ease,border-color .14s ease}
#agent-resource-market .catalog-categories button:hover{color:var(--ui-color-text)}
#agent-resource-market .catalog-categories button[aria-pressed=true]{background:transparent;color:var(--ui-color-text);border-bottom-color:var(--ui-color-primary);font-weight:600}
#agent-resource-market [data-scopes]{display:flex;gap:5px;flex-wrap:wrap;align-items:center}#agent-resource-market [data-scopes] .scope-divider{width:1px;height:14px;background:var(--ui-color-border);margin:0 3px;flex:0 0 auto}
#agent-resource-market [data-scopes] button{border:1px solid var(--ui-color-border-strong);background:var(--ui-color-surface);color:var(--ui-color-text-secondary);border-radius:999px;padding:3px 10px;font-size:12px;font-weight:500;min-height:28px;width:auto;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}
#agent-resource-market [data-scopes] button:hover{border-color:var(--ui-color-ring);color:var(--ui-color-text)}
#agent-resource-market [data-scopes] button[aria-pressed=true]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);border-color:transparent;font-weight:600}
#agent-resource-market .resource-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,265px),1fr));grid-auto-rows:1fr;gap:14px;width:100%;min-width:0}
#agent-resource-market .resource-card{display:flex;flex-direction:column;gap:11px;padding:16px 18px;border-radius:var(--ui-radius-card);border:var(--ui-border-block);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);min-width:0;overflow:hidden;transition:border-color .15s ease,box-shadow .15s ease}
#agent-resource-market .resource-card:hover{border-color:var(--ui-color-border-strong);box-shadow:var(--ui-shadow-card)}
#agent-resource-market .resource-card-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
#agent-resource-market .resource-card-top-tags{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;min-width:0}
#agent-resource-market .resource-card .resource-icon{width:36px;height:36px;border-radius:9px;flex:none;display:inline-grid;place-items:center}
#agent-resource-market .resource-card h3{margin:0;font-family:var(--ui-font-family-mono);font-size:14px;font-weight:650;letter-spacing:-.01em;color:var(--ui-color-text);display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;line-height:1.4;height:2.8em;flex:none}
#agent-resource-market .resource-description{margin:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;overflow-wrap:anywhere;line-height:1.55;height:4.65em;flex:none;font-size:12.5px;color:var(--ui-color-text-secondary)}
#agent-resource-market .resource-badge{flex:none;align-self:center;font-size:11.5px;font-weight:550;line-height:1.5;padding:1px 7px;border-radius:6px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);color:var(--ui-color-text-secondary);white-space:nowrap}
#agent-resource-market .resource-badge-ver{font-family:var(--ui-font-family-mono);font-size:11px;font-weight:550;color:var(--ui-color-muted)}
#agent-resource-market .resource-badge-scope{border-radius:999px;border-color:transparent;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
#agent-resource-market .resource-badge-scope.is-public{background:var(--ui-color-info-soft);color:var(--ui-color-info)}
#agent-resource-market .resource-meta{margin:0;padding:0;display:flex;flex-wrap:wrap;gap:4px 6px;align-items:center;font-size:12px;color:var(--ui-color-muted);font-variant-numeric:tabular-nums}
#agent-resource-market .resource-card footer{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:11px;border-top:1px solid var(--ui-color-divider)}
#agent-resource-market .resource-card-owner{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;color:var(--ui-color-muted);overflow:hidden}
#agent-resource-market .resource-card-owner [data-owner-subject],#agent-resource-market .resource-card-owner [data-owner-group]{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#agent-resource-market .resource-owner-sep{color:var(--ui-color-faint);flex:none}
#agent-resource-market .resource-card-ops{display:inline-flex;align-items:center;gap:6px;flex:none}
#agent-resource-market .resource-card footer button{height:28px;min-height:28px;padding:0 10px;font-size:12px;white-space:nowrap}
#agent-resource-market .resource-card footer .resource-apply-entry{background:var(--ui-color-primary-soft);border-color:transparent;color:var(--ui-color-primary-deep);font-weight:600}
#agent-resource-market .resource-card footer .resource-apply-entry:hover:not(:disabled){background:var(--ui-color-primary);color:var(--ui-color-surface)}
#agent-resource-market .resource-card footer .resource-apply-entry:disabled{background:var(--ui-color-success-soft);color:var(--ui-color-success);border-color:transparent;opacity:1}
#agent-resource-market .resource-rows{display:grid;grid-auto-rows:1fr;background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden}
#agent-resource-market .resource-row{display:flex;flex-wrap:nowrap;align-items:center;gap:12px 14px;padding:12px 16px;border:0;border-radius:0;box-shadow:inset 0 -1px 0 var(--ui-color-divider);background:transparent;min-width:0;transition:background-color .12s ease}
#agent-resource-market .resource-row:last-child{box-shadow:none}
#agent-resource-market .resource-row:hover{background:var(--ui-color-surface-sunken)}
#agent-resource-market .resource-row .resource-icon{width:34px;height:34px;border-radius:9px;flex:none;display:inline-grid;place-items:center}
#agent-resource-market .resource-row-name{flex:1 1 200px;min-width:0;display:grid;gap:2px}
#agent-resource-market .resource-row-name strong{font-family:var(--ui-font-family-mono);font-size:13.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#agent-resource-market .resource-row .resource-description{height:1.55em;-webkit-line-clamp:1}
#agent-resource-market .resource-row .resource-meta{flex:0 1 auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#agent-resource-market .resource-row .resource-owner{flex:0 1 auto;max-width:160px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;color:var(--ui-color-muted)}
#agent-resource-market .resource-row button{flex:none;white-space:nowrap}
@media(max-width:760px){#agent-resource-market .resource-row{flex-wrap:wrap}}
#agent-resource-market [data-pagination]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--ui-space-2);font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}
#agent-resource-market .resource-pages{display:flex;gap:var(--ui-space-1);align-items:center}
#agent-resource-market .resource-pages button{min-width:30px;min-height:30px;width:auto;padding:0 var(--ui-space-1);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text);cursor:pointer}
#agent-resource-market .resource-pages button[aria-current=true]{background:var(--ui-color-primary);border-color:var(--ui-color-primary);color:var(--ui-color-surface)}
#agent-resource-market .resource-pages button:disabled{opacity:.5;cursor:not-allowed}
#agent-resource-market .resource-pages-gap{min-width:30px;text-align:center;color:var(--ui-color-muted)}
#agent-resource-market .catalog-categories button:disabled,#agent-resource-market [data-view-toggle] button:disabled,#agent-resource-market select:disabled{opacity:.5;cursor:not-allowed}
#agent-resource-market .market-kind-toggle{display:flex;gap:var(--ui-space-1);margin-bottom:var(--ui-space-2)}
#agent-resource-market .market-kind-toggle button{border:1px solid var(--ui-color-border);background:var(--ui-color-surface);color:var(--ui-color-text-secondary);border-radius:999px;padding:4px 14px;font-size:var(--ui-font-size-note);min-height:0;width:auto;cursor:pointer}
#agent-resource-market .market-kind-toggle button[aria-pressed=true]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-hover);border-color:transparent}`
    container.append(style, dialogStyle)
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!
    if (context.navigation) {
      const myPubsBtn = button('我的发布', async () => { await context.navigation!.go('#publications') })
      get('[data-head-actions]').append(myPubsBtn)
    }
    const tool = select([['', '全部工具']])
    tool.setAttribute('aria-label', '工具筛选')
    const syncToolOptions = () => {
      const selected = tool.value
      tool.replaceChildren(...[['', '全部工具'] as [string, string], ...adapterList.map(adapter => [adapter.toolType ?? adapter.id, adapter.name] as [string, string])].map(([id, name]) => {
        const option = doc.createElement('option')
        option.value = id
        option.textContent = name
        return option
      }))
      tool.value = selected
    }
    const loadToolOptions = () => { ensureAdaptersLoaded(syncToolOptions) }
    tool.addEventListener('pointerdown', loadToolOptions, { once: true, signal })
    tool.addEventListener('focus', loadToolOptions, { once: true, signal })
    const group = select([['', '全部群组']])
    group.setAttribute('aria-label', '群组筛选')
    const sort = select([['recent', '最近更新'], ['name', '名称']])
    sort.setAttribute('aria-label', '排序方式')
    get('[data-tools]').append(tool, group, sort)
    const state = { search: '', category: '', scope: '', sort: 'recent', view: 'grid' }
    const pager = resourcePagination(doc, signal, () => void run(refresh))
    const queryChanged = () => { pager.reset(); void run(refresh) }
    let items: PublishedResource[] = []
    let acquisitionCards: SquareAcquisitionPage['cards'] = {}
    const MARKET_PAGE_BASE = 12
    let gridColumns = 0
    const pageCapacity = (base: number) => gridColumns > 0 ? gridColumns * Math.ceil(base / gridColumns) : base
    const latest = (item: PublishedResource) => item.versions.find(release => release.version === acquisitionCards[item.id]?.defaultVersion)
    const scopeLabel = (item: PublishedResource) => item.visibility.kind === 'public' ? '公开' : item.visibility.kind === 'group' ? '团队共享' : '仅自己'
    const confirmObtainPlan = (item: PublishedResource, version: string, scope: InteractionScope & { identity: PublishPreparation['identity'] }): Promise<boolean> => new Promise((resolve, reject) => {
      if (scope.signal.aborted) { resolve(false); return }
      const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', '获取资源')
      const panel = doc.createElement('section'); panel.className = ui.dialogCard
      const head = doc.createElement('div'); head.className = 'arc-dialog-head'
      const heading = doc.createElement('h3'); heading.textContent = '获取资源'
      const closeIcon = doc.createElement('button'); closeIcon.type = 'button'; closeIcon.className = 'arc-dialog-close'; closeIcon.setAttribute('aria-label', '关闭弹窗'); closeIcon.textContent = '×'
      head.append(heading, closeIcon)
      const body = doc.createElement('p'); body.className = 'resource-loading'; body.textContent = '正在获取资源信息…'
      const actions = doc.createElement('div'); actions.className = ui.actions
      const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
      const confirm = doc.createElement('button'); confirm.type = 'button'; confirm.className = ui.buttonPrimary; confirm.textContent = '确认'; confirm.disabled = true
      let closed = false
      let unmountOverlay = () => { overlay.remove() }
      const cleanup = () => { scope.signal.removeEventListener('abort', onAbort); overlay.removeEventListener('keydown', onKeydown); unmountOverlay() }
      const finish = (value: boolean) => { if (closed) return; closed = true; cleanup(); resolve(value) }
      const fail = (error: unknown) => { if (closed) return; closed = true; cleanup(); reject(error) }
      const onAbort = () => finish(false)
      const onKeydown = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false) } }
      scope.signal.addEventListener('abort', onAbort, { once: true })
      overlay.addEventListener('keydown', onKeydown)
      closeIcon.addEventListener('click', () => finish(false), { once: true })
      cancel.addEventListener('click', () => finish(false), { once: true })
      confirm.addEventListener('click', () => { if (!confirm.disabled) finish(true) })
      actions.append(cancel, confirm); panel.append(head, body, actions); overlay.append(panel); unmountOverlay = mountResourceOverlay(overlay, scope.signal); cancel.focus()
      void call<Array<{ resource: PublishedResource; version: string; files: string[] }>>({ action: 'resource.inspect', id: item.id, version }, accountOptions(scope)).then(plan => {
        if (closed) return
        if (!scope.current()) { finish(false); return }
        body.className = ui.note
        body.textContent = `将获取 ${plan.map(formatObtainPlanEntry).join('、')}。获取不会执行或应用内容。`
        confirm.disabled = false
        confirm.focus()
      }).catch(error => { fail(error) })
    })
    const obtain = (item: PublishedResource, targetVersion?: string, onDone?: () => void, card = acquisitionCards[item.id]) => {
      const version = targetVersion ?? card?.defaultVersion
      const key = remoteKey('obtain', item.id)
      const value = button('获取', async () => {
        const scope = interaction.account()
        if (!version) throw new Error('没有可获取版本')
        if (!await confirmObtainPlan(item, version, scope)) return
        scope.check()
        const obtained = await resolveObtain(item.id, version, undefined, scope)
        if (!obtained.done || !scope.current()) return
        await completed(scope, `「${item.name}」已获取到我的资源`, async () => {
          await refresh(); scope.check(); onDone?.()
          void message('success', '操作成功', obtainedMessage(item.name, obtained.pendingSync, obtained.warnings), undefined, goToLocalAction(item.category, item.name))
        }, obtained.warnings)
      }, key)
      value.className = `${ui.button} resource-apply-entry`
      const action = version ? card?.versions[version] : undefined
      if (!action) { value.disabled = true; value.title = '没有可获取版本' }
      else { if (!action.enabled) value.disabled = true; if (action.kind === 'obtained') value.textContent = '已获取'; if (action.reason) value.title = action.reason }
      return value
    }
    const detailDialog = (item: PublishedResource, card: SquareAcquisitionPage['cards'][string]): Promise<void> => new Promise(resolve => {
      const dialogSignal = interaction.capture().signal
      const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
      const panel = doc.createElement('section'); panel.className = ui.dialogCard; panel.style.width = 'min(760px, 92vw)'; panel.style.maxHeight = '85vh'; panel.style.overflowY = 'auto'
      const newest = item.versions.find(release => release.version === card.defaultVersion)
      const head = doc.createElement('div'); head.className = 'arc-detail-head'
      const identity = doc.createElement('div'); identity.className = 'arc-detail-identity'
      const titleWrap = doc.createElement('div'); titleWrap.className = 'arc-detail-title-wrap'
      const titleRow = doc.createElement('div'); titleRow.className = 'arc-detail-title-row'
      const heading = doc.createElement('h3'); heading.textContent = item.name
      const catTag = doc.createElement('span'); catTag.className = 'arc-type-pill'; catTag.textContent = `${marketLabels[item.category]} · ${item.toolType ?? '通用'}`
      const scopeTag = doc.createElement('span')
      scopeTag.className = item.visibility.kind === 'public' ? 'arc-scope-pill is-public' : item.visibility.kind === 'group' ? 'arc-scope-pill is-group' : 'arc-scope-pill'
      scopeTag.textContent = scopeLabel(item)
      titleRow.append(heading, catTag, scopeTag)
      const subBadge = subscriberCountBadge(doc, item.subscriberCount)
      if (subBadge) titleRow.append(subBadge)
      const desc = doc.createElement('p'); desc.className = 'arc-detail-desc'; desc.textContent = item.description ?? '暂无描述'
      titleWrap.append(titleRow, desc)
      identity.append(categoryIconTile(doc, item.category, 'arc-cat-tile-lg', 22), titleWrap)
      const closeIcon = doc.createElement('button'); closeIcon.type = 'button'; closeIcon.className = 'arc-dialog-close'; closeIcon.setAttribute('aria-label', '关闭弹窗'); closeIcon.innerHTML = uiIconSvg('x', 16)
      head.append(identity, closeIcon)
      const metrics = doc.createElement('dl'); metrics.className = 'arc-detail-metrics'
      const metricCard = (key: string, value: string, mono = false): HTMLElement => {
        const box = doc.createElement('div'); box.className = 'arc-detail-metric'
        const dt = doc.createElement('dt'); dt.textContent = key
        const dd = doc.createElement('dd'); if (mono) dd.className = 'mono'; dd.textContent = value
        box.append(dt, dd); metrics.append(box); return dd
      }
      metricCard('发布者', `${ownerLabelOf(item.owner)} · ${scopeLabel(item)}`)
      metricCard('类别', `${marketLabels[item.category]} · ${item.toolType ?? '通用'}`)
      if (typeof item.subscriberCount === 'number') metricCard('获取人数', formatSubscriberCount(item.subscriberCount), true)
      const depValue = metricCard('依赖', newest?.dependencyCount ? `${newest.dependencyCount} 项，获取时一并下载并展示计划` : '无')
      metricCard('凭据', newest?.credentialRefs.length ? `应用时需绑定凭据：${newest.credentialRefs.join('、')}` : '无凭据要求')
      const historyHead = doc.createElement('div'); historyHead.className = 'arc-detail-sec-head'
      const historyLabel = doc.createElement('span'); historyLabel.textContent = '历史版本'
      const historyCount = doc.createElement('span'); historyCount.className = 'arc-head-count'; historyCount.textContent = String(item.versions.length)
      historyHead.append(historyLabel, historyCount)
      const history = doc.createElement('div'); history.className = 'arc-versions-card'
      let unmountOverlay = () => { overlay.remove() }
      const close = () => { dialogSignal.removeEventListener('abort', abort); overlay.removeEventListener('keydown', onKeydown); unmountOverlay(); resolve() }
      const abort = () => close()
      const onKeydown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') { event.preventDefault(); close(); return }
        if (event.key !== 'Tab') return
        const focusable = [...panel.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLAnchorElement>('button, [href], input, select, textarea')].filter(element => (!('disabled' in element) || !element.disabled) && element.offsetParent !== null)
        if (!focusable.length) return
        const first = focusable[0], last = focusable[focusable.length - 1]
        const active = doc.activeElement
        if (event.shiftKey) { if (active === first || !panel.contains(active)) { event.preventDefault(); last.focus() } }
        else if (active === last || !panel.contains(active)) { event.preventDefault(); first.focus() }
      }
      dialogSignal.addEventListener('abort', abort, { once: true })
      closeIcon.addEventListener('click', close, { once: true })
      const humanBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
      for (const version of [...item.versions].sort((x, y) => versionDescending(y.version, x.version))) {
        const row = doc.createElement('div'); row.className = 'arc-version'
        const main = doc.createElement('div'); main.className = 'arc-version-main'
        const top = doc.createElement('div'); top.className = 'arc-version-top'
        const strong = doc.createElement('strong'); strong.textContent = `v${version.version}`
        top.append(strong)
        if (version.withdrawn) {
          const state = doc.createElement('span'); state.className = 'arc-version-badge'; state.textContent = '已下架'; top.append(state)
        } else if (version.version === card.defaultVersion) {
          const latestTag = doc.createElement('span'); latestTag.className = 'arc-version-badge arc-version-badge-ok'; latestTag.textContent = '最新'; top.append(latestTag)
        }
        const metaText = doc.createElement('span'); metaText.className = 'arc-version-meta'; metaText.textContent = `${formatDateTime(version.createdAt)} · ${humanBytes(version.bytes)}`
        top.append(metaText)
        main.append(top)
        if (version.note) {
          const note = doc.createElement('span'); note.className = 'vsum'; note.textContent = version.note; note.title = version.note
          main.append(note)
        }
        const ops = doc.createElement('div'); ops.className = ui.actions; ops.append(obtain(item, version.version, close, card))
        row.append(main, ops)
        history.append(row)
      }
      if (!item.versions.length) {
        const empty = doc.createElement('p'); empty.className = ui.note; empty.style.padding = '16px'; empty.style.margin = '0'; empty.textContent = '暂无版本。'
        history.append(empty)
      }
      const actions = doc.createElement('div'); actions.className = `${ui.actions} arc-dialog-footer`
      const closeBtn = doc.createElement('button'); closeBtn.type = 'button'; closeBtn.className = ui.button; closeBtn.textContent = '关闭'; closeBtn.addEventListener('click', close, { once: true })
      actions.append(closeBtn)
      panel.append(head, metrics, historyHead, history, actions)
      overlay.addEventListener('keydown', onKeydown)
      overlay.append(panel); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); closeBtn.focus()
      if (newest) void (async () => {
        try {
          const plan = await call<Array<{ resource: PublishedResource; version: string; dependencies: Array<{ resourceId: string; version: string }> }>>({ action: 'resource.inspect', id: item.id, version: newest.version })
          const deps = plan.find(entry => entry.resource.id === item.id)?.dependencies ?? []
          depValue.textContent = deps.length ? deps.map(dep => `${plan.find(entry => entry.resource.id === dep.resourceId)?.resource.name ?? dep.resourceId}@${dep.version}`).join('、') : '无'
        } catch (error) { if (!signal.aborted) depValue.textContent = `加载失败（${failureMessage(error)}）` }
      })()
    })
    const badge = (text: string, variant?: 'scope' | 'public' | 'ver') => {
      const value = doc.createElement('span')
      value.className = variant === 'public' ? 'resource-badge resource-badge-scope is-public' : variant === 'scope' ? 'resource-badge resource-badge-scope' : variant === 'ver' ? 'resource-badge resource-badge-ver' : 'resource-badge'
      value.textContent = text
      return value
    }
    let resourceDetailsOpen = false
    const detailsButton = (title: string, detail: string) => {
      const value = button('查看详情', async () => {
        if (resourceDetailsOpen) return
        resourceDetailsOpen = true
        const pending = message('info', title, detail)
        value.disabled = true
        try { await pending } finally {
          resourceDetailsOpen = false; value.disabled = false
          if (value.isConnected && !signal.aborted) value.focus()
        }
      })
      return value
    }
    const resourceDetails = (item: PublishedResource) => {
      const value = button('查看详情', async () => {
        if (resourceDetailsOpen) return
        resourceDetailsOpen = true
        value.disabled = true
        try {
          const scope = interaction.account()
          const page = checkedSquareAcquisitionPage(await call({ action: 'resource.detail', id: item.id }, accountOptions(scope)))
          scope.check()
          if (page.items.length !== 1 || page.items[0]!.id !== item.id) throw new Error('资源详情回复与所选资源不符')
          const current = page.items[0]!
          await refreshOwnerLabels([current], scope); scope.check()
          await detailDialog(current, page.cards[current.id]!)
        } finally {
          resourceDetailsOpen = false; value.disabled = false
          if (value.isConnected && !signal.aborted) value.focus()
        }
      })
      return value
    }
    const resourceMeta = (item: PublishedResource) => {
      const meta = doc.createElement('p'); meta.className = 'resource-meta'
      const newest = latest(item)
      const parts = [
        newest ? `v${newest.version}` : '无可获取版本',
        newest ? `更新于 ${newest.createdAt.slice(0, 10)}` : '',
        newest?.dependencyCount ? `依赖 ${newest.dependencyCount} 项` : '',
        newest?.credentialRefs.length ? '需绑定凭据' : '',
      ].filter(Boolean)
      meta.textContent = parts.join(' · ')
      return meta
    }
    const gridCard = (item: PublishedResource) => {
      const article = doc.createElement('article'); article.className = 'resource-card'
      const top = doc.createElement('div'); top.className = 'resource-card-top'
      const topTags = doc.createElement('span'); topTags.className = 'resource-card-top-tags'
      topTags.append(badge(marketLabels[item.category]))
      const ver = latest(item)?.version
      if (ver) topTags.append(badge(`v${ver}`, 'ver'))
      topTags.append(badge(scopeLabel(item), item.visibility.kind === 'public' ? 'public' : item.visibility.kind === 'group' ? 'scope' : undefined))
      top.append(categoryIconTile(doc, item.category, 'resource-icon', 18), topTags)
      const name = doc.createElement('h3'); name.textContent = item.name; name.title = item.name
      const description = resourceDescription(item.description || `${marketLabels[item.category]} · ${item.toolType ?? '通用'}`)
      const meta = resourceMeta(item)
      const footer = doc.createElement('footer')
      const ownerWrap = doc.createElement('span'); ownerWrap.className = 'resource-card-owner'
      ownerWrap.append(ownerElement(item.owner))
      const subBadge = subscriberCountBadge(doc, item.subscriberCount)
      if (subBadge) {
        const sep = doc.createElement('span'); sep.className = 'resource-owner-sep'; sep.setAttribute('aria-hidden', 'true'); sep.textContent = '·'
        ownerWrap.append(sep, subBadge)
      }
      const ops = doc.createElement('span'); ops.className = 'resource-card-ops'
      ops.append(resourceDetails(item), obtain(item))
      footer.append(ownerWrap, ops)
      article.append(top, name, description, meta, footer)
      return article
    }
    const listRow = (item: PublishedResource) => {
      const row = doc.createElement('article'); row.className = 'resource-row'
      const icon = categoryIconTile(doc, item.category, 'resource-icon', 17)
      const body = doc.createElement('div'); body.className = 'resource-row-name'
      const name = doc.createElement('strong'); name.textContent = item.name; name.title = item.name
      const description = resourceDescription(item.description || `${marketLabels[item.category]} · ${item.toolType ?? '通用'}`)
      body.append(name, description)
      const subBadge = subscriberCountBadge(doc, item.subscriberCount)
      row.append(icon, body, badge(marketLabels[item.category]), badge(scopeLabel(item), item.visibility.kind === 'public' ? 'public' : item.visibility.kind === 'group' ? 'scope' : undefined), resourceMeta(item), ownerElement(item.owner), ...(subBadge ? [subBadge] : []), resourceDetails(item), obtain(item))
      return row
    }
    const options = (target: HTMLElement, entries: Array<[string, string]>, current: string, choose: (id: string) => void) => {
      const elements: HTMLElement[] = []
      for (const [id, label] of entries) {
        if (id === 'market') { const divider = doc.createElement('span'); divider.className = 'scope-divider'; divider.setAttribute('aria-hidden', 'true'); elements.push(divider) }
        const value = doc.createElement('button'); value.type = 'button'; value.textContent = label
        value.setAttribute('aria-pressed', String(current === id))
        value.addEventListener('click', () => choose(id), { signal })
        elements.push(value)
      }
      target.replaceChildren(...elements)
    }
    const marketSegment = { kind: 'mcp' as 'mcp' | 'skill', keyword: '', page: 1, pageSize: MARKET_PAGE_BASE, total: 0, items: [] as MarketEntry[], failure: null as { state: string; message: string } | null }
    let marketLoaded = false
    const searchBox = get<HTMLInputElement>('[data-search]')
    searchBox.maxLength = resourceQueryTextLimit
    const setMarketChrome = (on: boolean) => {
      if (on) searchBox.removeAttribute('maxlength')
      else searchBox.maxLength = resourceQueryTextLimit
      for (const control of [tool, group, sort]) control.disabled = on
      for (const element of container.querySelectorAll<HTMLButtonElement>('[data-categories] button, [data-view-toggle] button')) element.disabled = on
    }
    const chooseScope = (id: string) => {
      const market = id === 'market'
      interaction.invalidate('market-list')
      interaction.invalidate('square'); pager.reset(); pager.loading(false)
      get('[data-results]').inert = false; get('[data-results]').removeAttribute('aria-busy')
      if (market !== (state.scope === 'market')) {
        pager.clear(); items = []; acquisitionCards = {}
        get('[data-count]').textContent = ''
        get('[data-pagination]').replaceChildren(); get('[data-pagination]').hidden = true
        get('[data-results]').className = ''
        searchBox.value = market ? marketSegment.keyword : state.search
      }
      state.scope = id
      setMarketChrome(market); drawScopes()
      void run(market ? refreshMarket : refresh)
    }
    const drawScopes = () => options(get('[data-scopes]'), [['', '全部'], ['private', '仅自己'], ['group', '团队共享'], ['public', '公开'], ['market', '企业市场']], state.scope, chooseScope)
    const marketLogin = (): Promise<boolean> => new Promise(resolve => {
      const signal = localDialogSignal()
      const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
      const form = doc.createElement('form'); form.className = ui.dialogCard
      const heading = doc.createElement('h3'); heading.textContent = '使用部门账号登录'
      const hint = doc.createElement('p'); hint.className = ui.note; hint.textContent = '企业市场为公司内网服务，使用部门账号换取访问令牌。认证仅在本机完成，凭据不离开本机。'
      const accountField = doc.createElement('label'); accountField.className = ui.field; accountField.textContent = '账号'
      const account = doc.createElement('input'); account.required = true; account.autocomplete = 'off'; account.setAttribute('aria-label', '账号'); accountField.append(account)
      const passwordField = doc.createElement('label'); passwordField.className = ui.field; passwordField.textContent = '密码'
      const password = doc.createElement('input'); password.type = 'password'; password.required = true; password.setAttribute('aria-label', '密码'); passwordField.append(password)
      const failure = doc.createElement('p'); failure.className = ui.note; failure.setAttribute('role', 'alert')
      const actions = doc.createElement('div'); actions.className = ui.actions
      const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
      const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonPrimary; submit.textContent = '登录'
      let unmountOverlay = () => { overlay.remove() }
      const finish = (value: boolean) => { signal.removeEventListener('abort', abort); unmountOverlay(); resolve(value) }
      const abort = () => finish(false)
      signal.addEventListener('abort', abort, { once: true })
      cancel.addEventListener('click', () => finish(false), { once: true })
      form.addEventListener('submit', event => {
        event.preventDefault()
        submit.disabled = true; failure.textContent = ''
        void (async () => {
          try { await call({ action: 'market.login', kind: marketSegment.kind, account: account.value.trim(), password: password.value }); finish(true) }
          catch (reason) { if (!signal.aborted) { failure.textContent = failureMessage(reason); submit.disabled = false } }
        })()
      })
      actions.append(cancel, submit); form.append(heading, hint, accountField, passwordField, failure, actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, signal); account.focus()
    })
    const marketFailure = (failure: { state: string; message: string }) => {
      const isOffline = failure.state === 'unavailable' && classifyBusinessFailure(failure.message).kind === 'offline'
      const title = failure.state === 'not-configured' ? '管理员尚未配置企业市场认证源' : failure.state === 'unauthenticated' ? '访问企业市场需要部门账号认证' : isOffline ? '云端服务暂不可达' : '企业市场暂不可用'
      const detail = failure.state === 'unauthenticated' ? '企业市场为公司内网服务，使用部门账号换取访问令牌。认证仅在本机完成，凭据不离开本机。' : isOffline ? '暂无法连接企业市场，请恢复网络后重试。' : failure.message
      const actions: HTMLElement[] = []
      if (failure.state === 'unauthenticated') { const login = button('使用部门账号登录', async () => { if (await marketLogin()) await refreshMarket() }); login.className = ui.buttonPrimary; actions.push(login) }
      if (failure.state === 'unavailable') actions.push(button('重试', async () => { await refreshMarket() }))
      return resourceEmpty(title, actions, detail)
    }
    const marketCard = (entry: MarketEntry) => {
      const kind = marketSegment.kind
      const article = doc.createElement('article'); article.className = 'resource-card'
      const top = doc.createElement('div'); top.className = 'resource-card-top'
      top.append(categoryIconTile(doc, kind, 'resource-icon'), badge(kind === 'skill' ? 'Skill' : 'MCP'))
      const name = doc.createElement('h3'); name.textContent = entry.name; name.title = entry.name
      const description = resourceDescription(entry.description || `企业市场 ${kind === 'skill' ? 'Skill' : 'MCP'} 条目`)
      const actionState = entry.acquisition
      const meta = doc.createElement('p'); meta.className = 'resource-meta'
      meta.textContent = actionState.recordedVersion
        ? `已订阅 ${actionState.recordedVersion}`
        : [entry.version, entry.updatedAt ? `更新于 ${entry.updatedAt.slice(0, 10)}` : ''].filter(Boolean).join(' · ')
      const footer = doc.createElement('footer')
      const ownerWrap = doc.createElement('span'); ownerWrap.className = 'resource-card-owner'
      ownerWrap.textContent = entry.publisher || '企业市场'
      const ops = doc.createElement('span'); ops.className = 'resource-card-ops'
      const action = doc.createElement('button'); action.type = 'button'
      const actionKey = remoteKey(actionState.kind === 'check-update' ? 'check-update' : 'subscribe', `${kind}:${entry.id}`)
      interaction.bind(action, actionKey)
      const engage = (work: () => Promise<void>) => { void run(() => interaction.busy(actionKey, work)) }
      if (actionState.kind === 'check-update') {
        action.className = ui.button; action.textContent = '检查更新'
        action.addEventListener('click', () => engage(async () => {
          const result = await checkResourceUpdate(actionState.localId!, entry.name)
          if (result.updated && await completed(interaction.capture(), `「${entry.name}」已获取来源版本`, refreshMarket, result.warnings)) {
            void message('success', '操作成功', result.successDetail, undefined, goToLocalAction(kind, entry.name))
          }
        }), { signal })
      } else {
        action.className = `${ui.button} resource-apply-entry`; action.textContent = '订阅'
        action.addEventListener('click', () => engage(async () => {
          const scope = interaction.account()
          const result = await subscribeMarket(entry.id, kind, { ...(kind === 'skill' ? { skillId: entry.skillId, version: entry.version } : {}), ...(entry.publisherId ? { publisherId: entry.publisherId } : {}) }, scope)
          if (!result.ok || !scope.current()) return
          if (await completed(scope, `「${entry.name}」已订阅到我的资源`, refreshMarket, result.warnings)) void message('success', '操作成功', `「${entry.name}」已订阅到我的资源${credentialNote(result.credentials)}${warningNote(result.warnings)}`, undefined, goToLocalAction(kind, entry.name))
        }), { signal })
      }
      if (!actionState.enabled) { action.disabled = true; action.title = actionState.reason ?? '' }
      const details = detailsButton(entry.name, `${entry.description ?? '未提供用途说明'}\n\n类型：${kind === 'skill' ? 'Skill' : 'MCP'}\n版本：${entry.version}\n${entry.publisher ? `发布者：${entry.publisher}\n` : ''}${entry.publisherId ? `发布者 ID：${entry.publisherId}\n` : ''}资源 ID：${entry.id}${entry.updatedAt ? `\n更新时间：${entry.updatedAt}` : ''}`)
      ops.append(details, action)
      footer.append(ownerWrap, ops)
      article.append(top, name, description, meta, footer)
      return article
    }
    const marketKindToggle = () => {
      const row = doc.createElement('div'); row.className = 'market-kind-toggle'
      for (const [id, label] of [['mcp', 'MCP'], ['skill', 'Skill']] as const) {
        const toggle = doc.createElement('button'); toggle.type = 'button'
        toggle.textContent = label
        toggle.setAttribute('aria-pressed', String(marketSegment.kind === id))
        toggle.addEventListener('click', () => {
          if (marketSegment.kind === id) return
          marketSegment.kind = id; marketSegment.page = 1; marketSegment.failure = null
          void run(loadMarketList)
        }, { signal })
        row.append(toggle)
      }
      return row
    }
    const drawMarket = () => {
      clearHints()
      drawScopes()
      const results = get('[data-results]')
      const pagination = get('[data-pagination]')
      results.className = 'resource-market-results'
      results.dataset.empty = String(!!marketSegment.failure || !marketSegment.items.length)
      pagination.hidden = !!marketSegment.failure || marketSegment.total <= marketSegment.pageSize
      if (marketSegment.failure) {
        get('[data-count]').textContent = `企业市场 · ${marketSegment.kind === 'skill' ? 'Skill' : 'MCP'}`
        results.replaceChildren(marketKindToggle(), marketFailure(marketSegment.failure))
        pagination.replaceChildren()
        return
      }
      get('[data-count]').textContent = `企业市场 · ${marketSegment.kind === 'skill' ? 'Skill' : 'MCP'} · 共 ${marketSegment.total} 条`
      const grid = doc.createElement('div'); grid.className = 'resource-grid'
      grid.replaceChildren(...marketSegment.items.map(marketCard))
      results.replaceChildren(marketKindToggle(), ...(marketSegment.items.length ? [grid] : []))
      const pages = Math.max(1, Math.ceil(marketSegment.total / marketSegment.pageSize))
      marketSegment.page = Math.min(marketSegment.page, pages)
      const from = marketSegment.total ? (marketSegment.page - 1) * marketSegment.pageSize + 1 : 0
      const to = Math.min(marketSegment.page * marketSegment.pageSize, marketSegment.total)
      const pageButton = (label: string, target: number, current = false) => {
        const value = doc.createElement('button'); value.type = 'button'; value.textContent = label
        if (current) value.setAttribute('aria-current', 'true')
        value.disabled = current || target < 1 || target > pages
        value.addEventListener('click', () => { marketSegment.page = target; void run(loadMarketList) }, { signal })
        return value
      }
      const previous = pageButton('‹', marketSegment.page - 1); previous.setAttribute('aria-label', '上一页')
      const next = pageButton('›', marketSegment.page + 1); next.setAttribute('aria-label', '下一页')
      const wanted = pages <= 9
        ? Array.from({ length: pages }, (_, index) => index + 1)
        : [...new Set([1, marketSegment.page - 2, marketSegment.page - 1, marketSegment.page, marketSegment.page + 1, marketSegment.page + 2, pages])].filter(p => p >= 1 && p <= pages).sort((a, b) => a - b)
      const parts: Array<HTMLButtonElement | HTMLSpanElement> = [previous]
      let last = 0
      for (const p of wanted) {
        if (p - last > 1) { const gap = doc.createElement('span'); gap.className = 'resource-pages-gap'; gap.setAttribute('aria-hidden', 'true'); gap.textContent = '…'; parts.push(gap) }
        parts.push(pageButton(String(p), p, p === marketSegment.page))
        last = p
      }
      parts.push(next)
      if (marketSegment.total <= marketSegment.pageSize) {
        pagination.replaceChildren()
      } else {
        const numbers = doc.createElement('span'); numbers.className = 'resource-pages'
        numbers.append(...parts)
        const summary = doc.createElement('span'); summary.textContent = `市场 ${from}–${to}，共 ${marketSegment.total} 条`
        pagination.replaceChildren(summary, numbers)
      }
      measureGridColumns()
    }
    let marketRefreshPending = 0
    const marketQuery = () => ({ scope: state.scope, kind: marketSegment.kind, keyword: marketSegment.keyword, page: marketSegment.page, pageSize: marketSegment.pageSize })
    const loadMarketList = async (ticket = interaction.read('market-list'), query = marketQuery()) => {
      marketRefreshPending++
      try {
        const result = checkedMarketAcquisitionPage(await call({ action: 'market.list', view:'acquisition', kind: query.kind, keyword: query.keyword || undefined, page: query.page, pageSize: query.pageSize }))
        await waitForPressEnd(get('[data-results]'), ticket.current)
        if (!ticket.current() || query.scope !== state.scope) return
        syncBrowseNotice(result.libraryUpgrade)
        marketLoaded = true
        if (result.state === 'ok') { marketSegment.items = result.items; marketSegment.total = result.total; marketSegment.failure = null }
        else marketSegment.failure = result
        drawMarket()
      } catch (error) {
        await waitForPressEnd(get('[data-results]'), ticket.current)
        if (!ticket.current() || query.scope !== state.scope) return
        marketLoaded = true; marketSegment.failure = { state: 'unavailable', message: reasonOf(error) }; drawMarket()
      } finally { marketRefreshPending-- }
    }
    const refreshMarket = async () => {
      const ticket = interaction.read('market-list'), query = marketQuery()
      clearHints()
      const results = get('[data-results]'); results.className = ''; results.dataset.empty = 'true'; results.replaceChildren(resourceEmpty('正在加载企业市场…'))
      get('[data-pagination]').hidden = true
      get('[data-pagination]').replaceChildren()
      try {
        await loadMarketList(ticket, query)
      } catch (error) {
        if (!ticket.current() || query.scope !== state.scope) return
        marketLoaded = true; marketSegment.failure = { state: 'unavailable', message: reasonOf(error) }; drawMarket()
      }
    }
    const draw = () => {
      clearHints()
      options(get('[data-categories]'), [['', '全部'], ...Object.entries(marketLabels)], state.category, id => { state.category = id; queryChanged() })
      drawScopes()
      for (const toggle of container.querySelectorAll<HTMLButtonElement>('[data-view-toggle] button')) toggle.setAttribute('aria-pressed', String(toggle.dataset.view === state.view))
      const total = pager.total
      get('[data-count]').textContent = `可见资源 ${total}`
      const results = get('[data-results]')
      results.dataset.empty = String(!total)
      results.className = total ? state.view === 'grid' ? 'resource-grid' : 'resource-rows' : ''
      results.replaceChildren(...items.map(item => state.view === 'grid' ? gridCard(item) : listRow(item)))
      get('[data-pagination]').replaceChildren(pager.element)
      get('[data-pagination]').hidden = pager.element.hidden
    }
    const submitMarketSearch = () => { marketSegment.keyword = searchBox.value.trim(); marketSegment.page = 1; void run(loadMarketList) }
    resourceSearch(searchBox, signal, () => { state.search = searchBox.value.trim(); queryChanged() }, () => state.scope !== 'market')
    searchBox.addEventListener('keydown', event => { if (state.scope !== 'market' || event.key !== 'Enter') return; submitMarketSearch() }, { signal })
    searchBox.addEventListener('blur', () => { if (state.scope !== 'market' || searchBox.value.trim() === marketSegment.keyword) return; submitMarketSearch() }, { signal })
    for (const element of [tool, group]) element.addEventListener('change', queryChanged, { signal })
    sort.addEventListener('change', () => { state.sort = sort.value; queryChanged() }, { signal })
    for (const toggle of container.querySelectorAll<HTMLButtonElement>('[data-view-toggle] button')) toggle.addEventListener('click', () => { state.view = toggle.dataset.view ?? 'grid'; draw() }, { signal })
    const refresh = async (background = false) => {
      if (state.scope === 'market') { await refreshMarket(); return }
      const ticket = interaction.read('square')
      marketRefreshPending++
      const query = { ...pager.query, ...(state.search ? { keyword: state.search } : {}), ...(state.category ? { category: state.category } : {}),
        ...(tool.value ? { toolType: tool.value } : {}), ...(group.value ? { groupId: group.value } : {}), ...(state.scope ? { scope: state.scope } : {}), sort: state.sort }
      const results = get('[data-results]'); listPending(results, pager.loaded); results.inert = pager.loaded && !background; results.setAttribute('aria-busy', 'true'); pager.loading(true)
      try {
        const reply = await call<SquareAcquisitionPage & { pagination: ResourcePageMeta }>({ action: 'catalog.page', query })
        const page = checkedSquareAcquisitionPage(reply), pagination = checkedResourcePageMeta(reply.pagination, page.items.length)
        if (background) await waitForPressEnd(container, ticket.current)
        ticket.check()
        syncBrowseNotice(page.libraryUpgrade)
        items = page.items; acquisitionCards = page.cards; pager.commit(pagination)
        draw()
        void run(async () => {
          await refreshOwnerLabels(page.items, ticket.scope)
          if (!ticket.current()) return
          if (identity) {
            const selectedGroup = group.value
            group.replaceChildren(...[['', '全部群组'] as [string, string], ...identity.roster.groups.map(item => [item.id, item.name] as [string, string])].map(([id, name]) => { const option = doc.createElement('option'); option.value = id; option.textContent = name; return option }))
            group.value = selectedGroup
          }
          refreshRenderedOwners()
        }, ticket.scope)
      } catch (error) { if (ticket.current()) { listFailed(results, pager.loaded, error, refresh, '资源广场'); throw error } }
      finally { marketRefreshPending--; if (ticket.current()) { results.inert = false; results.removeAttribute('aria-busy'); pager.loading(false) } }
    }
    const refreshCurrentView = (background = false) => state.scope === 'market' ? loadMarketList() : refresh(background)
    const refreshBtn = button('刷新', () => refreshCurrentView(), 'market.refresh')
    get('.page-toolbar').append(refreshBtn)
    const measureGridColumns = () => {
      const results = get('[data-results]')
      const grid = results.classList.contains('resource-grid') ? results : results.querySelector<HTMLElement>('.resource-grid')
      if (!grid || !grid.clientWidth) return
      const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(track => Number.parseFloat(track) > 0).length
      if (columns >= 1) applyGridColumns(columns)
    }
    const applyGridColumns = (columns: number) => {
      if (columns < 1 || columns === gridColumns) return
      gridColumns = columns
      const marketChanged = marketSegment.pageSize !== pageCapacity(MARKET_PAGE_BASE)
      marketSegment.pageSize = pageCapacity(MARKET_PAGE_BASE)
      if (state.scope === 'market') {
        if (marketChanged && marketLoaded && !marketSegment.failure) void run(loadMarketList)
      }
    }
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let disconnectObserver: (() => void) | undefined
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => { if (!signal.aborted) measureGridColumns() }, 200)
      })
      observer.observe(get('[data-results]'))
      disconnectObserver = () => observer.disconnect()
    }
    redrawIdentity = () => {
      interaction.invalidate('square'); interaction.invalidate('market-list'); pager.clear()
      get('[data-results]').inert = false; get('[data-results]').removeAttribute('aria-busy')
      clearHints()
      items = []; acquisitionCards = {}; marketSegment.items = []; marketSegment.total = 0; marketSegment.failure = null; marketLoaded = false
      group.replaceChildren(); get('[data-count]').textContent = ''; get('[data-pagination]').replaceChildren()
      const snapshot = interaction.snapshot()
      const results = get('[data-results]'); results.className = ''; results.dataset.empty = 'true'
      results.replaceChildren(resourceEmpty(snapshot.status === 'ready' ? snapshot.value.identity ? '正在读取资源…' : '请先登录 Teams 账号' : snapshot.error ?? '正在读取账号身份…'))
      get('[data-pagination]').hidden = true
      if (snapshot.status === 'ready' && snapshot.value.identity) void run(state.scope === 'market' ? refreshMarket : refresh)
    }
    const disposeAutoRefresh = bindAutoRefresh('resources', () => {
      if (signal.aborted || marketRefreshPending > 0 || doc.visibilityState === 'hidden' || hasOpenModal()) return
      const snapshot = interaction.snapshot()
      if (snapshot.status !== 'ready' || !snapshot.value.identity) return
      void run(() => refreshCurrentView(true))
    })
    redrawIdentity()
    return () => { clearTimeout(resizeTimer); disconnectObserver?.(); disposeAutoRefresh() }
  }
  const filterBar = doc.createElement('div'); filterBar.className = 'resource-filters'
  const filterBarStyle = doc.createElement('style')
  filterBarStyle.textContent = `.resource-filters{display:flex;flex-direction:column;gap:var(--ui-space-2);margin-bottom:var(--ui-space-1)}.resource-filters .resource-filter-row{display:flex;align-items:center;gap:var(--ui-space-2);flex-wrap:wrap}.resource-filters input{flex:1 1 280px;max-width:440px;height:34px;box-sizing:border-box;font:inherit;padding:0 12px 0 34px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background-color:var(--ui-color-surface);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%237a8699' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='m21 21-4.3-4.3'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:10px center;background-size:15px 15px;color:var(--ui-color-text)}.resource-filters .resource-filter-trailing{display:flex;align-items:center;gap:var(--ui-space-2);margin-left:auto}.resource-filters .catalog-categories{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--ui-color-divider);padding-bottom:0;margin-bottom:0}.resource-filters .catalog-categories button{border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:transparent;color:var(--ui-color-muted);border-radius:0;padding:7px 12px;font-size:var(--ui-font-size-note);font-weight:500;min-height:0;width:auto;cursor:pointer;transition:color .14s ease,border-color .14s ease}.resource-filters .catalog-categories button:hover{color:var(--ui-color-text)}.resource-filters .catalog-categories button[aria-pressed=true]{background:transparent;color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary);font-weight:600}`
  const filterRow = doc.createElement('div'); filterRow.className = 'resource-filter-row'
  const filterSearch = doc.createElement('input'); filterSearch.type = 'search'; filterSearch.placeholder = '搜索名称或描述…'; filterSearch.setAttribute('aria-label', '搜索资源')
  filterSearch.maxLength = resourceQueryTextLimit
  const filterTrailing = doc.createElement('span'); filterTrailing.className = 'resource-filter-trailing'
  const filterCategories = doc.createElement('div'); filterCategories.className = 'catalog-categories'; filterCategories.setAttribute('role', 'group'); filterCategories.setAttribute('aria-label', '资源分类')
  filterRow.append(filterSearch, filterTrailing)
  filterBar.append(filterBarStyle, filterCategories, filterRow)
  const filterState = { category: '', search: '' }
  if (mode === 'local' && doc.defaultView) {
    const { location, history } = doc.defaultView
    const [route, params] = location.hash.split('?')
    const query = new URLSearchParams(params)
    if (route === '#subscriptions' && query.has('category') && query.has('keyword')) {
      const category = query.get('category')!
      if (Object.hasOwn(marketLabels, category)) filterState.category = category
      filterSearch.value = filterState.search = query.get('keyword')!.trim().slice(0, resourceQueryTextLimit)
      query.delete('category')
      query.delete('keyword')
      history.replaceState(history.state, '', route + (query.size ? '?' + query : ''))
    }
  }
  const navigate = async (hash: string) => {
    if (!context.navigation) throw new Error('客户端未提供页面跳转能力，请升级客户端')
    await context.navigation.go(hash)
  }
  const addFromAgent = () => navigate(agentConfigurationLink(filterState.category))
  const browseSquare = () => navigate('#resources')
  const pager = resourcePagination(doc, signal, () => void run(mode === 'published' ? drawPublished : drawLocal))
  const listQuery = () => ({ ...pager.query, ...(filterState.search ? { keyword: filterState.search } : {}), ...(filterState.category ? { category: filterState.category } : {}) })
  const drawFilters = () => filterCategories.replaceChildren(...[['', '全部'] as [string, string], ...Object.entries(marketLabels)].map(([id, label]) => {
    const value = doc.createElement('button'); value.type = 'button'; value.textContent = label
    value.setAttribute('aria-pressed', String(filterState.category === id))
    value.addEventListener('click', () => { filterState.category = id; drawFilters(); applyFilter() }, { signal })
    return value
  }))
  resourceSearch(filterSearch, signal, () => { filterState.search = filterSearch.value.trim(); applyFilter() })
  const applyFilter = () => { restoreFilter.replaceChildren(); pager.reset(); void run(mode === 'published' ? drawPublished : drawLocal) }
  type PublishContentView = Extract<PublishPreparation, { state: 'content' }>
  const preparePublication = async (command: Record<string, unknown>, identity?: PublishPreparation['identity']) => checkedPublishPreparation(await call<unknown>({ action: 'publish.prepare', ...command, ...(identity ? { identity } : {}) }, { timeoutMs: longCallTimeoutMs, ...(identity ? { identity } : {}) }))
  const publicationContent = async (localId: string, target: PublishTarget, identity: PublishPreparation['identity'], selection?: SkillFileSelection): Promise<PublishContentView> => {
    const content = await preparePublication({ stage: 'content', localId, target, ...(selection ? { selection } : {}) }, identity)
    if (content.state !== 'content' || content.source.id !== localId) throw new Error('发布内容与当前来源不符')
    return content
  }
  const commitPublication = async (content: PublishContentView, target: PublishTarget, version: string, note?: string) => {
    const scope = interaction.account()
    if (scope.identity.subject !== content.identity.subject || scope.identity.serviceBindingId !== content.identity.serviceBindingId) throw new StaleResourceInteraction()
    const raw = await call<unknown>({ action: 'version.publish', ...(content.selection ? { selection: content.selection } : {}), localId: content.source.id, target, version, reviewedPackageSha256: content.packageSha256, sourceFingerprint: content.sourceFingerprint, createCopy: content.needsCopy, identity: content.identity, ...(note ? { note } : {}) }, { timeoutMs: longCallTimeoutMs, identity: content.identity })
    let receipt: PublishReceipt
    try { receipt = checkedPublishReceipt(raw) } catch (error) { throw new ResourceResultUnconfirmed(reasonOf(error)) }
    if (receipt.localId !== content.source.id || receipt.version !== version || target.kind === 'existing' && (receipt.state === 'published' ? receipt.publication.id : receipt.publicationId) !== target.id) throw new ResourceResultUnconfirmed('发布回执与请求不符，请到我的发布核实')
    if (receipt.state === 'published' && receipt.localLink === 'recorded' && (content.needsCopy ? !receipt.createdCopy || receipt.publishedLocalId !== receipt.createdCopy.id : receipt.publishedLocalId !== undefined && receipt.publishedLocalId !== content.source.id)) throw new ResourceResultUnconfirmed('发布维护卡回执与核对来源不符，请到我的发布核实')
    return receipt
  }
  const runPublication = async (trigger: HTMLButtonElement, initial: PublishPreparation, fixedPublicationId?: string) => {
    const scope = interaction.account()
    if (scope.identity.subject !== initial.identity.subject || scope.identity.serviceBindingId !== initial.identity.serviceBindingId) throw new StaleResourceInteraction()
    let prepared = initial
    if (prepared.state === 'choose-source') {
      const localId = await pick('选择本机发布来源', '本机资源', prepared.sources.map(item => [item.id, `${item.name} · ${item.sourceDirectory ?? item.toolType ?? '通用'} · ${shortId(item.id)}`]))
      if (!localId) return
      prepared = await preparePublication({ stage: 'options', localId, publicationId: prepared.publicationId }, prepared.identity)
    }
    if (prepared.state !== 'options') throw new Error('发布选项回复无效')
    scope.check()
    if (prepared.source.sourceDirectory) {
      const result = await reviewSource(prepared.source, false)
      if (!result) return
      scope.check()
      if (result === 'updated') {
        prepared = await preparePublication({ stage: 'options', localId: prepared.source.id, ...(fixedPublicationId ? { publicationId: fixedPublicationId } : {}) }, prepared.identity)
        if (prepared.state !== 'options') throw new Error('发布来源已变化，请重新选择')
      }
    }
    const plan = prepared
    const filesCall = <T>(command: SkillFileCommand) => call<T>(command, { timeoutMs: longCallTimeoutMs, identity: plan.identity })
    const publishSignal = AbortSignal.any([scope.signal, libraryDialogs.signal])
    const receipt = await showPublishWizard({ trigger, plan, fixedPublicationId, signal: publishSignal,
      canViewPublications: mode === 'published' || !!context.navigation,
      files: plan.source.category === 'skill' ? {
        open: async target => {
          const response = await preparePublication({ stage: 'selection', localId: plan.source.id, target }, plan.identity)
          if (response.state !== 'selection') throw new Error('发布文件选择回复无效')
          return response.view
        },
        call: filesCall,
        release: operationId => {
          if (!scope.signal.aborted) void filesCall({ action: 'local.skill-files.cancel', operationId }).catch(error => message('error', '关闭文件选择失败', failureMessage(error)))
        },
      } : undefined,
      prepare: (target, selection) => publicationContent(plan.source.id, target, plan.identity, selection),
      readFile: async (content, side, file, offset) => {
        scope.check()
        const value = await preparePublication({ stage: 'file', ...(content.selection ? { selection: content.selection } : {}), localId: content.source.id, target: content.target, reviewedPackageSha256: content.packageSha256, filePath: file.path, fileSha256: file.sha256, fileSide: side, offset, ...(side === 'previous' ? { previousVersion: content.comparison.version, previousSha256: content.comparison.sha256 } : {}) }, content.identity)
        if (value.state !== 'file') throw new Error('发布文件预览回复无效')
        scope.check()
        return value
      },
      submit: commitPublication,
      failure: error => ({ message: reasonOf(error), unconfirmed: error instanceof ResourceResultUnconfirmed }),
    })
    if (receipt === 'view-publications') {
      scope.check()
      if (mode === 'published') await drawPublished()
      else await navigate('#publications')
    } else if (receipt) {
      const action = mode === 'local' ? goToPublishedAction() : undefined
      await showPublished(receipt, {
        trigger, signal: publishSignal,
        refresh: mode === 'published' ? drawPublished : drawLocal,
        viewPublications: action?.onClick,
        notify: (kind, title, detail) => { void message(kind, title, detail, undefined, kind === 'success' ? action : undefined) },
      })
    }
  }
  const showCreatedResource = async () => {
    if (activeTab === 'discovery') changeResourceTab('added')
    await drawLocal()
  }
  const createModelFlow = async () => {
    let createdName = ''
    const saved = await modelForm('创建模型', async model => {
      createdName = checkedModelWrite(await call({ action: 'local.create-model', model }), model.name).name
    }, {}, '确定')
    if (saved && await completed(interaction.capture(), `已创建模型「${createdName}」`, showCreatedResource)) void message('success', '操作成功', `已创建模型「${createdName}」`)
  }
  const createMcpFlow = async (resource?: CatalogResource) => {
    const scope = interaction.account(), host = doc.createElement('div')
    container.append(host)
    const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    let closed = false
    const close = () => { if (closed) return; closed = true; scope.signal.removeEventListener('abort', close); root.unmount(); host.remove() }
    scope.signal.addEventListener('abort', close, { once: true })
    const upload = async (file: File): Promise<McpUploadResult> => {
      if (!file.size || file.size > 96 * 1024 * 1024) throw new Error('请选择不超过 96 MiB 的文件')
      const key = newMcpOperationId().replaceAll('-', '')
      const command = { action: 'local.mcp.upload', fileName: file.name }
      const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(command)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      const headers = { 'x-icode-upload-command': encoded, 'x-icode-upload-key': key, 'x-icode-expected-identity': JSON.stringify(scope.identity), 'x-icode-business-call-timeout-ms': String(longCallTimeoutMs) }
      for (let offset = 0; offset < file.size; offset += 4 * 1024 * 1024) {
        scope.check()
        const part = file.slice(offset, Math.min(offset + 4 * 1024 * 1024, file.size))
        const { response, value } = await context.observation.tracedJson<{ received?: number; error?: string }>('agent.resources.mcp.upload', '/api/bundles/agent-resources/upload-chunk', { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream', 'x-icode-upload-offset': String(offset) }, body: part, signal: scope.signal })
        if (!response.ok || value.received !== offset + part.size) throw withDiagnosticId(new Error(value.error ?? '文件分片上传未确认，请重新上传'), response)
      }
      scope.check()
      const { response, value } = await context.observation.tracedJson<{ result?: McpUploadResult; error?: string }>('agent.resources.mcp.adopt', '/api/bundles/agent-resources/upload', { method: 'POST', headers, body: new Blob([]), signal: scope.signal })
      if (!response.ok || !value.result) throw withDiagnosticId(new Error(value.error ?? '文件上传结果未确认，请重新上传'), response)
      return value.result
    }
    root.render(createElement(ResourceUiProvider, { container, appearance: context.appearance }, createElement(McpCreate, { ...(resource ? { initial: { localId: resource.id, expectedResourceRevision: resource.revision, form: mcpEditingForm(resource) } } : {}), call: <T,>(command: Record<string, unknown>) => call<T>(command, { identity: scope.identity, timeoutMs: longCallTimeoutMs }), upload, check: () => scope.check(), saved: resource ? drawLocal : showCreatedResource, close })))
  }
  const results = doc.createElement('section'); results.className = ui.list; results.dataset.resourceResults = ''
  const warmupNote = doc.createElement('span'); warmupNote.className = 'arc-warmup-note'; warmupNote.setAttribute('role', 'status'); warmupNote.hidden = true
  const warmupSpin = doc.createElement('span'); warmupSpin.className = 'arc-spin'; warmupSpin.setAttribute('aria-hidden', 'true')
  const warmupText = doc.createElement('span'); warmupText.textContent = '正在刷新目标实例…'
  warmupNote.append(warmupSpin, warmupText)
  const managePrograms = button('管理 MCP 程序', () => openProgramManager(), 'local.mcp.manage')
  managePrograms.hidden = true
  const discoveryHost = doc.createElement('div'), tabHost = doc.createElement('span'), addedHost = doc.createElement('div')
  const addedActions = doc.createElement('span')
  addedActions.className = 'arc-page-head-actions'
  const localCount = doc.createElement('span'); localCount.className = 'arc-head-count'; localCount.dataset.localCount = ''
  const restoreFilter = doc.createElement('div')
  restoreFilter.className = 'resource-restore-filter'
  filterBarStyle.textContent += '.resource-added:not([hidden]){display:flex}.resource-restore-filter:empty{display:none}.resource-added .resource-filters,.resource-added .catalog-categories{margin-bottom:0}'
  let discoveryRoot: Root | undefined, tabsRoot: Root | undefined, discoveryApi: DiscoveryPageApi | undefined
  let activeTab: 'added' | 'discovery' | undefined, discoveryEpoch = 0
  const scrollPositions = { added: 0, discovery: 0 }
  const findLocalCard = (id: string) => [...results.querySelectorAll<HTMLElement>('[data-local-id]')].find(element => element.dataset.localId === id)
  const focusCard = (card: HTMLElement, remaining: number) => {
    card.tabIndex = -1
    card.focus({ preventScroll: true })
    if (remaining > 0) card.animate([{ backgroundColor: 'var(--ui-color-primary-soft)' }, { backgroundColor: 'var(--ui-color-surface)' }], remaining)
  }
  let highlightUntil = 0
  const showAdded = async (cardId: string) => {
    const before = listQuery(), scope = interaction.capture()
    const query = checkedResourcePageQuery(await discoveryApi!.locate(cardId, before))
    scope.check()
    const apply = (next: typeof query) => {
      filterState.category = next.category ?? ''
      filterSearch.value = filterState.search = next.keyword ?? ''
      pager.request(next); drawFilters()
    }
    apply(query)
    try {
      await drawLocal()
      scope.check()
      if (!findLocalCard(cardId)) throw new Error('卡片位置已变化，请重新查看')
      if (before.category !== query.category || before.keyword !== query.keyword) {
        restoreFilter.replaceChildren('正在查看刚添加的资源', button('恢复原筛选', async () => { apply(before); await drawLocal(); restoreFilter.replaceChildren() }))
      }
      changeResourceTab('added')
      requestAnimationFrame(() => {
        if (!scope.current() || activeTab !== 'added') return
        const target = findLocalCard(cardId)
        if (!target) return
        highlightUntil = performance.now() + 1800
        focusCard(target, 1800)
        target.scrollIntoView({ block: 'center' })
      })
    } catch (error) { if (scope.current()) apply(before); throw error }
  }
  const reviewSource = async (resource: Pick<CatalogResource, 'id' | 'revision'>, relocate: boolean) => {
    const api = discoveryApi ?? createDiscoveryApi()
    if (!api) throw new Error('资源页面已变化，请重新打开')
    const scope = interaction.capture()
    const review = await api.reviewSource(resource.id, resource.revision, relocate)
    scope.check()
    if (review.state === 'unchanged') return 'unchanged'
    if (review.state === 'existing') {
      if (await confirmAction({ title: '已添加到我的资源', message: '这个目录已关联另一张卡片，原卡片保持不变。', confirmText: '查看已有卡片', signal: scope.signal })) {
        scope.check()
        await showAdded(review.cardId)
      }
      return false
    }
    if (review.state === 'unavailable') {
      if (mode === 'local') await drawLocal()
      throw new Error('来源目录已丢失或改指，请在卡片上重新指定目录。' + review.entry)
    }
    if (review.state !== 'review') return false
    const labels = { added: '新增', removed: '删除', modified: '修改', redirected: '改指' }
    const notices = { 'broken-link': '附件链接已失效', 'missing-reference': '引用文件不存在', 'outside-reference': '引用了目录外的文件', 'invalid-reference': '文件引用无效' }
    const paths = [relocate && '原目录 ' + review.previous, (relocate ? '新目录 ' : '') + review.entryRoot, review.entryRoot !== review.realRoot && '实际目录 ' + review.realRoot]
    const changes = [...review.changes.map(change => labels[change.kind] + '  ' + change.path), ...review.notices.map(item => notices[item.code] + '  ' + item.path)]
    const warning = review.risks.length ? '检测到疑似凭据，请核对后再继续。' + review.risks.map(risk => risk.path + ' · ' + risk.label).join('，') : undefined
    const accepted = await confirmAction({
      signal: scope.signal, title: relocate ? '重新指定目录' : '来源文件已变化',
      message: '更新「' + review.name + '」的来源记录？原文件和已发布版本将保留。',
      detail: paths.filter(Boolean).join('　'), expandableDetail: changes.length ? changes.join('\n') : undefined,
      confirmText: relocate ? '确认新目录' : '更新卡片并继续', warning, focusCancel: !!warning,
    })
    scope.check()
    if (!accepted) { await api.cancelSource(review.operationId); return false }
    const result = await api.confirmSource(review.operationId)
    if (result.localId !== resource.id) throw new Error('来源更新结果与所选卡片不符，请重新核对')
    if (mode === 'local' && !await completed(scope, '来源卡已更新', drawLocal, result.warning ? [result.warning] : [])) return false
    if (result.warning) await message('info', '来源卡已更新', result.warning)
    return 'updated'
  }
  const changeResourceTab = (tab: 'added' | 'discovery') => {
    if (!discoveryApi || !tabsRoot || !discoveryRoot) return
    let parent: HTMLElement | null = container
    while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement
    const viewport = parent ?? doc.scrollingElement
    if (activeTab && viewport) scrollPositions[activeTab] = viewport.scrollTop
    activeTab = tab
    addedHost.hidden = addedActions.hidden = localCount.hidden = tab !== 'added'
    discoveryHost.hidden = tab !== 'discovery'
    tabsRoot.render(createElement(ResourceUiProvider, { container, appearance: context.appearance }, createElement(Tabs, {
      activeKey: tab, items: [{ key: 'added', label: '已添加' }, { key: 'discovery', label: '本地发现' }],
      onChange: key => changeResourceTab(key === 'added' ? 'added' : 'discovery'),
    })))
    discoveryRoot.render(createElement(ResourceUiProvider, { container, appearance: context.appearance }, createElement(SkillDiscovery, {
      key: discoveryEpoch, active: tab === 'discovery', api: discoveryApi,
      added: async cardId => { await reconcileLocal({ hintResourceIds: [cardId], minEpoch: ++localWriteEpoch }) },
      showAdded,
    })))
    requestAnimationFrame(() => { if (viewport && activeTab === tab) viewport.scrollTop = scrollPositions[tab] })
  }
  const createDiscoveryApi = () => {
    if (!discovery) return
    const scope = interaction.capture()
    const discoveryPage = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const client = discovery(async <T>(command: DiscoveryCommand) => {
      if (command.action !== 'local.discovery.cancel') scope.check()
      const result = await call<T>({ ...command, discoveryIdentity: scope.identity, discoveryPage }, scope.identity ? { identity: scope.identity } : undefined)
      if (command.action !== 'local.discovery.cancel') scope.check()
      return result
    })
    const picker = context.pathPicker
    if (!picker) return client
    return {
      ...client,
      choose: async (initial?: string) => {
        scope.check()
        const result = await picker.pick({
          mode: 'directory',
          title: '选择 Skill 目录',
          initialPath: initial || undefined,
          showHidden: true,
        })
        scope.check()
        return result.cancelled ? undefined : result.path
      },
    }
  }
  const enableDiscovery = (count: number) => {
    if (!discovery || activeTab || interaction.snapshot().status !== 'ready') return
    discoveryApi = createDiscoveryApi()
    changeResourceTab(filterState.search || filterState.category ? 'added' : firstResourceTab(count))
  }
  const setWarmupNote = (active: boolean) => { warmupNote.hidden = !active }
  if (mode === 'local') {
    container.id = 'agent-resource-local'
    const pageHead = doc.createElement('header'); pageHead.className = 'arc-page-head'
    const pageLeft = doc.createElement('span'); pageLeft.className = 'arc-page-head-left'
    const pageTitle = doc.createElement('h2'); pageTitle.textContent = '我的资源'
    pageLeft.append(pageTitle, localCount)
    const headActions = doc.createElement('span'); headActions.className = 'arc-page-head-actions'
    const addMenu = resourceAddMenu(doc, signal, {
      fromAgent: () => void run(() => interaction.busy('resource.add', addFromAgent)),
      fromSquare: () => void run(() => interaction.busy('resource.add', browseSquare)),
      createMcp: () => void run(() => interaction.busy('resource.add', () => createMcpFlow())),
      createModel: () => void run(() => interaction.busy('resource.add', createModelFlow)),
    })
    const localRefreshBtn = button('', () => drawLocal(), 'local.refresh')
    localRefreshBtn.className = ui.overflowBtn
    localRefreshBtn.dataset.bordered = 'true'
    localRefreshBtn.setAttribute('aria-label', '刷新')
    localRefreshBtn.title = '刷新'
    localRefreshBtn.innerHTML = uiIconSvg('refresh-cw', 14)
    addedActions.append(warmupNote, managePrograms, localRefreshBtn)
    headActions.append(addedActions, addMenu)
    pageHead.append(pageLeft, headActions)
    const localStyle = doc.createElement('style')
    localStyle.textContent = '#agent-resource-local .resource-badge{display:inline-flex;align-items:center;font-size:11.5px;font-weight:550;line-height:1.5;padding:2px 8px;border-radius:999px;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);white-space:nowrap;width:fit-content}#agent-resource-local .resource-badge-ok{background:var(--ui-color-success-soft);color:var(--ui-color-success)}#agent-resource-local .resource-badge-mute{background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}#agent-resource-local .arc-apps{width:100%;border-collapse:collapse;font-size:12px;margin:0}#agent-resource-local .arc-apps th{text-align:left;font-weight:600;color:var(--ui-color-muted);padding:5px 10px;border-bottom:1px solid var(--ui-color-divider);white-space:nowrap;font-size:11.5px}#agent-resource-local .arc-apps td{padding:5px 10px;border-bottom:1px solid var(--ui-color-divider);vertical-align:middle;color:var(--ui-color-text)}#agent-resource-local .arc-apps tbody tr:last-child td{border-bottom:0}#agent-resource-local .arc-apps code{font-family:var(--ui-font-family-mono);font-size:11.5px;font-weight:600}#agent-resource-local .arc-status{display:inline-block;font-size:11.5px;line-height:1.5;padding:1px 8px;border-radius:999px;background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap}#agent-resource-local .arc-status.ok{background:var(--ui-color-success-soft);color:var(--ui-color-success)}#agent-resource-local .arc-status.warn{background:var(--ui-color-warning-soft);color:var(--ui-color-warning)}'
    localStyle.textContent += '#agent-resource-local .resource-badge-error,#agent-resource-local .arc-status.error{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}#agent-resource-local .arc-status.loading{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}'
    localStyle.textContent += '#agent-resource-local .arc-apps{table-layout:fixed}#agent-resource-local .arc-apps th,#agent-resource-local .arc-apps td{overflow-wrap:anywhere;white-space:normal}#agent-resource-local .arc-apps .arc-status{box-sizing:border-box;max-width:100%;white-space:normal;overflow-wrap:anywhere}#agent-resource-local .arc-apps button{max-width:100%;height:24px;min-height:24px;padding:0 8px;font-size:11.5px;white-space:normal;overflow-wrap:anywhere}'
    if (discovery) {
      pageLeft.append(tabHost)
      addedHost.className = 'resource-added'
      addedHost.style.cssText = 'flex:1;flex-direction:column;min-width:0;gap:var(--ui-space-inner)'
      addedHost.append(filterBar, restoreFilter, results, pager.element)
      discoveryHost.hidden = true
      container.replaceChildren(pageHead, addedHost, discoveryHost, dialogStyle, localStyle)
      tabsRoot = createRoot(tabHost, { identifierPrefix: reactRootIdentifierPrefix() })
      discoveryRoot = createRoot(discoveryHost, { identifierPrefix: reactRootIdentifierPrefix() })
      signal.addEventListener('abort', () => { tabsRoot?.unmount(); discoveryRoot?.unmount() }, { once: true })
    } else container.replaceChildren(pageHead, filterBar, results, pager.element, dialogStyle, localStyle)
  } else {
    container.id = 'agent-resource-published'
    const pageHead = doc.createElement('header'); pageHead.className = 'arc-page-head'
    const pageLeft = doc.createElement('span'); pageLeft.className = 'arc-page-head-left'
    const pageTitle = doc.createElement('h2'); pageTitle.textContent = '我的发布'
    const pubCount = doc.createElement('span'); pubCount.className = 'arc-head-count'; pubCount.dataset.pubCount = ''
    pageLeft.append(pageTitle, pubCount)
    const headActions = doc.createElement('span'); headActions.className = 'arc-page-head-actions'
    publishActionHost = headActions
    if (context.navigation) {
      const publishBtn = button('发布资源', async () => navigate('#subscriptions'))
      publishBtn.className = ui.buttonPrimary
      headActions.append(publishBtn)
    }
    pageHead.append(pageLeft, headActions)
    container.replaceChildren(pageHead, filterBar, results, pager.element, dialogStyle)
  }
  function renderSkillFiles(host: HTMLElement, open: () => Promise<SkillFileView>, changed: (selection?: SkillFileSelection) => void) {
    const filesRoot = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    let retained: string | undefined
    const send = <T>(command: SkillFileCommand) => call<T>(command, { timeoutMs: 180_000 })
    const release = (operationId: string) => {
      if (operationId === retained || signal.aborted) return
      void send({ action: 'local.skill-files.cancel', operationId }).catch(error => message('error', '关闭文件选择失败', failureMessage(error)))
    }
    filesRoot.render(createElement(ResourceUiProvider, { container, appearance: context.appearance },
      createElement(SkillFiles, { open, call: send, release, changed })))
    return (keep?: string) => { retained = keep; filesRoot.unmount() }
  }
  function copyNameDialog(initial: string, taken: readonly string[], hint: string, skill?: CatalogResource): Promise<{ name: string; selection?: SkillFileSelection } | null> { return new Promise(resolve => {
    const signal = localDialogSignal()
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard
    const heading = doc.createElement('h3'); heading.textContent = '另存本地副本'
    const note = doc.createElement('p'); note.className = ui.note; note.style.whiteSpace = 'pre-line'; note.textContent = hint; form.append(note)
    const field = doc.createElement('label'); field.className = ui.field; field.textContent = '副本名称'
    const input = doc.createElement('input'); input.value = initial; input.setAttribute('aria-label', '副本名称'); field.append(input)
    const warning = inlineWarning(doc)
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonPrimary; submit.textContent = '确定'
    let selection: SkillFileSelection | undefined
    const refresh = () => { const invalid = copyNameError(input.value.trim(), !!skill); const duplicated = taken.includes(input.value.trim()); warning.textContent = invalid ?? (duplicated ? '本地已有同名资源，副本将与它并存' : ''); warning.style.display = warning.textContent ? '' : 'none'; submit.disabled = invalid !== undefined || !!skill && !selection }
    const fileHost = doc.createElement('section')
    const closeFiles = skill && renderSkillFiles(fileHost, () => call<SkillFileView>({
      action: 'local.skill-files.open', localId: skill.id, revision: skill.revision,
    }, { timeoutMs: 180_000 }), choice => { selection = choice; refresh() })
    let unmountOverlay = () => { overlay.remove() }
    const finish = (name: string | null) => {
      signal.removeEventListener('abort', abort)
      closeFiles?.(name ? selection?.operationId : undefined)
      unmountOverlay()
      resolve(name ? { name, selection } : null)
    }
    const abort = () => finish(null)
    signal.addEventListener('abort', abort, { once: true })
    input.addEventListener('input', refresh, { signal })
    cancel.addEventListener('click', () => finish(null), { once: true })
    form.addEventListener('submit', event => { event.preventDefault(); refresh(); if (!submit.disabled) finish(input.value.trim()) }, { signal })
    refresh(); actions.append(cancel, submit); form.append(heading, note, field, warning)
    if (skill) {
      form.style.width = 'min(680px, 94vw)'
      form.style.maxHeight = '88vh'
      form.style.overflowY = 'auto'
      form.append(fileHost)
    }
    form.append(actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, signal); input.focus(); input.select()
  }) }
  type McpRemovalForm = { choice: McpRemovalChoice; account: boolean; retainsConnections: boolean }
  function checkbox(label: string, checked: boolean, changed: (checked: boolean) => void) {
    const row = doc.createElement('label'); row.className = ui.note; row.style.display = 'block'; row.style.overflowWrap = 'anywhere'
    const input = doc.createElement('input'); input.type = 'checkbox'; input.checked = checked
    input.addEventListener('change', () => changed(input.checked))
    row.append(input, ' ' + label)
    return row
  }
  function removalDialog(name: string, targets: readonly string[], consequences: readonly { text: string; warning: boolean }[], localOnly: boolean, dialogSignal: AbortSignal, contentModified = false, mcp?: McpRemovalForm): Promise<boolean> { return new Promise(resolve => {
    if (dialogSignal.aborted) { resolve(false); return }
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard
    const heading = doc.createElement('h3'); heading.textContent = '移除本机资源'
    const message = doc.createElement('p'); message.style.whiteSpace = 'pre-line'
    message.textContent = localOnly ? `移除 ${name}？该资源内容仅存本机（无订阅来源），移除后 Teams 侧内容无法恢复。` : `移除 ${name}？移除后仅当来源仍可用时才能重新获取。`
    form.append(heading, message)
    if (contentModified) form.append(actionWarning(doc, 'Teams 中的文件已被修改，继续移除将一并删除这些改动。'))
    if (targets.length) {
      const head = doc.createElement('p'); head.className = `${ui.note} arc-dialog-section`; head.textContent = `已应用于 ${targets.length} 个目标`
      const list = doc.createElement('div'); list.style.border = '1px solid var(--ui-color-border)'; list.style.borderRadius = 'var(--ui-radius)'
      targets.forEach((target, index) => {
        const item = doc.createElement('p'); item.style.fontWeight = '600'; item.style.margin = '0'; item.style.padding = '8px 12px'; if (index) item.style.borderTop = '1px solid var(--ui-color-divider)'; item.textContent = target
        list.append(item)
        const detail = consequences[index]
        if (detail?.warning) list.append(actionWarning(doc, detail.text))
        else if (detail) {
          const hint = doc.createElement('p'); hint.className = ui.note; hint.style.margin = '0'; hint.style.padding = '0 12px 8px 12px'; hint.style.fontSize = 'var(--ui-font-size-caption)'; if (index) hint.style.borderTop = '0'
          hint.textContent = detail.text
          list.append(hint)
        }
      })
      const note = doc.createElement('p'); note.className = ui.note; note.textContent = mcp ? '移除将先逐个取消这些应用，再移除本机资源。' : '移除将先逐个取消这些应用，再移除本机资源。目标不可达时仅移除应用记录，原生配置与已安装文件将保留。'
      form.append(head, list, note)
    }
    if (mcp) {
      form.style.maxHeight = '85vh'; form.style.overflowY = 'auto'
      const { plan } = mcp.choice
      if (plan.hasOriginal) message.textContent += '\n保留的运行目录仍可打开或清理。本机不再保有重新安装所需的原件，重新安装需从可用来源获取或重新上传。'
      if (plan.installations.length) {
        const files = doc.createElement('h4'); files.textContent = '同时删除程序文件'; form.append(files)
        const warning = actionWarning(doc, mcpDeletionNotice + (mcp.retainsConnections ? '\n保留在 Agent 中的连接如果使用这些目录，删除后将无法启动程序。' : ''))
        warning.hidden = !mcp.choice.deleteIds.length
        for (const installation of plan.installations) {
          if (installation.blocked) {
            const retained = doc.createElement('p'); retained.className = ui.note
            retained.textContent = `保留 ${installation.directory}（${installation.reason}）`
            form.append(retained)
            continue
          }
          form.append(checkbox(installation.directory, true, checked => {
            const selected = mcp.choice.deleteIds
            mcp.choice.deleteIds = checked ? [...selected, installation.id] : selected.filter(id => id !== installation.id)
            warning.hidden = !mcp.choice.deleteIds.length
          }))
        }
        form.append(warning)
      }
      if (plan.account?.revision) form.append(checkbox('同时移除当前账号的获取记录', mcp.account, checked => { mcp.account = checked }))
      if (plan.account?.unavailable) { const note = doc.createElement('p'); note.className = ui.note; note.textContent = plan.account.unavailable; form.append(note) }
    }
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonDanger; submit.textContent = mcp && targets.length ? `删除资源并取消 ${targets.length} 个应用` : mcp ? '删除资源' : '移除'
    let unmountOverlay = () => { overlay.remove() }
    const finish = (value: boolean) => { dialogSignal.removeEventListener('abort', abort); unmountOverlay(); resolve(value) }
    const abort = () => finish(false)
    dialogSignal.addEventListener('abort', abort, { once: true })
    cancel.addEventListener('click', () => finish(false), { once: true })
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false) }
    })
    form.addEventListener('submit', event => { event.preventDefault(); finish(true) }, { once: true })
    actions.append(cancel, submit); form.append(actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); cancel.focus()
  }) }

  const versionHistoryDialog = (view: PublicationManagementCard, localVersions?: ReadonlySet<string>, publishers?: ReadonlyMap<string, string>) => new Promise<void>(resolve => {
    const item = view.publication
    const dialogSignal = interaction.capture().signal
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const panel = doc.createElement('section'); panel.className = ui.dialogCard; panel.style.width = 'min(720px, 92vw)'; panel.style.maxHeight = '85vh'; panel.style.overflowY = 'auto'
    const head = doc.createElement('div'); head.className = 'arc-dialog-head'
    const heading = doc.createElement('h3'); heading.textContent = `版本历史：${item.name}`
    const closeIcon = doc.createElement('button'); closeIcon.type = 'button'; closeIcon.className = 'arc-dialog-close'; closeIcon.setAttribute('aria-label', '关闭版本历史'); closeIcon.textContent = '×'
    head.append(heading, closeIcon)
    const list = doc.createElement('div'); list.style.display = 'grid'; list.style.gap = 'var(--ui-space-1)'
    const actions = doc.createElement('div'); actions.className = `${ui.actions} arc-dialog-footer`
    let closed = false
    let unmountOverlay = () => { overlay.remove() }
    const close = () => { if (closed) return; closed = true; dialogSignal.removeEventListener('abort', onAbort); overlay.removeEventListener('keydown', onKeydown); unmountOverlay(); resolve() }
    const onAbort = () => close()
    const onKeydown = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() } }
    dialogSignal.addEventListener('abort', onAbort, { once: true })
    overlay.addEventListener('keydown', onKeydown)
    closeIcon.addEventListener('click', close, { once: true })
    const closeButton = doc.createElement('button'); closeButton.type = 'button'; closeButton.className = ui.button; closeButton.textContent = '关闭'
    closeButton.addEventListener('click', close, { once: true })
    actions.append(closeButton)
    const render = (snapshot: PublicationManagementCard) => {
      const current = snapshot.publication
      list.replaceChildren()
      if (snapshot.versionNotice || snapshot.stateReason) {
        const notice = doc.createElement('p'); notice.className = ui.note; notice.style.color = snapshot.stateReason ? 'var(--ui-color-danger)' : 'var(--ui-color-text-secondary)'
        notice.textContent = snapshot.stateReason ?? snapshot.versionNotice!
        list.append(notice)
      }
      const releases = [...current.versions].sort((x, y) => versionDescending(y.version, x.version))
      if (!releases.length) { const empty = doc.createElement('p'); empty.className = ui.note; empty.textContent = '暂无版本。'; list.append(empty) }
      for (const release of releases) {
        const row = doc.createElement('div'); row.className = 'arc-version-row'
        const badge = doc.createElement('strong')
        badge.className = snapshot.stateReason ? 'arc-version-badge arc-version-badge-danger' : release.withdrawn || current.status === 'withdrawn' ? 'arc-version-badge' : 'arc-version-badge arc-version-badge-ok'
        badge.textContent = snapshot.stateReason ? '状态异常' : release.withdrawn ? '版本已下架' : current.status === 'withdrawn' ? '随资源下架' : '在架'
        badge.style.color = snapshot.stateReason ? 'var(--ui-color-danger)' : release.withdrawn || current.status === 'withdrawn' ? 'var(--ui-color-text-secondary)' : 'var(--ui-color-success)'
        const info = doc.createElement('span'); info.className = ui.note
        const versionText = doc.createElement('span'); versionText.textContent = release.version
        const details = [formatDateTime(release.createdAt), release.note].filter(Boolean).join(' · ')
        const publisher = release.publishedBy !== undefined ? publishers?.get(release.publishedBy) : undefined
        info.append(versionText, details ? ` · ${details}` : '')
        if (publisher !== undefined) info.append(` · 发布人：${publisher}`)
        info.append(' · ', badge)
        if (localVersions?.has(release.version)) { const note = doc.createElement('span'); note.className = 'arc-version-badge'; note.textContent = '本机已有此版本'; info.append(' · ', note) }
        const ops = doc.createElement('div'); ops.style.display = 'flex'; ops.style.gap = 'var(--ui-space-1)'; ops.style.marginLeft = 'auto'
        const permissions = snapshot.versions[release.version]
        if (permissions.relist.visible) ops.append(publicationButton('重新上架', permissions.relist, async () => {
          const scope = interaction.account()
          if (!await confirmAction({ title: '重新上架版本', signal: scope.signal, message: `重新上架 ${release.version}？重新上架后广场可见、可获取此版本。` })) return
          await mutatePublication({ action: 'version.relist', id: current.id, version: release.version, expectedManagementRevision: snapshot.managementRevision }, scope, refresh, `「${current.name}」v${release.version} 已重新上架`)
        }, remoteKey('version.relist', `${current.id}:${release.version}`)))
        if (permissions.withdraw.visible) {
          const withdrawVersionBtn = publicationButton('下架', permissions.withdraw, async () => {
            const scope = interaction.account(), effect = permissions.withdraw.effect
            if (effect?.kind !== 'withdraw-version') throw new Error('缺少版本下架后果，请刷新页面')
            const message = effect.resourceWillWithdraw
              ? `${release.version} 是最后一个在架版本，下架后整个资源将转为下架状态；重新上架时仅恢复此版本。确定下架？`
              : `下架 ${release.version}？已获取的本地副本不受影响，广场不再提供此版本。`
            if (!await confirmAction({ title: '下架版本', signal: scope.signal, message, danger: true })) return
            await mutatePublication({ action: 'version.withdraw', id: current.id, version: release.version, expectedManagementRevision: snapshot.managementRevision }, scope, refresh, `「${current.name}」v${release.version} 已下架`)
          }, remoteKey('version.withdraw', `${current.id}:${release.version}`))
          withdrawVersionBtn.className = ui.buttonDanger
          ops.append(withdrawVersionBtn)
        }
        row.append(info, ops); list.append(row)
      }
    }
    const refresh = async () => {
      await drawPublished()
      const detail = checkedPublicationManagementPage(await call({ action: 'publication.detail', id: item.id }))
      const fresh = detail.cards.find(entry => entry.publication.id === item.id)
      if (!fresh) { close(); return }
      render(fresh)
    }
    render(view)
    panel.append(head, list, actions); overlay.append(panel); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); closeButton.focus()
  })
  const card = (item: PublishedResource, actions: HTMLElement[], stateReason?: string) => {
    const section = doc.createElement('article'); section.className = 'arc-pub-row'
    const nameCol = doc.createElement('div'); nameCol.className = 'arc-row-name'
    const nameText = doc.createElement('div'); nameText.className = 'arc-row-name-text'
    const name = doc.createElement('h3'); name.textContent = item.name; name.title = item.name
    const sub = doc.createElement('p'); sub.className = `${ui.note} arc-row-sub`
    const newest = item.versions.at(-1)
    const credentialMeta = newest?.credentialRefs.length ? ' · 需绑定凭据' : ''
    sub.append('归属 ', ownerElement(item.owner), item.toolType ? ` · ${item.toolType}` : '', credentialMeta)
    nameText.append(name, sub)
    nameCol.append(categoryIconTile(doc, item.category, 'arc-cat-tile'), nameText)

    const typePill = doc.createElement('span'); typePill.className = 'arc-type-pill'; typePill.textContent = labels[item.category] ?? item.category
    const scope = item.visibility.kind === 'public' ? '公开' : item.visibility.kind === 'group' ? '团队共享' : '仅自己'
    const scopePill = doc.createElement('span')
    scopePill.className = item.visibility.kind === 'public' ? 'arc-scope-pill is-public' : item.visibility.kind === 'group' ? 'arc-scope-pill is-group' : 'arc-scope-pill'
    scopePill.textContent = scope
    const verCell = doc.createElement('span'); verCell.className = 'arc-ver-mono'; verCell.textContent = newest ? `v${newest.version}` : '—'
    const subCount = item.subscriberCount
    const subCell = doc.createElement('span')
    subCell.className = subCount && subCount > 0 ? 'arc-num-cell' : 'arc-num-cell is-empty'
    subCell.dataset.subscriberCount = typeof subCount === 'number' ? String(subCount) : ''
    subCell.textContent = subCount && subCount > 0 ? formatSubscriberCount(subCount) : '—'
    if (typeof subCount === 'number') subCell.title = `${subCount} 人获取`
    const stateNote = stateReason ? '状态异常' : item.status === 'withdrawn' ? '已下架' : item.versions.length ? '已发布' : ''
    const stateBadge = doc.createElement('span')
    stateBadge.className = stateReason || item.status === 'withdrawn' ? 'arc-dot-badge is-danger resource-badge-danger' : item.versions.length ? 'arc-dot-badge is-ok resource-badge-ok' : ''
    stateBadge.style.color = stateReason || item.status === 'withdrawn' ? 'var(--ui-color-danger)' : item.versions.length ? 'var(--ui-color-success)' : ''
    stateBadge.textContent = stateNote
    const timeCell = doc.createElement('span'); timeCell.className = 'arc-time-cell'; timeCell.textContent = formatDateTime(newest?.createdAt ?? item.createdAt)
    const ops = doc.createElement('div'); ops.className = 'arc-row-ops'; ops.append(...actions)
    section.append(nameCol, typePill, scopePill, verCell, subCell, stateBadge, timeCell, ops)
    return section
  }
  let publishedPage: PublicationManagementPage | null = null
  const publicationButton = (label: string, action: PublicationAction, run: (trigger: HTMLButtonElement) => Promise<unknown>, key?: string) => {
    const result = button(label, async trigger => { await run(trigger) }, key)
    if (!action.enabled) { result.disabled = true; result.title = action.reason ?? '' }
    return result
  }
  const renderPublished = () => {
    if (!publishedPage) return
    const pageView = publishedPage, items = pageView.cards
    const pubCountEl = container.querySelector<HTMLElement>('[data-pub-count]')
    if (pubCountEl) pubCountEl.textContent = pager.total > 0 ? String(pager.total) : ''
    const rows = items.map(view => {
      const item = view.publication, actions: HTMLElement[] = [], permissions = view.actions
      if (permissions.retryPublish.visible) {
        const retry = publicationButton('重试发布', permissions.retryPublish, async trigger => runPublication(trigger, await preparePublication({ stage: 'options', publicationId: item.id }), item.id), remoteKey('publish', item.id))
        if (blockedLibrary && !retry.disabled) { retry.disabled = true; retry.title = '升级本机资源库后才能重试发布' }
        actions.push(retry)
      }
      if (permissions.relist.visible) actions.push(publicationButton('重新上架', permissions.relist, async () => {
        const scope = interaction.account(), effect = permissions.relist.effect
        if (effect?.kind !== 'relist-resource') throw new Error('缺少重新上架后果，请刷新页面')
        const message = effect.mode === 'implicit'
          ? `重新上架将恢复最后一个下架的版本 ${effect.restoreVersion}，其余 ${effect.remainingWithdrawn} 个版本保持下架；可在版本历史中逐个恢复。`
          : '重新上架将恢复到整体下架前的版本状态。'
        if (!await confirmAction({ title: '重新上架', signal: scope.signal, message })) return
        await mutatePublication({ action: 'resource.relist', id: item.id, expectedManagementRevision: view.managementRevision }, scope, drawPublished, `「${item.name}」已重新上架`)
      }, remoteKey('resource.relist', item.id)))
      if (permissions.history.visible) actions.push(publicationButton('版本历史', permissions.history, async () => {
        const scope = interaction.account(), versions = blockedLibrary ? undefined : await call<string[]>({ action: 'local.publication-versions', publicationId: item.id })
        scope.check()
        const localVersions = versions && new Set(versions)
        const subjects = item.versions.map(release => release.publishedBy).filter((subject): subject is string => typeof subject === 'string')
        const publishers = subjects.length ? await publisherNameOf(subjects, scope) : undefined
        scope.check(); await versionHistoryDialog(view, localVersions, publishers)
      }))
      if (permissions.ownership.visible) actions.push(publicationButton('归属与共享范围', permissions.ownership, async () => {
        const scope = interaction.account(), decision = await ownershipDialog(view, pageView.owners)
        if (!decision) return
        await mutatePublication({ action: 'resource.ownership', id: item.id, owner: decision.owner, visibility: decision.visibility, expectedManagementRevision: view.managementRevision }, scope, drawPublished, `「${item.name}」归属与共享范围已保存`)
      }, remoteKey('resource.ownership', item.id)))
      if (permissions.withdraw.visible) {
        const withdrawBtn = publicationButton('下架', permissions.withdraw, async () => {
          const scope = interaction.account()
          if (!await confirmAction({ title: '下架资源', signal: scope.signal, message: `下架 ${item.name}？已下载的副本不会远程删除。`, danger: true })) return
          await mutatePublication({ action: 'resource.withdraw', id: item.id, expectedManagementRevision: view.managementRevision }, scope, drawPublished, `「${item.name}」已下架`)
        }, remoteKey('resource.withdraw', item.id))
        withdrawBtn.className = ui.buttonDanger
        actions.push(withdrawBtn)
      }
      const element = card(item, actions, view.stateReason)
      if (view.stateReason) { const warning = doc.createElement('p'); warning.className = `${ui.note} arc-row-extra`; warning.style.color = 'var(--ui-color-danger)'; warning.style.margin = '0'; warning.textContent = view.stateReason; element.append(warning) }
      return element
    })
    results.dataset.empty = String(!items.length)
    if (!items.length) {
      const filtered = !!(filterState.category || filterState.search)
      results.replaceChildren(resourceEmpty(filtered ? '没有符合条件的资源。' : '还没有发布的资源', [filtered
        ? button('清空筛选', async () => { filterState.category = ''; filterState.search = ''; filterSearch.value = ''; drawFilters(); pager.reset(); await drawPublished() })
        : button('前往我的资源', async () => navigate('#subscriptions'))]))
    } else {
      const tableCard = doc.createElement('div'); tableCard.className = 'arc-table-card'
      const head = doc.createElement('div'); head.className = 'arc-table-head arc-pub-head'
      for (const [label, numeric] of [['名称', false], ['类型', false], ['可见范围', false], ['版本', false], ['订阅者', true], ['状态', false], ['更新时间', false], ['', false]] as const) {
        const col = doc.createElement('span'); if (numeric) col.className = 'arc-num-cell'; col.textContent = label; head.append(col)
      }
      tableCard.append(head, ...rows)
      results.replaceChildren(tableCard)
    }
  }
  const drawPublished = async () => {
    const ticket = interaction.read('published'), query = listQuery()
    listPending(results, pager.loaded); results.inert = pager.loaded; results.setAttribute('aria-busy', 'true'); pager.loading(true)
    try {
      const reply = await call<PublicationManagementPage & { pagination: ResourcePageMeta; libraryUpgrade?: ConfigurationLibraryStatus }>({ action: 'publication.page', query })
      const fetched = checkedPublicationManagementPage(reply), pagination = checkedResourcePageMeta(reply.pagination, fetched.cards.length)
      ticket.check()
      syncBrowseNotice(reply.libraryUpgrade)
      publishedPage = fetched; pager.commit(pagination); renderPublished()
      void run(async () => {
        await refreshOwnerLabels(fetched.cards.map(view => view.publication), ticket.scope)
        if (ticket.current()) refreshRenderedOwners()
      }, ticket.scope)
    } catch (error) { if (ticket.current()) { listFailed(results, pager.loaded, error, drawPublished, '我的发布'); throw error } }
    finally { if (ticket.current()) { results.inert = false; results.removeAttribute('aria-busy'); pager.loading(false) } }
  }
  let localLibrary: LocalResourceListPage | null = null
  let localReadFailed = false
  const publicationOwnerLabels = new Map<string, string>()
  const unapplyApplication = (localId: string, target: string, nativeId: string, expectedRevision: string, initial?: { plan: UnapplyPlan; confirmed: boolean }, scope = interaction.capture(), observer?: { mcpBindingId?: string; onExecute?(): void; onUnknownBinding?(): void }) => runApplicationUnapply({
    plan: request => { scope.check(); return call<UnapplyPlan>({ action: 'local.unapply-plan', localId: request.resourceId, target: request.target, nativeId: request.nativeId, ...(request.mcpBindingId ? { mcpBindingId: request.mcpBindingId } : {}), expectedRevision: request.expectedRevision }) },
    execute: async request => {
      scope.check()
      observer?.onExecute?.()
      const { resourceId, ...fields } = request
      const result = await call<UnapplyResult>({ action: 'local.unapply', localId: resourceId, ...fields })
      if (result.status === 'failed' && result.binding === 'unknown') observer?.onUnknownBinding?.()
      return result
    },
    confirm: value => confirmAction({ ...value, signal: scope.signal }),
  }, { resourceId: localId, target, nativeId, expectedRevision, ...(observer?.mcpBindingId ? { mcpBindingId: observer.mcpBindingId } : {}) }, initial)
  const submitApplication = async (request: Record<string, unknown>, scope: InteractionScope, resourceName: string, targetName: string, confirmationSignal = signal) => {
    scope.check()
    const expectsRecord = request.applicationRecord !== undefined
    let result = checkedLocalApplyResult(await call<unknown>(request), expectsRecord)
    if ('overwrite' in result) {
      if (confirmationSignal.aborted) return undefined
      const conflict = result.conflict
      const title = conflict?.kind === 'unmanaged' ? '覆盖本机同名 Skill' : conflict?.kind === 'foreign-managed' ? '替换已安装的同名 Skill' : conflict?.kind === 'local-modified' ? '覆盖本地修改的 Skill' : '覆盖本地配置'
      const takeover = result.mcpTakeover
      const sync = request.expectedBindingId && request.expectedNativeId
      const mcp = request.category === 'mcp'
      const text = conflict?.kind === 'unmanaged'
        ? `${conflict.target} 中已有未由 Teams 管理的同名 Skill。继续将替换整个目录（包括正文和附件），并登记为当前资源的安装。原内容无法恢复，请先自行备份。确认覆盖？`
        : conflict?.kind === 'foreign-managed'
        ? `${conflict.target} 已由另一环境或资源安装（来源：${conflict.existing.environmentLabel ?? conflict.existing.serviceOrigin ?? '其他 Teams 环境'}，名称：${conflict.existing.name ?? resourceName}${conflict.existing.version ? `，版本：v${conflict.existing.version}` : ''}）${conflict.locallyModified ? '，且磁盘存在本地修改' : ''}。确认替换为当前资源？`
        : conflict?.kind === 'local-modified' ? `${conflict.target} 中的受管 Skill 已被本地修改。建议先另存为本地资源；继续应用将覆盖本地修改。` : `${targetName} 上已存在本地配置，应用将覆盖其内容。`
      if (!result.targetKey) throw new Error('覆盖确认依据缺失，请升级 Agent 管理组件')
      const prompt = mcp ? {
        title: takeover ? '替换已应用的 MCP？' : sync ? '覆盖本地修改？' : '覆盖已有的 MCP？',
        message: sync ? `${targetName} 中的「${resourceName}」与上次应用时不同。`
          : `${targetName} 中已存在同名连接「${resourceName}」。`,
        warning: sync ? '同步将用 Teams 中的配置覆盖当前修改，无法恢复。'
          : '原连接配置将被覆盖，无法恢复。' + (takeover?.foreign ? '覆盖后将由当前 Teams 接管该连接。'
            : takeover?.name ? `将解除原资源「${takeover.name}」与该连接的应用关系，保留原资源和程序文件。`
            : '覆盖后，该连接将由 Teams 管理。'),
        confirmText: takeover ? '替换连接' : sync ? '覆盖并同步' : '确认覆盖',
      } : conflict ? { title, message: `应用「${resourceName}」？`, warning: text } : { title, message: text }
      if (!await confirmAction({ ...prompt, danger: true, signal: confirmationSignal })) return undefined
      if (confirmationSignal.aborted) return undefined
      result = checkedLocalApplyResult(await call<unknown>({ ...request, confirmedOverwrite: true, ...(result.targetKey ? { expectedTargetKey: result.targetKey } : {}) }), expectsRecord)
    }
    if ('overwrite' in result) throw new Error('目标仍要求覆盖确认，请刷新状态后重新操作')
    return result
  }

  const applyLocalSkill = async (resource: CatalogResource, version: string | undefined, nativeId?: string) => {
    const scope = interaction.capture()
    let restored = false, attemptedWrite = false
    const recoveryWarnings: string[] = []
    const refreshAfterSkill = () => reconcileLocal({ hintResourceIds: [resource.id], minEpoch: ++localWriteEpoch }).then(() => undefined)
    try {
      const content = checkedLocalContentCheck(await call<unknown>({ action: 'local.content-check', localId: resource.id }), resource.id)
      scope.check()
      if (content.resourceRevision !== resource.revision) throw new Error('资源内容已变化，请重新读取后应用')
      if (content.changed) {
        const recovery = content.recovery
        if (!recovery) throw new Error('Teams 中的资源文件已变化，且没有可恢复的发布版本。请先另存为新资源，或修复原文件后重试。')
        const subscription = recovery.subscription, restoreTarget = { ...recovery.target, contentKey: content.contentKey }
        const command = subscription ? { action: 'resource.subscribe', kind: subscription.source === 'skill-market' ? 'skill' : 'mcp', remoteId: subscription.remoteId, skillId: subscription.skillId, publisherId: subscription.publisherId, version: recovery.version, restoreTarget }
          : { action: 'resource.obtain', id: recovery.publicationId, version: recovery.version, restoreTarget }
        const result = await acquire(command, interaction.account(), nativeId ? '同步' : '应用')
        if (result.state === 'cancelled') return
        if (result.state === 'failed') throw new Error(result.message)
        if (result.state !== 'ok') throw new ResourceResultUnconfirmed(acquisitionFailure(result))
        restored = true; recoveryWarnings.push(...result.warnings, ...result.copies.map(copy => `已保留副本：${copy.name}`))
        const state = checkedLocalResourcePage(await call<unknown>({ action: 'local.detail', localId: resource.id }))
        const refreshed = state.catalog.resources.find(item => item.id === resource.id)
        if (!refreshed || refreshed.payload.kind !== 'skill') throw new Error('恢复后的 Skill 卡片无法确认，请刷新核实')
        resource = refreshed; version = state.cards[resource.id]!.recordedVersion
      }
      const view = await queryApplicationView(resource.id, true)
      scope.check()
      if (view.resourceRevision !== resource.revision) throw new Error('资源内容已变化，请重新读取后应用')
      const target = view.targets.find(item => item.target === USER_SHARED_SKILLS_TARGET)
      const row = nativeId ? target?.rows.find(item => item.expectedNativeId === nativeId && item.action !== 'none') : target?.rows.find(item => item.action === 'apply' || item.action === 'sync')
      if (!view.eligibility.allowed) throw new Error(view.eligibility.reason)
      if (!target || !row) throw new Error(target?.disabledReason ?? '当前安装已是最新状态，或此应用关系当前不可同步')
      attemptedWrite = true
      const result = await submitApplication({ action: 'local.apply', localId: resource.id, category: 'skill', owner: target.owner,
        credentials: {}, parameters: {}, expectedRevision: view.catalogRevision,
        ...(version ? { applicationRecord: { target: target.target, version } } : {}),
        ...(row.expectedNativeId ? { expectedNativeId: row.expectedNativeId } : {}) }, scope, resource.name, target.name)
      if (!result) {
        attemptedWrite = false
        if (restored) { await refreshAfterSkill(); await message('info', '本次应用已取消', `「${resource.name}」已恢复到 Teams；尚未应用到共享目录。` + warningNote(recoveryWarnings)) }
        return
      }
      invalidateApplicationView(resource.id)
      const warnings = [...recoveryWarnings, ...(result.warnings ?? [])]
      if (result.applicationRecord?.status === 'failed') warnings.push('安装已完成，应用版本补记失败：' + result.applicationRecord.message)
      scope.check()
      const fact = `「${resource.name}」已${nativeId ? '同步至' : '应用到'}${target.name}`
      if (await completed(scope, fact, refreshAfterSkill, warnings) && warnings.length) await message('info', '应用已完成', `${fact}。\n${warnings.join('\n')}`)
    } catch (error) {
      if (scope.current() && (attemptedWrite || restored)) await refreshResourceResult(refreshAfterSkill, cause => { throw operationError(error, '；刷新状态也失败：' + reasonOf(cause)) })
      throw restored ? operationError(error, '；Teams 中的资源已恢复，请核实当前应用状态。' + (recoveryWarnings.length ? '\n' + recoveryWarnings.join('\n') : '')) : error
    }
  }

  let activeApplyOverlay: { openingRead?: Promise<LocalResourceListPage | null> } | null = null
  const readyForMcp = async (local: LocalState, resource: CatalogResource,
    link?: McpOperationTarget,
    dialog?: { signal: AbortSignal; refresh(): Promise<void> }) => {
    if (resource.category !== 'mcp') return true
    const pending = local.pendingMcpApplications?.filter(item =>
      (item.resourceId === resource.id || item.previousBindingId && local.catalog.applications.some(row =>
        row.resourceId === resource.id && row.mcpBinding?.id === item.previousBindingId))
      && (!link || matchesPendingMcp(item, link)))
    if (!pending?.length) return true
    const scope = interaction.capture()
    let refresh = false
    for (const item of pending) {
      const result = await call<{ state: string; message: string; active?: boolean; revision?: string }>({ action: 'local.mcp.reconcile', pinId: item.pinId })
      scope.check()
      if (result.state === 'completed' && result.revision === local.catalog.revision) continue
      refresh = true
      if (result.state === 'completed' || result.state === 'expired') continue
      if (result.state !== 'unconfirmed' || result.active) throw new Error(result.message)
      const detail = item.removing
        ? '请先停止相关 Agent。结束上次操作后将保留当前配置和程序文件。请重新查看应用状态后再决定是否取消应用。'
        : '请先停止相关 Agent。结束上次操作会保留当前连接和程序文件，Teams 不会凭这次操作接管连接。'
      const target = item.target ? checkedConfigurationTarget(item.target).join(' · ') : undefined
      const name = item.resourceName ?? (item.resourceId === resource.id ? resource.name : '另一张资源卡')
      const identity = [name, target, item.target && checkedConfigurationTarget(item.target)[0] === 'chrys' ? parseChrysApplicationNativeId(item.nativeId)?.role : undefined, item.targetRoot].filter(Boolean).join(' · ')
      if (dialog?.signal.aborted || !await confirmAction({ title: '结束上次 MCP 操作？', message: identity, detail: result.message, warning: detail, confirmText: '结束操作', signal: dialog?.signal ?? scope.signal, danger: true })) return false
      scope.check()
      await call({ action: 'local.mcp.abandon', pinId: item.pinId, expectedKey: item.expectedKey, confirmedStopped: true, confirmedKeep: true })
      scope.check()
    }
    if (!refresh) return true
    invalidateApplicationView(resource.id)
    if (dialog) await dialog.refresh()
    else await drawLocal()
    void message('info', '已更新应用状态', '请查看最新状态后再操作。')
    return false
  }
  const applyDialog = (resource: CatalogResource, local: LocalState, sync?: { target: string; nativeId: string; mcpBindingId?: string; appliedVersion: string }): Promise<void> => new Promise(resolve => {
    const signal = localDialogSignal()
    const prompts = new AbortController()
    const dialog = { openingRead: localReconcileInFlight?.promise }
    activeApplyOverlay = dialog
    let currentLocal = local
    let revisionChain = local.catalog.revision ?? ''
    const versionOfLocal = (state: LocalState) => state.acquired.find(item => item.localId === resource.id)?.version ?? state.subscriptions?.find(item => item.localId === resource.id)?.remoteVersion ?? state.published?.find(item => item.localId === resource.id)?.version ?? null
    let currentVersion = versionOfLocal(local)
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const panel = doc.createElement('section'); panel.className = ui.dialogCard
    panel.style.cssText = 'width:min(720px,92vw);max-height:85dvh;overflow:hidden;display:grid;grid-template-rows:minmax(0,1fr) auto'
    const body = doc.createElement('div')
    body.style.cssText = 'display:grid;gap:var(--ui-space-2);grid-auto-rows:max-content;min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin'
    const heading = doc.createElement('h3'); heading.textContent = sync ? `同步到 Agent：${resource.name}` : `应用到 Agent：${resource.name}`
    const summary = doc.createElement('p'); summary.className = ui.note
    const startupInfo = doc.createElement('span')
    startupInfo.textContent = 'ⓘ'
    startupInfo.setAttribute('role', 'img')
    startupInfo.setAttribute('aria-label', 'MCP 启动说明')
    startupInfo.style.cursor = 'help'
    const directoryRow = doc.createElement('div')
    directoryRow.style.cssText = 'padding:var(--ui-space-1) var(--ui-space-2);background:var(--ui-color-fill);border-radius:var(--ui-radius)'
    const updateSummary = (syncedVersion?: string | null) => {
      const base = `${labels[resource.category]} · ${resource.toolType ?? (resource.payload.kind === 'mcp' && resource.payload.distribution ? resource.payload.distribution.type === 'bundle' ? resource.payload.distribution.format.toUpperCase() : resource.payload.distribution.type : '通用')}`
      const version = !sync ? '' : syncedVersion && syncedVersion !== sync.appliedVersion ? ` · 已同步至 v${syncedVersion}` : currentVersion !== null && currentVersion === sync.appliedVersion ? ` · 重新应用 v${currentVersion}` : ` · 当前 ${sync.appliedVersion} → 新版 ${currentVersion ?? '本机最新内容'}`
      summary.textContent = base + version
      directoryRow.hidden = true
      if (resource.payload.kind === 'mcp' && resource.payload.transport === 'stdio') {
        const installed = resource.mcpProgram && currentLocal.mcpInstallations?.find(item => item.id === resource.mcpProgram?.installationId)
        summary.style.overflowWrap = 'anywhere'
        summary.textContent += installed ? ' · 将使用现有运行目录，保留本机修改。' : ' · 新连接默认启用，Agent 启动时可能运行此程序，请确认来源可信。'
        summary.append(' ', startupInfo)
        if (installed) {
          directoryRow.replaceChildren(mcpDirectory(doc, installed.directory, run))
          directoryRow.hidden = false
        }
      }
    }
    updateSummary()
    if (resource.payload.kind === 'mcp' && resource.payload.transport === 'stdio') {
      pathTooltip(startupInfo, () => '首次应用默认启用，Agent 启动时可能运行此来源的程序，请确认来源可信。npm / PyPI 首次运行可能联网下载包及其依赖；本平台不自动安装运行环境。', signal)
    }
    const contentWarning = doc.createElement('p'); contentWarning.className = ui.note; contentWarning.style.color = 'var(--ui-color-danger)'; contentWarning.style.margin = '0'
    const targetsHead = doc.createElement('p'); targetsHead.className = `${ui.note} arc-dialog-section`; targetsHead.textContent = '应用目标'
    const targetsPending = doc.createElement('span'); targetsPending.className = 'arc-warmup-note'; targetsPending.setAttribute('role', 'status'); targetsPending.hidden = true
    const targetsPendingSpin = doc.createElement('span'); targetsPendingSpin.className = 'arc-spin'; targetsPendingSpin.setAttribute('aria-hidden', 'true')
    const targetsPendingText = doc.createElement('span'); targetsPendingText.textContent = '正在刷新目标实例…'
    targetsPending.append(targetsPendingSpin, targetsPendingText)
    targetsHead.append(targetsPending)
    const targetList = doc.createElement('div'); targetList.style.display = 'grid'; targetList.style.gap = 'var(--ui-space-2)'
    const inputsHead = doc.createElement('p'); inputsHead.className = `${ui.note} arc-dialog-section`; inputsHead.textContent = '凭据与本机参数'
    const inputsBox = doc.createElement('div')
    const resultsHead = doc.createElement('p'); resultsHead.className = `${ui.note} arc-dialog-section`; resultsHead.textContent = '应用与取消结果'
    const resultsBox = doc.createElement('div'); resultsBox.style.minWidth = '0'; resultsBox.style.maxWidth = '100%'
    const status = doc.createElement('p'); status.className = ui.note
    const actions = doc.createElement('div'); actions.className = ui.actions
    let unmountOverlay = () => { overlay.remove() }
    let closed = false, outstanding = 0, writingInFlight = false, needsReconcileOnClose = false
    const settle = () => { if (closed && outstanding === 0) resolve() }
    const track = async (work: () => Promise<void>) => {
      outstanding++
      try { await work() } finally { outstanding--; settle() }
    }
    const runBackgroundReconcile = async () => {
      if (signal.aborted) return
      const minEpoch = ++localWriteEpoch
      const read = reconcileLocal({ hintResourceIds: [resource.id], minEpoch })
      try {
        await read
      } catch (error) {
        if (!signal.aborted && activeApplyOverlay?.openingRead !== read && !(error instanceof StaleResourceInteraction) && !(error instanceof LegacyLibraryBlocked)) {
          void message('error', '刷新状态失败', `操作已结束，页面刷新失败：${reasonOf(error)}；请重试核实，勿重复已完成操作`, async () => {
            await reconcileLocal({ hintResourceIds: [resource.id], minEpoch: ++localWriteEpoch })
          })
        }
      }
    }
    const withWriteLock = async (work: () => Promise<void>) => {
      writingInFlight = true
      try {
        await interaction.busy(applicationKey(resource.id), work)
      } finally {
        writingInFlight = false
      }
    }
    const close = () => {
      if (closed) return
      closed = true
      prompts.abort()
      if (activeApplyOverlay === dialog) activeApplyOverlay = null
      signal.removeEventListener('abort', abort); unmountOverlay()
      if (needsReconcileOnClose && !busy && !writingInFlight) {
        needsReconcileOnClose = false
        void runBackgroundReconcile()
      }
      settle()
    }
    const abort = () => close()
    signal.addEventListener('abort', abort, { once: true })
    type Selection = { target: ApplyTarget; row: ResourceApplyRow; label: string }
    let checked: Selection[] = []
    const cancelBtn = doc.createElement('button'); cancelBtn.type = 'button'; cancelBtn.className = ui.button; cancelBtn.textContent = '关闭'; cancelBtn.addEventListener('click', close, { once: true })
    const bulkButton = doc.createElement('button'); bulkButton.type = 'button'; bulkButton.className = ui.buttonPrimary; bulkButton.textContent = '应用所选'; bulkButton.disabled = true
    bulkButton.addEventListener('click', () => void run(() => execute(runBulk)), { signal })
    actions.append(bulkButton, cancelBtn)
    const refreshBulk = () => {
      const selected = new Set(checked.map(selection => selection.row.rowId))
      for (const checkbox of targetList.querySelectorAll<HTMLInputElement>('[data-row-key]')) checkbox.checked = selected.has(checkbox.dataset.rowKey!)
      for (const checkbox of targetList.querySelectorAll<HTMLInputElement>('[data-select-target]')) {
        const rows = lastTargets.find(target => target.target === checkbox.dataset.selectTarget)?.rows.filter(row => row.action !== 'none') ?? []
        const count = rows.filter(row => selected.has(row.rowId)).length
        checkbox.checked = rows.length > 0 && count === rows.length
        checkbox.indeterminate = count > 0 && count < rows.length
      }
      bulkButton.textContent = checked.length ? `应用所选（${checked.length}）` : '应用所选'
      const missing = [...new Set(checked.flatMap(selection => missingInputs(selection.row)))]
      bulkButton.disabled = busy || !freshTargets || !checked.length || missing.length > 0
      bulkButton.title = missing.length ? `请先填写：${missing.join('、')}` : ''
    }
    const retryRefresh = doc.createElement('button'); retryRefresh.type = 'button'; retryRefresh.className = ui.button; retryRefresh.textContent = '重新读取'; retryRefresh.hidden = true
    retryRefresh.addEventListener('click', () => void run(() => execute(refreshAfterOperation)), { signal })
    actions.prepend(retryRefresh)
    const credValues: Record<string, string> = {}, paramValues: Record<string, string> = {}
    const apiKeyNotice = doc.createElement('p'); apiKeyNotice.className = ui.note; apiKeyNotice.style.margin = '0'
    if (supportsStructuredModelEditor(resource) && resource.payload.kind === 'native') {
      try {
        const data = parseChrysConfiguration(resource.payload.content, modelFormat(resource.payload.format))
        if (typeof data.api_key === 'string' && data.api_key && data.api_key !== '***' && !/^\$\{credential:[A-Za-z][A-Za-z0-9_]*\}$/.test(data.api_key)) credValues.MODEL_API_KEY = data.api_key
        else if (data.api_key === undefined || data.api_key === null || data.api_key === '') apiKeyNotice.textContent = '此模型未配置 API 密钥；如需鉴权，应用后可在 Agent 管理中补充（或走环境变量）。'
      } catch (error) {
        contentWarning.textContent = `本机模型内容无法解析（${reasonOf(error)}），凭据不会预填，请按目标 Agent 要求手动填写。`
      }
    }
    let lastTargets: ApplyTarget[] = []
    let lastView: ResourceApplyView | undefined
    let freshTargets = false
    let refreshGeneration = 0
    let busy = false
    const linksOf = (target: ApplyTarget) => lastView?.relations.filter(link => link.target === target.target) ?? []

    const showResults = () => { if (!resultsHead.isConnected) { body.insertBefore(resultsHead, status); body.insertBefore(resultsBox, status) } }
    const clearResults = () => { resultsBox.replaceChildren(); resultsHead.remove(); resultsBox.remove() }
    const missingInputs = (row: ResourceApplyRow) => [...row.requiresCredentials.filter(name => !credValues[name]), ...row.requiresParameters.filter(name => !paramValues[name])]
    const placeholderNames = () => { const creds = new Set<string>(), params = new Set<string>(); for (const target of lastTargets) for (const row of target.rows) { if (row.action === 'none' || row.disabledReason) continue; for (const c of row.requiresCredentials) creds.add(c); for (const p of row.requiresParameters) params.add(p) } return { creds: [...creds], params: [...params] } }
    const refreshActions = () => {
      const rows = new Map(lastTargets.flatMap(target => target.rows.map(row => [row.rowId, row] as const)))
      for (const el of targetList.querySelectorAll<HTMLButtonElement>('[data-apply],[data-cancel]')) {
        const row = rows.get(el.dataset.rowId ?? '')
        const missing = row && el.hasAttribute('data-apply') ? missingInputs(row) : []
        el.disabled = busy || !freshTargets || missing.length > 0
        if (el.hasAttribute('data-apply')) el.title = missing.length ? `请先填写：${missing.join('、')}` : ''
      }
    }
    const touch = () => { clearResults(); refreshActions(); refreshBulk() }
    const busyButton = (button: HTMLButtonElement) => {
      button.dataset.busy = ''
      const spin = doc.createElement('span'); spin.className = 'arc-spin'; spin.setAttribute('aria-hidden', 'true')
      button.prepend(spin)
      return () => { button.removeAttribute('data-busy'); spin.remove() }
    }
    const setBusy = (value: boolean) => { busy = value; targetList.inert = value; inputsBox.inert = value; retryRefresh.disabled = value; refreshActions(); refreshBulk() }
    const execute = async (work: () => Promise<void>) => {
      if (busy || signal.aborted) return
      setBusy(true)
      await track(async () => { try { await work() } finally { setBusy(false) } })
    }
    const matchesOpenedResource = (revision: string | undefined) => {
      if (revision === resource.revision) return true
      freshTargets = false; checked = []; retryRefresh.hidden = true
      for (const values of [credValues, paramValues]) for (const key of Object.keys(values)) delete values[key]
      inputsBox.replaceChildren(); inputsHead.hidden = inputsBox.hidden = true
      for (const box of targetList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) box.disabled = true
      refreshActions(); refreshBulk()
      status.textContent = '资源内容已变化，请关闭弹窗后重新读取'
      return false
    }
    const syncResourceFromState = (state: LocalState) => {
      if (!matchesOpenedResource(state.catalog.resources.find(item => item.id === resource.id)?.revision)) return false
      currentLocal = state
      revisionChain = state.catalog.revision ?? revisionChain
      currentVersion = versionOfLocal(state)
      return true
    }
    async function refreshAfterOperation() {
      if (signal.aborted) return
      freshTargets = false; refreshActions(); refreshBulk()
      const minEpoch = ++localWriteEpoch
      const read = reconcileLocal({ hintResourceIds: [resource.id], minEpoch })
      try {
        const page = await read
        needsReconcileOnClose = false
        if (signal.aborted) return
        if (closed) return
        const nextLocal: LocalState = page && page.catalog.resources.some(item => item.id === resource.id)
          ? page
          : checkedLocalResourcePage(await call<unknown>({ action: 'local.detail', localId: resource.id }))
        if (signal.aborted || closed) return
        if (!syncResourceFromState(nextLocal)) return
        if (sync) {
          const synced = currentLocal.applied?.find(item => item.localId === resource.id && item.target === sync.target && item.nativeId === sync.nativeId && item.mcpBindingId === sync.mcpBindingId)?.version
          if (synced && synced === currentVersion) updateSummary(synced)
        }
        renderTargets(lastTargets)
        await loadTargets()
      } catch (error) {
        if (signal.aborted) return
        if (closed) {
          if (activeApplyOverlay?.openingRead !== read && !(error instanceof StaleResourceInteraction) && !(error instanceof LegacyLibraryBlocked)) {
            void message('error', '刷新状态失败', `操作已结束，刷新失败：${reasonOf(error)}；请重试核实，勿重复已完成操作`, async () => {
              await reconcileLocal({ hintResourceIds: [resource.id], minEpoch: ++localWriteEpoch })
            })
          }
          return
        }
        retryRefresh.hidden = false
        status.textContent = `操作已结束，刷新失败：${reasonOf(error)}；请重新读取，勿重复已完成操作`
      }
    }
    const finishAfterWrite = async (outcome: { attempted: boolean; unconfirmed: boolean; failureMessage?: string; errorTitle?: string }) => {
      if (signal.aborted) return
      if (outcome.unconfirmed) {
        freshTargets = false; retryRefresh.hidden = false; refreshActions(); refreshBulk()
        if (closed) {
          needsReconcileOnClose = false
          if (outcome.failureMessage) void message('error', '结果尚未确认', outcome.failureMessage)
          await runBackgroundReconcile()
        } else {
          needsReconcileOnClose = true
        }
        return
      }
      if (closed && outcome.failureMessage) void message('error', outcome.errorTitle ?? '应用失败', outcome.failureMessage)
      if (outcome.attempted) await refreshAfterOperation()
    }
    const syncCheckedWithTargets = () => {
      const available = new Map(lastTargets.flatMap(target => target.rows.filter(row => row.action !== 'none').map(row => [row.rowId, selectionOf(target, row)] as const)))
      checked = checked.flatMap(selection => available.has(selection.row.rowId) ? [available.get(selection.row.rowId)!] : [])
    }
    const renderInputs = () => {
      const { creds, params } = placeholderNames()
      inputsBox.replaceChildren()
      inputsHead.hidden = inputsBox.hidden = !creds.length && !params.length
      for (const name of creds) {
        const field = doc.createElement('label'); field.className = ui.field
        const label = doc.createElement('span'); label.textContent = `凭据 ${name}`
        const mark = doc.createElement('span'); mark.className = 'arc-required-mark'; mark.setAttribute('aria-hidden', 'true'); mark.textContent = '*'
        label.append(mark)
        const input = doc.createElement('input'); input.type = 'password'; input.required = true; input.autocomplete = 'off'; input.placeholder = '必填，填入实际值（仅写入本机配置）'; input.setAttribute('aria-label', `凭据 ${name}`); input.value = credValues[name] ?? ''
        input.addEventListener('input', () => { credValues[name] = input.value; touch() }, { signal })
        field.append(label, input); inputsBox.append(field)
      }
      for (const name of params) {
        const field = doc.createElement('label'); field.className = ui.field
        const label = doc.createElement('span'); label.textContent = `本机参数 ${name}`
        const mark = doc.createElement('span'); mark.className = 'arc-required-mark'; mark.setAttribute('aria-hidden', 'true'); mark.textContent = '*'
        label.append(mark)
        const input = doc.createElement('input'); input.type = 'text'; input.required = true; input.autocomplete = 'off'; input.placeholder = '必填，填入本机实际值'; input.setAttribute('aria-label', `本机参数 ${name}`); input.value = paramValues[name] ?? ''
        input.addEventListener('input', () => { paramValues[name] = input.value; touch() }, { signal })
        field.append(label, input); inputsBox.append(field)
      }
    }
    const appendResult = (text: string, ok: boolean) => {
      showResults()
      const p = doc.createElement('p'); p.className = ui.note; if (!ok) p.style.color = 'var(--ui-color-danger)'; p.textContent = text
      resultsBox.append(p); return p
    }
    const appendPending = (text: string) => {
      showResults()
      const p = doc.createElement('p'); p.className = 'arc-row-pending'
      const spin = doc.createElement('span'); spin.className = 'arc-spin'; spin.setAttribute('aria-hidden', 'true')
      p.append(spin, doc.createTextNode(text)); resultsBox.append(p); return p
    }
    type ApplyOutcome = 'applied' | 'cancelled' | 'failed' | 'unconfirmed'
    type ApplyAttempt = { outcome: ApplyOutcome; attempted: boolean; message?: string }
    const applyOne = async (s: Selection, button?: HTMLButtonElement): Promise<ApplyAttempt> => {
      if (signal.aborted) return { outcome: 'cancelled', attempted: false }
      const creds = s.row.requiresCredentials, params = s.row.requiresParameters
      if (!freshTargets || !lastView || lastView.resourceRevision !== resource.revision) { status.textContent = '资源或目标视图已变化，请重新读取后操作'; return { outcome: 'failed', attempted: false } }
      const missing = missingInputs(s.row)
      if (missing.length) { status.textContent = `请填写：${missing.join('、')}`; return { outcome: 'failed', attempted: false } }
      const applicationRecord = currentVersion && s.target.target ? { target: s.target.target, version: currentVersion } : undefined
      const issueApply = () => ({ action: 'local.apply', ...(applicationRecord ? { applicationRecord } : {}), localId: resource.id, owner: s.target.owner, category: resource.category, credentials: Object.fromEntries(creds.map(n => [n, credValues[n]])), parameters: Object.fromEntries(params.map(n => [n, paramValues[n]])), expectedRevision: revisionChain, ...(s.row.applicationTarget !== undefined ? { applicationTarget: s.row.applicationTarget } : {}), ...(s.row.action === 'sync' ? { expectedNativeId: s.row.expectedNativeId, ...(s.row.expectedBindingId ? { expectedBindingId: s.row.expectedBindingId } : {}) } : {}) })

      const done = button ? busyButton(button) : () => {}
      const pending = appendPending(`${s.label}：正在应用…`)
      status.textContent = ''
      try {
        if (resource.category === 'mcp' && s.target.target && !await readyForMcp(currentLocal, resource, {
          target: s.target.target, nativeId: s.row.expectedNativeId, applicationTarget: s.row.applicationTarget,
          mcpBinding: s.row.expectedBindingId ? { id: s.row.expectedBindingId } : undefined,
        }, { signal: prompts.signal, refresh: refreshAfterOperation })) {
          pending.replaceWith(appendResult(`${s.label}：已跳过本次应用`, true))
          return { outcome: 'cancelled', attempted: false }
        }
        const relation = s.row.action === 'sync' && resource.category === 'mcp'
          ? lastView.relations.find(item => item.target === s.target.target && item.nativeId === s.row.expectedNativeId && item.mcpBinding?.id === s.row.expectedBindingId)
          : undefined
        if (relation?.mcpInstallationId && relation.mcpInstallationId !== resource.mcpProgram?.installationId) {
          const old = currentLocal.mcpInstallations?.find(item => item.id === relation.mcpInstallationId)
          if (!old) throw new Error('无法核对原运行目录，请刷新后再同步')
          if (closed || !await confirmAction({ title: '切换 MCP 连接', message: `${s.label} 将不再使用原目录。`, detail: old.directory, warning: '原目录会保留，其中的修改和数据不会迁移到新连接。', signal: prompts.signal, danger: true })) {
            pending.replaceWith(appendResult(`${s.label}：已取消本次应用`, true))
            return { outcome: 'cancelled', attempted: false }
          }
        }
        const result = await submitApplication(issueApply(), interaction.capture(), resource.name, s.label, prompts.signal)
        if (!result) { pending.replaceWith(appendResult(`${s.label}：已取消本次应用`, true)); return { outcome: 'cancelled', attempted: false } }
        dismissActiveToast?.()
        invalidateApplicationView(resource.id)
        revisionChain = result.appliedRevision
        checked = checked.filter(selection => selection.row.rowId !== s.row.rowId); refreshBulk()
        const savedResult=appendResult(`${s.label}：${configurationSaveLabel(result.change?.state??'unconfirmed')}`,true)
        pathTooltip(savedResult,()=>result.change?configurationChangeDetails(result.change):'原生配置已保存；缺少目标会话的加载证据',signal)
        pending.replaceWith(savedResult)
        if (resource.category === 'mcp') {
          const mcpHint = doc.createElement('p'); mcpHint.className = 'arc-mcp-notice'
          mcpHint.append(doc.createTextNode(s.row.action === 'sync' ? '已保留原启用状态。' : '首次应用默认启用。'))
          const goAgent = doc.createElement('a')
          const hash = agentConfigurationLink('mcp', { target: result.target, nativeId: result.nativeId })
          goAgent.href = hash
          goAgent.textContent = '在 Agent 管理中查看配置'
          goAgent.style.cssText = 'color:var(--ui-color-primary);text-decoration:underline;font-weight:500'
          goAgent.addEventListener('click', event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            void run(() => navigate(hash))
          })
          mcpHint.append(goAgent)
          resultsBox.append(mcpHint)
        }
        for (const warning of result.warnings ?? []) appendResult(warning, false)
        if (result.applicationRecord?.status === 'failed') appendResult(`应用版本登记失败（${s.target.name}）：${result.applicationRecord.message}`, false)
        return { outcome: 'applied', attempted: true }
      } catch (error) {
        const reason = `${s.label}：${failureMessage(error)}`
        pending.replaceWith(appendResult(reason, false))
        if (error instanceof ResourceResultUnconfirmed) { freshTargets = false; retryRefresh.hidden = false; return { outcome: 'unconfirmed', attempted: true, message: reason } }
        return { outcome: 'failed', attempted: true, message: reason }
      } finally {
        done()
      }
    }
    async function runBulk(): Promise<void> {
      if (!checked.length) return
      const queue = [...checked]
      const groups = new Map<string, Selection[]>()
      for (const s of queue) {
        const key = s.target.target!
        groups.set(key, [...(groups.get(key) ?? []), s])
      }
      status.textContent = ''
      let anyAttempted = false, hitUnconfirmed = false
      const closedFailures: string[] = []
      await withWriteLock(async () => {
        for (const groupSelections of groups.values()) {
          if (signal.aborted) break
          let failure: { selection: Selection; outcome: Exclude<ApplyOutcome, 'applied' | 'cancelled'> } | undefined
          let skippedCount = 0
          for (const s of groupSelections) {
            if (signal.aborted) break
            if (failure) { skippedCount++; continue }
            const attempt = await applyOne(s)
            if (attempt.attempted) anyAttempted = true
            if (attempt.message) closedFailures.push(attempt.message)
            if (attempt.outcome !== 'applied' && attempt.outcome !== 'cancelled') failure = { selection: s, outcome: attempt.outcome }
          }
          if (failure) {
            const s = failure.selection, label = { cancelled: '已取消', failed: '失败', unconfirmed: '结果未确认' }[failure.outcome]
            appendResult(`${s.label}：${label}，已跳过该实例剩余 ${skippedCount} 行`, false)
            if (failure.outcome === 'unconfirmed') { hitUnconfirmed = true; break }
          }
        }
      })
      await finishAfterWrite({ attempted: anyAttempted, unconfirmed: hitUnconfirmed, failureMessage: closedFailures.length ? closedFailures.join('\n') : undefined })
    }
    function selectionOf(target: ApplyTarget, row: ResourceApplyRow): Selection {
      return { target, row, label: applicationTargetLabel(target, row) }
    }
    const renderTargets = (targets: ApplyTarget[]) => {
      if (closed || signal.aborted) return
      lastTargets = targets
      targetList.replaceChildren(...targets.map(target => {
        const card = doc.createElement('div'); card.style.border = '1px solid var(--ui-color-border)'; card.style.borderRadius = 'var(--ui-radius)'; card.style.padding = 'var(--ui-space-2)'
        const head = doc.createElement('div'); head.style.display = 'flex'; head.style.alignItems = 'center'; head.style.gap = 'var(--ui-space-1)'; head.style.flexWrap = 'wrap'
        const name = doc.createElement('span'); name.style.fontWeight = '600'; name.textContent = target.name; head.append(name)
        if (target.disabledReason) { const reason = doc.createElement('span'); reason.className = ui.note; reason.style.color = 'var(--ui-color-danger)'; reason.textContent = target.disabledReason; head.append(reason) }
        card.append(head)
        const runApply = (selection: Selection, button?: HTMLButtonElement) => void run(() => execute(async () => {
          touch()
          let attempt: ApplyAttempt = { outcome: 'cancelled', attempted: false }
          await withWriteLock(async () => { attempt = await applyOne(selection, button) })
          await finishAfterWrite({ attempted: attempt.attempted, unconfirmed: attempt.outcome === 'unconfirmed', failureMessage: attempt.outcome === 'failed' || attempt.outcome === 'unconfirmed' ? attempt.message : undefined })
        }))
        const checkboxes: HTMLInputElement[] = []
        for (const applicationRow of target.rows) {
          const row = doc.createElement('div'); row.style.display = 'flex'; row.style.alignItems = 'center'; row.style.gap = 'var(--ui-space-1)'; row.style.marginTop = 'var(--ui-space-1)'
          const selection = selectionOf(target, applicationRow), label = applicationRow.label
          if (applicationRow.action !== 'none') {
            const checkbox = doc.createElement('input'); checkbox.type = 'checkbox'; checkbox.dataset.rowKey = applicationRow.rowId; checkbox.setAttribute('aria-label', `选择 ${label}`)
            checkbox.checked = checked.some(item => item.row.rowId === applicationRow.rowId)
            checkbox.addEventListener('change', () => {
              checked = checkbox.checked ? [...checked.filter(item => item.row.rowId !== applicationRow.rowId), selection] : checked.filter(item => item.row.rowId !== applicationRow.rowId)
              refreshBulk()
            }, { signal })
            row.append(checkbox); checkboxes.push(checkbox)
          }
          const text = doc.createElement('span'); text.textContent = label; if (applicationRow.relationState === 'current') text.style.color = 'var(--ui-color-muted)'; row.append(text)
          if (applicationRow.action !== 'none') {
            const apply = doc.createElement('button'); apply.type = 'button'; apply.dataset.apply = ''; apply.dataset.rowId = applicationRow.rowId; apply.className = ui.button; apply.textContent = applicationRow.action === 'sync' ? '同步' : '应用'; apply.setAttribute('aria-label', `${apply.textContent} ${label}`); apply.disabled = busy || !freshTargets
            apply.addEventListener('click', () => runApply(selection, apply), { signal })
            row.append(apply)
          } else if (applicationRow.disabledReason && applicationRow.disabledReason !== target.disabledReason) {
            const reason = doc.createElement('span'); reason.className = ui.note; reason.textContent = applicationRow.disabledReason; row.append(reason)
          }
          card.append(row)
        }
        if (checkboxes.length > 1) {
          const selectAll = doc.createElement('label'); selectAll.style.cssText = 'display:inline-flex;align-items:center;gap:var(--ui-space-1);margin-top:var(--ui-space-1)'
          const box = doc.createElement('input'); box.type = 'checkbox'; box.dataset.selectTarget = target.target; box.setAttribute('aria-label', `全选 ${target.name} 的可应用行`)
          box.addEventListener('change', () => {
            checked = [...checked.filter(item => item.target.target !== target.target), ...(box.checked ? target.rows.filter(row => row.action !== 'none').map(row => selectionOf(target, row)) : [])]
            refreshBulk()
          }, { signal })
          const text = doc.createElement('span'); text.className = ui.note; text.textContent = '全选本实例'; selectAll.append(box, text); card.append(selectAll)
        }
        const links = linksOf(target)
        if (links.length) {
          const appliedHead = doc.createElement('p'); appliedHead.className = ui.note; appliedHead.style.margin = 'var(--ui-space-1) 0 0'; appliedHead.textContent = '已应用：'; card.append(appliedHead)
          for (const link of links) {
            const linkRow = doc.createElement('div'); linkRow.style.display = 'flex'; linkRow.style.alignItems = 'center'; linkRow.style.gap = 'var(--ui-space-1)'; linkRow.style.marginTop = 'var(--ui-space-1)'
            const displayLabel = link.label || applicationTargetLabel(target, target.rows.find(row => row.rowId === link.rowId))
            const actionLabel = applicationTargetLabel(target, target.rows.find(row => row.rowId === link.rowId))
            const recorded = currentLocal.applied?.find(item => item.localId === resource.id && item.target === link.target && item.nativeId === link.nativeId && item.mcpBindingId === link.mcpBinding?.id)?.version
              ?? (() => { const v = currentLocal.cards?.[resource.id]?.applicationVersions?.[configurationApplicationKey(link)]; return v && v !== '—' ? v : undefined })()
            const text = doc.createElement('span'); text.textContent = `${displayLabel}${recorded ? ` · v${recorded}` : ''}`
            if (link.syncDisabledReason && !link.rowId) {
              const reason = doc.createElement('span'); reason.className = ui.note; reason.textContent = ' · ' + link.syncDisabledReason
              text.append(reason)
            }
            const unapply = doc.createElement('button'); unapply.type = 'button'; unapply.dataset.cancel = ''; unapply.className = ui.button; unapply.textContent = '取消应用'; unapply.setAttribute('aria-label', `取消 ${actionLabel}`); unapply.disabled = busy
            unapply.addEventListener('click', () => void run(() => execute(async () => {
              const done = busyButton(unapply), pending = appendPending(`${actionLabel}：正在核对…`)
              status.textContent = ''
              let executed = 0, unconfirmed = false, cancellationFailure: string | undefined
              try {
                await withWriteLock(async () => {
                  try {
                    if (!await readyForMcp(currentLocal, resource, link, { signal: prompts.signal, refresh: refreshAfterOperation })) { pending.remove(); return }
                    const result = await unapplyApplication(resource.id, link.target, link.nativeId, revisionChain, undefined, interaction.capture(), { mcpBindingId: link.mcpBinding?.id,
                      onExecute: () => { executed++; pending.lastChild!.textContent = `${actionLabel}：正在取消…` },
                      onUnknownBinding: () => { unconfirmed = true },
                    })
                    if (!result) {
                      if (executed > 0) pending.replaceWith(appendResult(`${actionLabel}：已取消本次操作`, true))
                      else pending.remove()
                      return
                    }
                    dismissActiveToast?.()
                    invalidateApplicationView(resource.id)
                    const outcome = describeUnapplyResult(result); status.textContent = outcome; pending.replaceWith(appendResult(`${actionLabel}：${outcome}`, true))
                  } catch (error) {
                    const reason = failureMessage(error)
                    status.textContent = reason; pending.replaceWith(appendResult(`${actionLabel}：${reason}`, false))
                    cancellationFailure = `${actionLabel}：${reason}`
                    if (error instanceof ResourceResultUnconfirmed) unconfirmed = true
                  }
                })
              } finally {
                done()
              }
              await finishAfterWrite({ attempted: executed > 0, unconfirmed, failureMessage: cancellationFailure, errorTitle: '取消应用失败' })
            })), { signal })
            linkRow.append(text, unapply); card.append(linkRow)
          }
        }
        return card
      }))
      refreshActions(); refreshBulk()
    }
    const loadTargets = async (opening = false): Promise<boolean> => {
      const generation = ++refreshGeneration
      freshTargets = false; refreshActions(); refreshBulk(); targetsPending.hidden = false; retryRefresh.hidden = true; status.className = ui.note; status.textContent = ''
      try {
        if (opening && dialog.openingRead) {
          const latest = await dialog.openingRead
          if (signal.aborted || (closed && !sync)) return false
          if (latest?.catalog.resources.some(item => item.id === resource.id)) {
            if (!syncResourceFromState(latest)) return false
            updateSummary()
          }
        }
        const view = await queryApplicationView(resource.id, true)
        if (generation !== refreshGeneration) return false
        if (!matchesOpenedResource(view.resourceRevision)) return false
        lastView = view; revisionChain = view.catalogRevision; freshTargets = view.eligibility.allowed
        lastTargets = view.targets; syncCheckedWithTargets()
        renderTargets(view.targets); renderInputs(); refreshActions(); refreshBulk(); status.textContent = view.eligibility.allowed ? '' : view.eligibility.reason; return view.eligibility.allowed
      } catch (error) {
        if (generation === refreshGeneration) { retryRefresh.hidden = false; status.textContent = failureMessage(error) }
        return false
      } finally { if (generation === refreshGeneration) targetsPending.hidden = true }
    }
    body.append(heading, summary, directoryRow, ...(apiKeyNotice.textContent ? [apiKeyNotice] : []), ...(contentWarning.textContent ? [contentWarning] : []), targetsHead, targetList, inputsHead, inputsBox, status, resultsHead, resultsBox)
    actions.style.cssText = 'margin:0;padding-top:var(--ui-space-2);border-top:1px solid var(--ui-color-divider);flex-wrap:wrap'
    panel.append(body, actions)
    clearResults()
    overlay.append(panel); unmountOverlay = mountResourceOverlay(overlay, signal); cancelBtn.focus()
    renderInputs()
    const open = async () => {
      const cached = applicationViews.get(resource.id)
      if (cached) { lastView = cached; renderTargets(cached.targets) }
      if (!sync) {
        await loadTargets(true)
        return
      }
      let syncAttempt: ApplyAttempt | undefined
      await withWriteLock(async () => {
        if (!await loadTargets(true)) {
          if (closed && status.textContent) void message('error', '同步失败', status.textContent)
          return
        }
        const relation = lastView!.relations.find(item => item.target === sync.target && item.nativeId === sync.nativeId && item.mcpBinding?.id === sync.mcpBindingId)
        const target = lastTargets.find(item => item.target === sync.target)
        const row = target?.rows.find(item => item.rowId === relation?.rowId)
        if (!target || !relation || !row) {
          const reason = relation?.syncDisabledReason ?? '原应用已不存在或目标不可用，请重新读取后核对'
          status.textContent = reason
          if (closed) void message('error', '无法同步', reason)
          return
        }
        if (row.action !== 'sync') {
          const reason = row.relationState === 'current' ? '此应用已是当前修订' : row.disabledReason ?? '此应用当前不可同步'
          status.textContent = reason
          if (closed) void message('info', '无需同步', reason)
          return
        }
        const selection = selectionOf(target, row)
        const rowButton = closed ? undefined : [...targetList.querySelectorAll<HTMLButtonElement>('[data-row-id]')].find(el => el.dataset.rowId === row.rowId)
        setBusy(true)
        try {
          touch()
          syncAttempt = await applyOne(selection, rowButton)
        } finally {
          setBusy(false)
        }
      })
      if (syncAttempt) {
        await execute(() => finishAfterWrite({ attempted: syncAttempt!.attempted, unconfirmed: syncAttempt!.outcome === 'unconfirmed', failureMessage: syncAttempt!.outcome === 'failed' || syncAttempt!.outcome === 'unconfirmed' ? syncAttempt!.message : undefined }))
      }
    }
    void run(() => track(open))
  })
  const restoreHistoryDialog = (records: RestoreHistoryRow[]): Promise<RestoreHistoryRow[] | null> => new Promise(resolve => {
    const dialogSignal = interaction.capture().signal
    const overlay = doc.createElement('div'); overlay.className = `${ui.dialog} resource-dialog`; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true')
    const form = doc.createElement('form'); form.className = ui.dialogCard; form.style.width = 'min(600px, 92vw)'; form.style.maxHeight = '85vh'; form.style.overflowY = 'auto'
    const heading = doc.createElement('h3'); heading.textContent = '恢复历史获取'
    const intro = doc.createElement('p'); intro.className = ui.note; intro.textContent = '勾选需要恢复的条目，确认后按获取时点的版本重新下载到本机资源库；企业市场条目需先在资源广场完成市场登录。'
    const list = doc.createElement('div'); list.style.display = 'grid'; list.style.gap = 'var(--ui-space-1)'
    const checks = records.map(view => {
      const record = view.record
      const row = doc.createElement('label'); row.style.display = 'flex'; row.style.alignItems = 'center'; row.style.gap = 'var(--ui-space-2)'
      const box = doc.createElement('input'); box.type = 'checkbox'; box.checked = view.restore.enabled; box.disabled = !view.restore.enabled
      const text = doc.createElement('span'); text.textContent = `${record.name}@${record.version}（${labels[record.category] ?? record.category}${record.kind === 'market' ? ' · 企业市场' : record.kind === 'published' ? ' · 我发布的' : ''}）`
      const reason = doc.createElement('span'); reason.className = ui.note; if (!view.restore.enabled) reason.style.color = 'var(--ui-color-danger)'; reason.textContent = view.restore.reason
      row.append(box, text, reason); return { row, box }
    })
    list.append(...checks.map(item => item.row))
    const actions = doc.createElement('div'); actions.className = ui.actions
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = ui.button; cancel.textContent = '取消'
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = ui.buttonPrimary; submit.textContent = '恢复选中项'
    let unmountOverlay = () => { overlay.remove() }
    const close = (value: RestoreHistoryRow[] | null) => { dialogSignal.removeEventListener('abort', onAbort); unmountOverlay(); resolve(value) }
    const onAbort = () => close(null)
    dialogSignal.addEventListener('abort', onAbort, { once: true })
    cancel.addEventListener('click', () => close(null), { signal })
    form.addEventListener('submit', event => { event.preventDefault(); close(records.filter((record, index) => checks[index].box.checked)) }, { once: true })
    actions.append(cancel, submit); form.append(heading, intro, list, actions); overlay.append(form); unmountOverlay = mountResourceOverlay(overlay, dialogSignal); submit.focus()
  })
  let restoreCheck: { state: 'idle' | 'loading' | 'ready' | 'signed-out' | 'failed'; records: RestoreHistoryRow[]; error?: string; offline?: boolean } = { state: 'idle', records: [] }
  const restoreFlow = async () => {
    const scope = interaction.account()
    const records = restoreCheck.state === 'ready' ? restoreCheck.records : checkedRestoreHistoryPage(await call({action:'acquisition.list',view:'restore'},accountOptions(scope))).rows
    if (!records.length) { void message('info','恢复历史获取','账号暂无获取记录。'); return }
    scope.check()
    const selected = await restoreHistoryDialog(records)
    if (!selected?.length) return
    const lines: string[] = []
    let failed = false, stopped = false
    for (const view of selected) {
      const label = `${view.record.name}@${view.record.version}`
      if (stopped) { lines.push(`— ${label}：未执行`); continue }
      if (!scope.current()) return
      try {
        const result = await acquire({action:'acquisition.restore',key:view.key,expectedAcquisitionRevision:view.acquisitionRevision},scope)
        if (result.state === 'ok') lines.push(`✓ ${label}${warningNote(result.warnings)}`)
        else if (result.state === 'cancelled') lines.push(`— ${label}：已取消`)
        else if (result.state === 'failed') { failed = true; lines.push(`✗ ${label}：${result.message}`) }
        else { failed = true; stopped = true; lines.push(`⚠ ${label}：${acquisitionFailure(result)}`) }
      } catch (error) { failed = true; stopped = true; lines.push(`⚠ ${label}：${reasonOf(error)}；结果未确认，后续项未执行`) }
    }
    if (!scope.current()) return
    restoreCheck = {state:'idle',records:[]}
    let refreshError: unknown
    try { await drawLocal() } catch (error) { refreshError = error }
    if (!scope.current()) return
    if (refreshError) { void message('info','恢复结果，刷新失败',`${lines.join('\n')}\n页面刷新失败：${reasonOf(refreshError)}`,async () => { await drawLocal() }); return }
    void message(failed ? 'error' : 'info','恢复结果',lines.join('\n'))
  }
  const restoreCardContent = async (card: LocalResourcePage['cards'][string], scope: ReturnType<typeof interaction.account>) => {
    const { subscription, recovery } = card
    if (!recovery) throw new Error('本机内容没有可恢复的来源')
    if (subscription) {
      const result = await subscribeMarket(subscription.remoteId, subscription.source === 'skill-market' ? 'skill' : 'mcp', { ...(subscription.skillId ? { skillId: subscription.skillId } : {}), ...(subscription.publisherId ? { publisherId: subscription.publisherId } : {}), version: recovery.version, restoreTarget: recovery.target }, scope)
      return result.ok ? result.warnings : undefined
    }
    const obtained = await resolveObtain(recovery.publicationId, recovery.version, undefined, scope, recovery.target)
    return obtained.done ? obtained.warnings : undefined
  }
  const ensureResourceContent = async (page: LocalResourcePage, resource: LocalResourcePage['catalog']['resources'][number], onRestore?: () => void): Promise<boolean> => {
    const card = page.cards[resource.id]
    const { missing } = card
    const repairVersion = card.recovery?.version
    if (resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle') {
      const check = interaction.capture()
      const state = checkedLocalContentCheck(await call({ action: 'local.content-check', localId: resource.id }), resource.id)
      check.check()
      if (state.resourceRevision !== resource.revision) throw new Error('资源内容已变化，请刷新后重试')
      if (!state.problem) return true
      if (!repairVersion) throw new Error('程序原件缺失或损坏，请重新上传对应程序。' + state.problem)
      if (!await confirmAction({ title: '修复程序原件', message: `将从 v${repairVersion} 补回原件，保留当前参数、应用关系和运行目录。`, detail: state.problem, signal: check.signal })) return false
      check.check()
    } else if (!missing) return true
    if (!repairVersion) { await message('error', '本机内容缺失', '该资源的本机内容缺失，且没有可重新获取的来源（本地创建且未发布的资源、本地副本无法自动恢复）。'); return false }
    onRestore?.()
    const scope = interaction.account()
    scope.check()
    const warnings = await restoreCardContent(card, scope)
    if (!warnings) return false
    scope.check()
    if (warnings.length) await message('info', '本机内容已恢复', warnings.join('\n'))
    return scope.current()
  }
  const installationUsers = (item: McpInstallationView) => [...new Set(item.agents.map(id => adapterLabels[id] ?? id))].join('、')
  const changeInstallation = async (item: McpInstallationView, operation: 'reinstall' | 'cleanup', problem?: string) => {
    let changed = false
    const scope = interaction.capture()
    const options = scope.identity ? { identity: scope.identity } : undefined
    await interaction.busy(applicationKey(item.resourceId), async () => {
      if (operation === 'cleanup') {
        let previous: { name: string; directory: string; deletionNotice: string; message: string } | undefined
        for (;;) {
          const plan = await call<{ key: string; name: string; directory: string; deletionNotice: string }>({ action: 'local.mcp.cleanup-plan', installationId: item.id }, options)
          scope.check()
          const retry = previous && previous.name === plan.name && previous.directory === plan.directory && previous.deletionNotice === plan.deletionNotice
            ? previous.message : undefined
          if (!await confirmAction({
            title: retry ? '暂时无法删除程序文件' : '删除程序文件',
            message: plan.name,
            ...(retry ? { warning: retry, expandableDetail: plan.directory + '\n如果仍然无法删除，请检查目录的删除权限。' }
              : { detail: plan.directory, warning: plan.deletionNotice }),
            confirmText: retry ? '重新删除' : '永久删除', cancelText: retry ? '稍后处理' : '取消', danger: true, signal: scope.signal,
          })) return
          scope.check()
          let result
          try {
            result = await call<{ cleaned: boolean; state?: string; message?: string }>({ action: 'local.mcp.cleanup', installationId: item.id, expectedKey: plan.key }, options)
          } catch (error) {
            scope.check()
            await message('error', '程序文件清理未完成', failureMessage(error))
            scope.check()
            await drawLocal()
            changed = true
            return
          }
          scope.check()
          if (result?.cleaned === true) break
          if (result?.state !== 'busy' || !result.message) throw new Error('程序删除结果未确认，请刷新后查看')
          previous = { ...plan, message: result.message }
        }
      } else {
        const detail = async () => {
          const page = checkedLocalResourcePage(await call<unknown>({ action: 'local.detail', localId: item.resourceId }, options))
          scope.check()
          const installation = page.mcpInstallations?.find(row => row.id === item.id && row.resourceId === item.resourceId)
          const resource = page.catalog.resources.find(row => row.id === item.resourceId)
          if (!installation?.canReinstall || resource?.mcpProgram?.installationId !== item.id || !page.catalog.revision) throw new Error('当前安装已变化或有待核对的操作，请刷新后重试')
          return { page, resource, installation }
        }
        const before = await detail()
        const users = installationUsers(before.installation)
        const notice = [problem, '将用「' + before.resource.name + '」的原件创建新运行目录。',
          users && users + ' 仍使用原目录，需同步后才会切换。'].filter(Boolean).join('\n')
        if (!await confirmAction({ title: problem ? 'MCP 程序文件异常' : '重新安装 MCP 程序', message: notice, warning: '原目录会保留，其中的修改和运行数据不会迁移。', detail: item.directory, signal: scope.signal })) return
        scope.check()
        let restored = false
        if (!await ensureResourceContent(before.page, before.resource, () => { restored = true })) return
        scope.check()
        const current = restored ? await detail() : before
        if (current.resource.revision !== before.resource.revision || installationUsers(current.installation) !== users) throw new Error('资源或使用情况已更新，请重新确认安装')
        await call({ action: 'local.mcp.reinstall', localId: item.resourceId, expectedRevision: current.page.catalog.revision, expectedInstallationId: item.id }, options)
        invalidateApplicationView(item.resourceId)
      }
      changed = true
      const fact = operation === 'cleanup' ? '程序文件已删除' : '已重新安装，已有连接需同步后才会切换'
      if (await completed(scope, fact, drawLocal)) void message('success', '操作成功', fact)
    })
    return changed
  }
  const openProgramManager = async () => {
    const scope = interaction.capture()
    await manageMcpPrograms(doc, {
      signal: AbortSignal.any([scope.signal, localDialogSignal()]),
      items: () => localLibrary?.mcpInstallations ?? [], users: installationUsers,
      dates: () => call({ action: 'local.mcp.installation-dates' }, scope.identity ? { identity: scope.identity } : undefined),
      run: work => run(work, scope), change: changeInstallation,
    })
  }
  const ensureForAction = async (page: LocalResourcePage, resource: LocalResourcePage['catalog']['resources'][number], applying = false) => {
    const installation = resource.mcpProgram && page.mcpInstallations?.find(item => item.id === resource.mcpProgram!.installationId)
    if (!applying || !installation) return ensureResourceContent(page, resource)
    const scope = interaction.capture()
    const result = await call<{ state: 'ready' } | { state: 'invalid'; problem: string }>({
      action: 'local.mcp.check-runtime', localId: resource.id, expectedInstallationId: installation.id,
    }, scope.identity ? { identity: scope.identity } : undefined)
    scope.check()
    if (result.state === 'ready') return true
    if (result.state !== 'invalid' || !result.problem) throw new Error('无法确认 MCP 安装状态，请刷新后重试')
    if (!installation.canReinstall) throw new Error(result.problem + ' 请先核对待处理的安装操作。')
    await changeInstallation(installation, 'reinstall', result.problem)
    return false
  }
  const refreshCards = new Map<string, () => void>()
  const pendingUnapplies = new Map<string, { button: HTMLButtonElement }>()
  const renderLocal = () => {
    if (!localLibrary) return
    refreshCards.clear()
    clearHints()
    const local = localLibrary
    const countEl = container.querySelector<HTMLElement>('[data-local-count]')
    if (countEl) countEl.textContent = local.pagination.total > 0 ? String(local.pagination.total) : ''
    const liveIds = new Set(local.catalog.resources.map(item => item.id))
    for (const id of expandedModelParams) if (!liveIds.has(id)) expandedModelParams.delete(id)
    const resources = local.catalog.resources
    const sections: HTMLElement[] = []
    if (local.skillRemovalIssues?.length) {
      const section = doc.createElement('article'); section.className = ui.section
      const title = doc.createElement('h3'); title.textContent = '来源 Skill 关联需要核对'; section.append(title)
      for (const issue of local.skillRemovalIssues) { const note = doc.createElement('p'); note.textContent = issue; section.append(note) }
      sections.push(section)
    }
    if (local.mcpMaintenance?.length) {
      const section = doc.createElement('article'); section.className = ui.section
      const title = doc.createElement('h3'); title.textContent = 'MCP 文件维护受阻'; section.append(title)
      for (const issue of local.mcpMaintenance) { const note = doc.createElement('p'); note.textContent = issue; section.append(note) }
      sections.push(section)
    }
    if (local.pendingPublications?.length) {
      const section = doc.createElement('article'); section.className = ui.section
      const title = doc.createElement('h3'); title.textContent = 'MCP 发布待办'; section.append(title)
      for (const item of local.pendingPublications) {
        const row = doc.createElement('div'); row.className = ui.actions
        const unknown = item.phase === 'creating' || item.phase === 'submitting'
        const note = doc.createElement('span')
        note.textContent = `${item.name} · v${item.version} · ${unknown ? '发布结果待核对' : '线上已发布'}`
        const recover = async (end: boolean) => {
          const scope = interaction.account()
          if (end && !await confirmAction({ title: '结束本机补建', message: '已有卡片和线上版本会保留。结束后不能再通过此待办补建。', danger: true, signal: scope.signal })) return
          scope.check()
          const result = await call<{ message: string }>({ action: end ? 'publish.end-recovery' : 'publish.reconcile', operationId: item.operationId, ...(end ? { confirmEnd: true } : {}) }, accountOptions(scope))
          scope.check()
          await drawLocal()
          await message('info', '发布核对', result.message)
        }
        const label = unknown ? '核对发布结果' : item.phase === 'linked' ? '核对账号历史' : item.needsCopy && !item.hasCard ? '补建维护副本' : '补全发布关联'
        row.append(note, button(label, () => recover(false)), button('结束本机补建', () => recover(true)))
        section.append(row)
      }
      sections.push(section)
    }

    managePrograms.hidden = !local.mcpInstallations?.length
    if (!local.summary.hasAcquiredOrPublished) {
      if (restoreCheck.state === 'ready' && restoreCheck.records.length) {
        const section = doc.createElement('article'); section.className = `${ui.section} resource-restore-card`
        const titleRow = doc.createElement('div'); titleRow.className = 'resource-restore-title'
        const head = doc.createElement('h3'); head.textContent = '恢复历史获取'
        const hint = doc.createElement('span'); hint.style.fontSize = 'var(--ui-font-size-caption)'; hint.style.color = 'var(--ui-color-text-secondary)'
        const root = hintRoot(hint)
        root.render(createElement(Tooltip, { title: '本机没有已获取的资源；可从账号获取记录恢复历史获取的内容（按获取时点的版本恢复）。', trigger: ['hover', 'focus'], color: 'var(--ui-color-surface)', styles: { container: { color: 'var(--ui-color-text)', border: '1px solid var(--ui-color-border)' } } }, createElement('span', { tabIndex: 0, role: 'img', 'aria-label': '恢复历史获取说明', style: { cursor: 'default' } }, 'ⓘ')))
        titleRow.append(head, hint)
        const row = doc.createElement('div'); row.className = ui.actions
        row.append(button('恢复历史获取', restoreFlow, remoteKey('restore', 'account-history')))
        section.append(titleRow, row)
        sections.push(section)
      } else if (restoreCheck.state === 'failed') {
        const section = doc.createElement('article'); section.className = ui.section
        const head = doc.createElement('h3'); head.textContent = '账号获取记录'
        const isOffline = restoreCheck.offline === true
        const intro = doc.createElement('p'); intro.className = ui.note
        if (isOffline) {
          intro.style.color = 'var(--ui-color-warning)'
          intro.textContent = '云端服务暂不可达，暂无法检查可恢复的历史记录。'
          if (restoreCheck.error) intro.title = restoreCheck.error
        } else {
          intro.style.color = 'var(--ui-color-danger)'
          intro.textContent = `无法查询账号获取记录：${restoreCheck.error}`
        }
        const row = doc.createElement('div'); row.className = ui.actions
        row.append(button('重试', checkRestore))
        section.append(head, intro, row)
        sections.push(section)
      }
    }
    const renderCard = (resource: typeof resources[number]) => {
      const lifetime = new AbortController()
      const hints = AbortSignal.any([syncHints.signal, lifetime.signal])
      const card = local.cards[resource.id]
      const { origin, subscription, publication: publishedLink, missing } = card
      const provenance = resource.provenance
      const provenanceTool = card.sourceAdapter === undefined ? undefined : (adapterLabels[card.sourceAdapter] ?? card.sourceAdapter)
      const section = doc.createElement('article'); section.className = `${ui.section} arc-local-row`
      section.dataset.localId = resource.id
      const sourceBadge = doc.createElement('span')
      sourceBadge.className = card.sourceError ? 'resource-badge resource-badge-error' : card.source === 'market' || card.source === 'square' ? 'resource-badge resource-badge-ok' : 'resource-badge resource-badge-mute'
      if (card.skillSource) {
        const { origin } = card.skillSource
        sourceBadge.textContent = origin.kind === 'agent' ? '来自 ' + origin.label : origin.kind === 'shared' ? '来自用户共享目录'
          : origin.kind === 'project' ? '来自项目' : origin.kind === 'custom' ? '来自自定义目录' : provenanceTool ? '来自 ' + provenanceTool : '本地来源'
      } else {
        sourceBadge.textContent = ({ market: '市场订阅', square: '广场获取', copy: '本地副本', collected: card.sourceError ?? (provenanceTool ? '来自 ' + provenanceTool : '本地来源'), local: '本机创建' })[card.source]
      }
      const nameCol = doc.createElement('div'); nameCol.className = 'arc-row-name'
      const nameText = doc.createElement('div'); nameText.className = 'arc-row-name-text'
      const nameLine = doc.createElement('div'); nameLine.className = 'arc-row-name-line'
      const name = doc.createElement('h3'); name.textContent = resource.name; name.title = resource.name
      nameLine.append(name)
      {
        const siblings = local.summary.names.filter(item => item.id !== resource.id && item.category === resource.category && item.name === resource.name)
        if (siblings.length) {
          const originText = resource.category !== 'skill' ? '存在同名资源' : '存在同名 Skill；应用时如共享目录已有安装，将询问是否覆盖'
          const hint = doc.createElement('span'); hint.style.fontSize = 'var(--ui-font-size-caption)'; hint.style.color = 'var(--ui-color-text-secondary)'
          const root = hintRoot(hint, hints)
          root.render(createElement(Tooltip, { title: originText, trigger: ['hover', 'focus'], color: 'var(--ui-color-surface)', styles: { container: { color: 'var(--ui-color-text)', border: '1px solid var(--ui-color-border)' } } }, createElement('span', { tabIndex: 0, role: 'img', 'aria-label': '同名资源提示', style: { cursor: 'default' } }, 'ⓘ')))
          nameLine.append(hint)
        }
      }
      const meta = doc.createElement('p'); meta.className = `${ui.note} arc-row-sub`
      const links = local.catalog.applications.filter(item => item.resourceId === resource.id)
      const publicationOwner = (id: string) => publicationOwnerLabels.get(id) ?? '归属名称待解析'
      const ownerTag = (publicationId: string) => { const label = publicationOwner(publicationId); return label ? `${label} · ` : '' }
      const versionLabel = subscription ? `市场 ${subscription.remoteVersion}` : origin ? `广场获取 · ${ownerTag(origin.publicationId)}v${origin.version}` : publishedLink ? publicationOwner(publishedLink.publicationId) : ''
      const provenanceTargetName = provenance !== undefined ? (applicationViews.get(resource.id)?.targets.find(t => t.target === provenance.target)?.name) : undefined
      const formatLabel = resource.toolType ?? (resource.payload.kind === 'mcp' && resource.payload.distribution ? resource.payload.distribution.type === 'bundle' ? resource.payload.distribution.format.toUpperCase() : resource.payload.distribution.type : '')
      meta.textContent = [formatLabel, versionLabel, !card.sourceError && provenance !== undefined ? `由 ${provenanceTargetName ?? provenanceTool} 发现` : card.applicationCount > 0 ? `已应用 ${card.applicationCount} 个目标` : ''].filter(Boolean).join(' · ')
      const repairVersion = card.recovery?.version
      const repairVersionAvailable = repairVersion !== undefined
      if (card.sourceUnavailable) {
        const badge = doc.createElement('strong')
        badge.textContent = card.sourceUnavailable === 'redirected' ? '来源目录已改指' : '来源目录不存在'
        badge.style.color = 'var(--ui-color-danger)'
        meta.append(meta.textContent ? ' · ' : '', badge)
      } else if (missing) {
        const badge = doc.createElement('strong'); badge.textContent = '内容缺失'; badge.style.color = 'var(--ui-color-danger)'; meta.append(meta.textContent ? ' · ' : '', badge)
        if (repairVersionAvailable) {
          const repair = button('重新下载', async () => {
            const scope = interaction.account()
            scope.check()
            const warnings = await restoreCardContent(card, scope)
            if (!warnings) return
            const fact = `「${resource.name}」本机内容已恢复`
            if (await completed(scope, fact, drawLocal, warnings)) void message(warnings.length ? 'info' : 'success', '重新下载', fact + warningNote(warnings))
          }, remoteKey('repair', resource.id))
          repair.setAttribute('aria-label', `重新下载 ${resource.name}`)
          meta.append(' ', repair)
        }
      }
      if (card.skillSource || resource.description?.trim()) {
        const info = doc.createElement('span')
        const source = card.skillSource?.origin
        const distinguish = source?.kind === 'project' && resources.some(item => {
          const other = local.cards[item.id].skillSource?.origin
          return other?.kind === 'project' && other.projectName === source.projectName && other.worktree !== source.worktree
        })
        const root = hintRoot(info, hints)
        root.render(createElement(ResourceUiProvider, { container, appearance: context.appearance },
          createElement(LocalResourceInfo, {
            source: card.skillSource, distinguish, description: resource.description?.trim(),
            expanded: expandedDescriptions.has(resource.id),
            onExpand: open => {
              if (open) expandedDescriptions.add(resource.id)
              else expandedDescriptions.delete(resource.id)
            },
          })))
        meta.append(info)
      }
      nameText.append(nameLine, meta)
      nameCol.append(categoryIconTile(doc, resource.category, 'arc-cat-tile'), nameText)
      const typePill = doc.createElement('span'); typePill.className = 'arc-type-pill'; typePill.textContent = labels[resource.category] ?? resource.category
      const versionCol = doc.createElement('span'); versionCol.className = 'arc-ver-mono'
      const verText = publishedLink ? `v${publishedLink.version}` : origin ? `v${origin.version}` : subscription ? `v${subscription.remoteVersion}` : '—'
      versionCol.textContent = verText
      if (publishedLink) versionCol.title = `发布记录 v${publishedLink.version}`
      const targetView = applicationViews.get(resource.id)
      const targetsOf = targetView?.targets ?? []
      const statusTable = links.length ? (() => {
        const wrapper = doc.createElement('div'); wrapper.className = 'arc-row-extra arc-apps-wrap'
        const targetsReady = applicationViews.has(resource.id)
        const eligibility = local.applicationView.resources[resource.id]
        const targetError = targetErrors.get(resource.id) ?? (eligibility?.allowed === false ? eligibility.reason : undefined)
        const checkingSkill = resource.payload.kind === 'skill' && !targetsReady && !targetError
        if (localReconciling || !targetsReady || targetError) {
          const note = doc.createElement('p'); note.className = ui.note; note.style.margin = '0'
          if (localReconciling) { note.textContent = '正在更新状态…' }
          else if (targetError) { note.style.color = 'var(--ui-color-danger)'; note.textContent = eligibility?.allowed === false ? eligibility.reason : `目标实例解析失败：${targetError}（重新进入本页可重试）` }
          else note.textContent = resource.category === 'skill' ? '正在核对本机安装…' : '正在解析目标实例…'
          wrapper.append(note)
        }
        const resourceVersion = card.recordedVersion ?? null
        const table = doc.createElement('table'); table.className = 'arc-apps'
        const columns = doc.createElement('colgroup')
        for (const width of ['32%', '16%', '24%', '28%']) { const column = doc.createElement('col'); column.style.width = width; columns.append(column) }
        table.append(columns)
        const headRow = doc.createElement('tr')
        for (const label of [resource.payload.kind === 'skill' ? '可发现的 Agent' : '应用目标', '应用版本', '状态', '']) { const th = doc.createElement('th'); th.textContent = label; headRow.append(th) }
        const head = doc.createElement('thead'); head.append(headRow); table.append(head)
        const body = doc.createElement('tbody')
        for (const link of links) {
          const entry = targetsOf.find(t => t.target === link.target)
          const linkKey = configurationApplicationKey(link)
          const relation = targetView?.relations.find(item => item.key === linkKey)
          const versionLabel = card.applicationVersions[linkKey]

          const state = local.applicationView.applications[linkKey]
          if (state !== 'current' && state !== 'outdated') throw new Error('应用修订状态缺失，请检查插件版本')
          const pending = state === 'outdated'
          const tr = doc.createElement('tr')
          const targetCell = doc.createElement('td')
          const shared = relation?.sharedInstallation
          if (resource.payload.kind === 'skill' && link.target === USER_SHARED_SKILLS_TARGET) {
            targetCell.textContent = skillDiscovery?.agents.length ? skillDiscovery.agents.map(agent => agent.name).join(' / ')
              : skillDiscoveryError || skillDiscovery?.failures.length ? 'Agent 检测未完成' : skillDiscovery ? '未检测到支持共享目录的 Agent' : '正在检测本机 Agent'
            const tip = doc.createElement('span')
            targetCell.append(' ', tip)
            const root = hintRoot(tip, hints)
            const location = !shared ? `当前共享目录：${skillDiscovery?.directory ?? '目录信息查询未完成'}。此条应用的安装位置尚未核实。`
              : shared.state === 'legacy-address' ? `当前共享目录：${shared.directory}。${shared.message ?? ''}` : `安装目录：${shared.directory}。`
            const diagnostics = skillDiscoveryError ?? skillDiscovery?.failures.map(failure => `${failure.name} 检测失败：${failure.message}`).join('；') ?? ''
            root.render(createElement(Tooltip, { trigger: ['hover', 'focus'], title: `${location}支持用户共享 Skill 目录的 Agent 可发现此资源，实际加载受各 Agent 设置控制。${diagnostics}` }, createElement('span', { tabIndex: 0, 'aria-label': 'Skill 安装位置与发现说明' }, 'ⓘ')))
          } else {
            const legacyTarget = formatApplicationTarget(link.target)
            const relationLabel = relation?.label && relation.label !== '未解析目标' ? relation.label : ''
            targetCell.textContent = entry ? applicationTargetLabel(entry, entry.rows.find(row => row.rowId === relation?.rowId))
              : targetError ? '目标不可用'
                : legacyTarget ? `${legacyTarget}${relationLabel ? ` · ${relationLabel}` : ''}`
                  : targetsReady ? '未解析目标' : '正在解析…'
            if (link.mcpTargetIdentity && links.some(other => other !== link && other.target === link.target && other.nativeId === link.nativeId)) {
              const directory = doc.createElement('small'); directory.className = ui.note; directory.style.display = 'block'; directory.style.overflowWrap = 'anywhere'; directory.textContent = link.mcpTargetIdentity.root
              targetCell.append(directory)
            }
          }
          const versionCell = doc.createElement('td')
          if (versionLabel === '—') versionCell.textContent = '—'
          else { const code = doc.createElement('code'); code.textContent = `v${versionLabel}`; versionCell.append(code) }
          const statusCell = doc.createElement('td')
          const stateBadge = doc.createElement('span'); stateBadge.className = `arc-status ${pending ? 'warn' : 'ok'}`
          stateBadge.textContent = pending ? '待同步' : '最新'
          if (pending && resourceVersion && resourceVersion !== versionLabel) stateBadge.title = `资源已到 v${resourceVersion}`
          if (resource.payload.kind === 'skill' && !shared && (link.target === USER_SHARED_SKILLS_TARGET || (!pending && (!targetsReady || targetError)))) {
            stateBadge.className = checkingSkill ? 'arc-status loading' : 'arc-status warn'
            stateBadge.textContent = checkingSkill ? '正在核对安装…' : '安装状态未确认'
            if (checkingSkill) { const spin = doc.createElement('span'); spin.className = 'arc-spin'; spin.setAttribute('aria-hidden', 'true'); stateBadge.prepend(spin, ' ') }
          }
          if (resource.payload.kind === 'skill' && shared && shared.state !== 'owned') {
            stateBadge.className = shared.state === 'absent' ? 'arc-status error' : 'arc-status warn'
            stateBadge.textContent = ({ 'local-modified': '存在本地修改', 'foreign-managed': '已被其他来源替换', absent: '安装目录缺失', unmanaged: '安装归属无法确认', unverified: '安装状态未确认', 'legacy-address': '旧应用记录' } as Record<string, string>)[shared.state]
            stateBadge.title = shared.message ?? ''
          }
          statusCell.append(stateBadge)
          if (resource.category === 'mcp') {
            const mcpTip = doc.createElement('span')
            statusCell.append(' ', mcpTip)
            const root = hintRoot(mcpTip, hints)
            root.render(createElement(Tooltip, { trigger: ['hover', 'focus'], title: '新应用的 MCP 原生配置默认启用，同步保留既有开关状态；如需启用或确认加载状态，请前往 Agent 管理查看。', color: 'var(--ui-color-surface)', styles: { container: { color: 'var(--ui-color-text)', border: '1px solid var(--ui-color-border)' } } }, createElement('span', { tabIndex: 0, role: 'img', 'aria-label': 'MCP 启用状态说明', style: { cursor: 'default', color: 'var(--ui-color-text-secondary)' } }, 'ⓘ')))
          }
          const opsCell = doc.createElement('td')
          const ops = doc.createElement('div'); ops.style.display = 'flex'; ops.style.gap = 'var(--ui-space-1)'; ops.style.justifyContent = 'flex-end'; ops.style.flexWrap = 'wrap'
          const syncButton = (pending || shared?.state === 'local-modified') ? (resource.payload.kind === 'skill'
            ? button('同步', async () => { await applyLocalSkill(resource, card.recordedVersion, link.nativeId) }, applicationKey(resource.id))
            : (() => {
              const btn = doc.createElement('button'); btn.type = 'button'; btn.className = ui.buttonPrimary; btn.textContent = '同步'
              interaction.bind(btn, applicationKey(resource.id))
              btn.addEventListener('click', () => void run(async () => {
                if (activeApplyOverlay || interaction.isBusy(applicationKey(resource.id))) return
                if (!await readyForMcp(local, resource, link)) return
                if (resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle' && !await ensureContent(true)) return
                const initialLocal = missing ? checkedLocalResourcePage(await call<unknown>({ action: 'local.detail', localId: resource.id })) : (localLibrary ?? local)
                await applyDialog(resource, initialLocal, { target: link.target, nativeId: link.nativeId, mcpBindingId: link.mcpBinding?.id, appliedVersion: versionLabel })
              }), { signal })
              return btn
            })()) : null
          const unapplyButton = button('取消应用', async trigger => {
            const progress = { button: trigger }
            pendingUnapplies.set(linkKey, progress)
            trigger.textContent = '正在核对…'
            let executed = 0
            const refreshAfterUnapply = () => reconcileLocal({ hintResourceIds: [resource.id], minEpoch: ++localWriteEpoch }).then(() => undefined)
            try {
              if (!await readyForMcp(local, resource, link)) return
              const unapplied = await unapplyApplication(resource.id, link.target, link.nativeId, local.catalog.revision ?? '', undefined, interaction.capture(), { mcpBindingId: link.mcpBinding?.id,
                onExecute: () => { executed++; progress.button.textContent = '正在取消…' },
              })
              if (!unapplied) {
                if (executed > 0) await refreshResourceResult(refreshAfterUnapply, cause => { throw cause })
                return
              }
              invalidateApplicationView(resource.id)
              if (await completed(interaction.capture(), `「${resource.name}」：${describeUnapplyResult(unapplied)}`, refreshAfterUnapply)) void message('info', '取消应用', `「${resource.name}」${entry ? ` · ${entry.name}` : ''}：${describeUnapplyResult(unapplied)}`)
            } catch (error) {
              if (executed > 0) await refreshResourceResult(refreshAfterUnapply, cause => { throw operationError(error, '；刷新状态也失败：' + reasonOf(cause)) })
              throw error
            } finally {
              progress.button.textContent = '取消应用'
              pendingUnapplies.delete(linkKey)
            }
          }, applicationKey(resource.id))
          const progress = pendingUnapplies.get(linkKey)
          if (progress) {
            unapplyButton.textContent = progress.button.textContent
            progress.button = unapplyButton
          }
          unapplyButton.className = ui.buttonDanger
          if (localReconciling) { unapplyButton.disabled = true; unapplyButton.title = '正在更新状态…' }
          if (syncButton) {
            syncButton.className = ui.buttonPrimary
            const reason = localReconciling ? '正在更新状态…'
              : targetError ? (eligibility?.allowed === false ? eligibility.reason : '目标解析失败，请刷新后重试')
              : !targetsReady ? '正在读取目标状态…'
              : relation?.syncDisabledReason ?? (!relation?.rowId ? '未找到可同步的目标，请检查 Agent 配置' : undefined)
            if (reason !== undefined) {
              syncButton.disabled = true
              const hint = doc.createElement('span')
              hint.setAttribute('aria-label', '同步不可用')
              hint.append(syncButton)
              pathTooltip(hint, () => reason, hints)
              ops.append(hint)
            } else ops.append(syncButton)
          }
          ops.append(unapplyButton)
          opsCell.append(ops)
          tr.append(targetCell, versionCell, statusCell, opsCell); body.append(tr)
        }
        table.append(body); wrapper.append(table)
        return wrapper
      })() : null
      const row = doc.createElement('div'); row.className = `${ui.actions} arc-row-ops`
      const pendingAcquisition = local.incompleteAcquisitions?.find(item => item.localId === resource.id)
      if (pendingAcquisition) row.append(button('补全本机关联', async () => {
        const scope = interaction.account()
        const result = await call<{ state: 'unchanged' | 'completed'; warnings?: string[] }>({ action: 'local.mcp.complete-acquisition', localId: resource.id, operationId: pendingAcquisition.operationId }, accountOptions(scope))
        scope.check()
        const fact = result.state === 'unchanged' ? '上次更新未写入，已保留原来源' : '本机获取及订阅关联已补全'
        if (await completed(scope, fact, drawLocal, result.warnings) && result.warnings?.length) await message('info', fact, result.warnings.join('\n'))
      }, applicationKey(resource.id)))
      const ensureContent = (applying = false) => ensureForAction(local, resource, applying)
      if (card.sourceUnavailable && discoveryApi) {
        row.append(button('重新指定目录', async () => { await reviewSource(resource, true) }, applicationKey(resource.id)))
      }
      const currentSkill = resource.payload.kind === 'skill' && targetsOf.some(target => target.target === USER_SHARED_SKILLS_TARGET && target.applied && target.rows.every(item => item.action === 'none'))
      if (card.actions.apply.visible && !currentSkill) {
        const applyEntry = resource.payload.kind === 'skill'
          ? button('应用到本机', async () => { await applyLocalSkill(resource, card.recordedVersion) }, applicationKey(resource.id))
          : (() => {
            const btn = doc.createElement('button'); btn.type = 'button'; btn.textContent = '应用到 Agent'
            interaction.bind(btn, applicationKey(resource.id))
            btn.addEventListener('click', () => void run(async () => {
              if (activeApplyOverlay || interaction.isBusy(applicationKey(resource.id))) return
              if (!await ensureContent(true)) return
              const initialLocal = missing ? checkedLocalResourcePage(await call<unknown>({ action: 'local.detail', localId: resource.id })) : (localLibrary ?? local)
              await applyDialog(resource, initialLocal)
            }), { signal })
            return btn
          })()
        applyEntry.className = `${ui.button} resource-apply-entry`; applyEntry.disabled = !card.actions.apply.enabled; applyEntry.title = card.actions.apply.reason ?? ''; row.append(applyEntry)
      }
      if (card.actions.checkUpdate.visible) {
        const check = button('检查更新', async () => {
          const result = await checkResourceUpdate(resource.id, resource.name)
          if (!result.updated) return
          invalidateApplicationView(resource.id)
          if (await completed(interaction.capture(), `「${resource.name}」已获取来源版本`, drawLocal, result.warnings)) {
            void message('success', '操作成功', result.successDetail)
          }
        }, remoteKey('check-update', resource.id))
        check.className = `${ui.button} resource-apply-entry`
        check.disabled = !card.actions.checkUpdate.enabled; check.title = card.actions.checkUpdate.reason ?? ''; row.append(check)
      }
      const appendAction = (action: typeof card.actions.copy, element: HTMLButtonElement) => {
        if (!action.visible) return
        if (!action.enabled) { element.disabled = true; element.title = action.reason ?? '' }
        row.append(element)
      }
      if (card.actions.copy.visible) appendAction(card.actions.copy, button('另存本地副本', async () => {
        if (!await ensureContent()) return
        const skill = resource.payload.kind === 'skill'
        const taken = local.summary.names.filter(item => item.id !== resource.id).map(item => item.name)
        const hint = resource.payload.kind === 'mcp'
          ? resource.payload.distribution?.type === 'bundle' ? mcpCopyNotice
            : '仅复制连接配置，不复制外部程序。应用时可能需要重新填写参数或凭据。'
          : skill ? '副本为本地独立资源，不继承应用关系。' : '副本保留原配置，不继承应用关系。更改卡片名称不会更改工具中的配置标识。'
        const choice = await copyNameDialog(resource.name.slice(0, skill ? 58 : 154).replace(/-+$/, '') + '-local', taken, hint, skill ? resource : undefined)
        if (!choice) return
        const copy = await copyLocal(resource.id, choice.name, choice.selection)
        if (await completed(interaction.capture(), `副本「${copy.resource.name}」已保存`, drawLocal, copy.warnings) && copy.state === 'partial') await message('info', '部分完成', `副本「${copy.resource.name}」已保存。\n${copy.warnings.join('\n')}`)
      }, `local.copy:${resource.id}`))
      const payload = resource.payload
      const modelParamsView = supportsStructuredModelEditor(resource) && payload.kind === 'native' ? renderModelParametersView(resource.id, payload.content, payload.format) : null
      if (card.actions.edit.visible) row.append(button('编辑', async trigger => {
        const scope = interaction.capture()
        let source: LocalResourcePage | null = localLibrary
        if (backgroundRefresh || localReadFailed) {
          trigger.textContent = '正在读取…'
          try {
            if (backgroundRefresh) {
              await backgroundRefresh
              if (localReadFailed || localLibrary === local) return
              source = localLibrary
            } else {
              source = await call<LocalResourcePage>({ action: 'local.detail', localId: resource.id })
            }
          } finally { trigger.textContent = '编辑' }
          scope.check()
        }
        const latest = source?.catalog.resources.find(item => item.id === resource.id)
        const edit = source?.cards[resource.id]?.actions.edit
        if (!latest || !edit?.visible || !edit.enabled) throw new Error('资源已变化，无法继续编辑，请查看最新列表')
        if (latest.payload.kind === 'mcp') return createMcpFlow(latest)
        if (latest.payload.kind !== 'native') throw new Error('当前资源不支持编辑')
        const data = normalizeModelValues(parseChrysConfiguration(latest.payload.content, modelFormat(latest.payload.format)))
        const text = (key: string) => typeof data?.[key] === 'string' ? data[key] as string : ''
        let savedName = latest.name
        const saved = await modelForm('编辑模型', async model => {
          savedName = checkedModelWrite(await call({ action: 'local.update-model', localId: resource.id, expectedResourceRevision: latest.revision, model }), model.name, resource.id).name
        }, { name: latest.name, provider: text('provider'), modelId: text('model_id'), baseUrl: text('base_url'), apiKey: data.api_key === '***' ? modelApiKeyReference : text('api_key'), description: latest.description ?? '' }, '保存', data)
        if (!saved) return
        if (await completed(interaction.capture(), `「${savedName}」修改已保存`, drawLocal)) void message('success', '操作成功', `「${savedName}」修改已保存。已应用的 Agent 不会自动更新。`)
      }, `local.edit:${resource.id}`))
      const unshareMode = card.removalOperation === 'unshare'
      const removeBtn = button('移除资源', async () => {
        if (!await readyForMcp(local, resource)) return
        const scope = interaction.capture(), snapshot = interaction.snapshot()
        const accountCleanup = scope.identity ? { mode: 'current-account' } : { mode: 'skip', reason: snapshot.status === 'ready' ? '开始移除时未登录 Teams 账号' : snapshot.error ?? '开始移除时账号身份尚未就绪' }
        removeBtn.disabled = true; removeBtn.textContent = unshareMode ? '正在检查来源…' : '正在检查应用…'
        try {
        const removal = await call<ResourceRemovalPlan>({ action: 'local.remove-plan', localId: resource.id }, scope.identity ? { identity: scope.identity } : undefined)
        const mcp: McpRemovalForm | undefined = removal.mcp && { choice: { plan: removal.mcp, deleteIds: removal.mcp.installations.filter(item => !item.blocked).map(item => item.id) }, account: !!removal.mcp.account?.revision, retainsConnections: removal.applications.some(plan => plan.policy.kind === 'record-only' && plan.policy.reason !== 'already-absent') }
        const cleanupChoice = () => mcp ? { mcpRemoval: mcp.choice, accountCleanup: mcp.account ? accountCleanup : { mode: 'skip', reason: '保留账号记录' } } : { accountCleanup }
        scope.check()
        let chain = removal.revision
        let removed: ReturnType<typeof checkedRemovalResult> | undefined
        if (removal.applications.length) {
          const names = removal.applications.map(plan => plan.targetName)
          const consequences = removal.applications.map(plan => ({
            text: describeUnapplyPlan(plan, true),
            warning: !!(plan.unreachable || plan.endHandover || plan.policy.kind === 'remove-entry' && plan.policy.modified ||
              plan.category === 'mcp' && plan.policy.kind === 'record-only' && plan.policy.reason !== 'already-absent'),
          }))
          if (!await removalDialog(removal.resourceName, names, consequences, !removal.hasRecoverableSource, scope.signal, removal.contentModified, mcp)) return

          removeBtn.textContent = '正在移除…'
          let remaining: CascadeUnapplyStep[] = removal.applications.map(plan => ({
            target: plan.target,
            nativeId: plan.nativeId,
            ...(plan.mcpBindingId ? { mcpBindingId: plan.mcpBindingId } : {}),
            ...(plan.policy.kind === 'remove-entry' && plan.policy.modified ? { confirmModified: true } : {}),
            ...(mcp && plan.endHandover ? { confirmHandover: true } : {}),
            ...(mcp && plan.unreachable ? { allowUnreachable: true } : {}),
            expectedPlanKey: plan.key,
          }))
          const maxTurns = removal.applications.length * 4 + 4
          try {
            for (let turn = 0; turn < maxTurns; turn++) {
              scope.check()
              const raw = await call({
                action: 'local.remove-cascade',
                localId: resource.id,
                expectedRevision: chain,
                expectedResourceRevision: removal.resourceRevision,
                expectedContentKey: removal.contentKey,
                applications: remaining,
                ...cleanupChoice(),
              }, scope.identity ? { identity: scope.identity } : undefined)
              let cascade
              try { cascade = checkedRemoveCascadeResult(raw, resource.id) } catch (error) { throw new ResourceResultUnconfirmed(reasonOf(error)) }
              if (cascade.removed) {
                removed = { ...cascade.catalog, ...(cascade.warnings?.length ? { warnings: cascade.warnings } : {}) }
                break
              }
              const retained = (cascade.retained ?? []).map(({ target, nativeId, result }) => {
                const plan = removal.applications.find(item => item.target === target && item.nativeId === nativeId)
                const reason = result.status === 'failed' ? result.message : '目标已变化，请重新预览'
                return [plan?.targetName ?? nativeId, reason, describeUnapplyEffects(result.effects)].filter(Boolean).join(' · ')
              })
              if (cascade.state === 'unapply-blocked') {
                if (mcp) throw new Error([`已解除 ${cascade.unapplied.length} 个关联，目标状态已变化。请重新预览后再移除。`, ...retained, ...(cascade.warnings ?? [])].join('\n'))
                chain = cascade.currentRevision
                remaining = cascade.remaining.map(step => ({ ...step }))
                const blockedResult = cascade.blocked.result
                if (blockedResult.status === 'plan-changed') {
                  const nextPlan = blockedResult.plan
                  const approved = nextPlan.unreachable
                    ? await confirmAction({ title: '目标不可达', message: '仅移除本机应用记录？', warning: 'Agent 中的配置和文件将保留。', detail: nextPlan.unreachable.message, danger: true, signal: scope.signal })
                    : await confirmAction({ ...unapplyConfirmation(nextPlan, true), signal: scope.signal })
                  if (!approved) { void run(drawLocal); return }
                  chain = nextPlan.revision
                  remaining[0] = { target: remaining[0]!.target, nativeId: remaining[0]!.nativeId, expectedPlanKey: nextPlan.key, ...(nextPlan.unreachable ? { allowUnreachable: true } : {}) }
                  continue
                }
                if (blockedResult.status === 'confirmation-required' && blockedResult.reason === 'unreachable') {
                  const nextPlan = blockedResult.plan
                  if (!await confirmAction({ title: '目标不可达', message: '仅移除本机应用记录？', warning: 'Agent 中的配置和文件将保留。', detail: nextPlan.unreachable?.message, danger: true, signal: scope.signal })) { void run(drawLocal); return }
                  chain = nextPlan.revision
                  remaining[0] = { ...remaining[0]!, expectedPlanKey: nextPlan.key, allowUnreachable: true }
                  continue
                }
                if (blockedResult.status === 'confirmation-required' && blockedResult.reason === 'local-modifications') {
                  if (!await confirmAction({ title: '当前内容与安装时不一致。', message: `如要保留修改，请先进入 ${blockedResult.target} 自行保存。`, warning: '继续取消将连同本地修改一起删除。', detail: describeUnapplyEffects(blockedResult.effects), danger: true, signal: scope.signal })) { void run(drawLocal); return }
                  remaining[0] = { ...remaining[0]!, confirmModified: true }
                  continue
                }
                throw new Error('取消状态需要重新确认，请重新读取后再操作')
              }
              const failed = cascade.failed
              const failedPlan = failed && removal.applications.find(plan => plan.target === failed.target && plan.nativeId === failed.nativeId)
              const repeated = failed?.result?.binding === 'retained' && cascade.retained?.some(item =>
                item.target === failed.target && item.nativeId === failed.nativeId)
              const details = [
                ...retained,
                repeated ? '' : [failedPlan?.targetName ?? failed?.nativeId, cascade.error,
                  failed?.result && describeUnapplyEffects(failed.result.effects)].filter(Boolean).join(' · '),
                ...(cascade.warnings ?? []),
                cascade.failed?.result && 'binding' in cascade.failed.result && cascade.failed.result.binding === 'unknown' ? '应用记录结果未确认，请重新读取。' : '',
                cascade.unapplied.length && (mcp
                  ? `已解除 ${cascade.unapplied.length} 个关联。请刷新后核对剩余项目。`
                  : `已取消 ${cascade.unapplied.length} 个应用，本机资源尚未移除。`),
              ].filter(Boolean)
              throw new Error(details.join('\n'))
            }
            if (!removed) throw new Error('取消状态连续变化，请重新读取后再操作')
          } catch (error) { void run(drawLocal); throw error }
        } else {
          if (removal.operation === 'unshare') {
            const source = card.skillSource
            if (!await confirmAction({
              title: `移除「${removal.resourceName}」？`,
              message: source?.origin.kind === 'project' ? '仅从「我的资源」移除，不删除项目文件和链接。' : '仅从「我的资源」移除，不删除原文件和链接。',
              detail: card.publication ? '已发布的版本不会下架，但移除后无法再从这里发布新版本。' : undefined,
              expandableDetail: source && `来源目录\n${source.entryRoot}`,
              confirmText: '移除', danger: true, signal: scope.signal,
            })) return
            removeBtn.textContent = '正在移除…'
          } else if (!await removalDialog(removal.resourceName, [], [], !removal.hasRecoverableSource, scope.signal, removal.contentModified, mcp)) return
          scope.check()
          const result = await call({ action: 'local.remove', ...cleanupChoice(), localId: resource.id, expectedRevision: chain, expectedResourceRevision: removal.resourceRevision, expectedContentKey: removal.contentKey }, scope.identity ? { identity: scope.identity } : undefined)
          try { removed = checkedRemovalResult(result, resource.id) } catch (error) { throw new ResourceResultUnconfirmed(reasonOf(error)) }
        }
        const retained = mcp && mcp.choice.plan.installations.filter(row => !row.blocked && !mcp.choice.deleteIds.includes(row.id)).length
        const warnings = [...new Set(removed.warnings)]
        const feedback = [retained ? '已按你的选择保留 ' + retained + ' 份程序文件和运行数据。' : '', ...warnings.map(row => mcp ? row.split('\n')[0] : row)].filter(Boolean)
        const extra = mcp ? warnings.flatMap(row => row.split('\n').slice(1)).join('\n') : undefined
        restoreCheck = { state: 'idle', records: [] }
        const refreshed = await completed(interaction.capture(), unshareMode ? `「${resource.name}」已从我的资源移除，原文件和链接已保留` : `「${resource.name}」本机资源已移除`, drawLocal, scope.current() ? removed.warnings : undefined)
        if (refreshed && scope.current() && feedback.length) {
          void message(removed.warnings?.length ? 'warning' : 'success', mcp ? 'MCP 已移除' : '移除结果', [...new Set(feedback)].join('\n'), undefined, extra ? { extra } : undefined)
        }
        } finally { removeBtn.disabled = false; removeBtn.textContent = '移除资源' }
      }, applicationKey(resource.id))
      removeBtn.className = ui.buttonDanger
      appendAction(card.actions.remove, removeBtn)
      if (card.actions.publish.visible) appendAction(card.actions.publish, button('发布', async trigger => {
        const scope = interaction.account()
        if (!await ensureContent()) return

        scope.check()
        await runPublication(trigger, await preparePublication({ stage: 'options', localId: resource.id }))
      }, `publish:${resource.id}`))
      if (!links.length && targetErrors.has(resource.id)) {
        const failure = doc.createElement('p'); failure.className = `${ui.note} arc-row-extra`; failure.style.color = 'var(--ui-color-danger)'; failure.style.margin = '0'; failure.textContent = `目标实例解析失败：${targetErrors.get(resource.id)}`
        section.append(failure)
      }
      if (modelParamsView) modelParamsView.classList.add('arc-row-extra')
      const appliedCol = doc.createElement('div')
      if (links.length) {
        const toggleBtn = doc.createElement('button')
        toggleBtn.type = 'button'
        toggleBtn.className = 'arc-applied-tiles'
        toggleBtn.title = `已应用到 ${links.length} 个目标，点击展开或收起详情`
        toggleBtn.setAttribute('aria-expanded', 'true')
        const seenNames: string[] = []
        for (const link of links) {
          const entry = targetsOf.find(t => t.target === link.target)
          const label = entry?.name ?? (link.target === USER_SHARED_SKILLS_TARGET ? (skillDiscovery?.agents[0]?.name ?? 'Shared') : formatApplicationTarget(link.target) || link.target)
          if (seenNames.includes(label)) continue
          seenNames.push(label)
          const tile = doc.createElement('span')
          tile.className = `${ui.monoTile} arc-applied-tile`
          tile.style.setProperty('--ui-tile-tone', uiToneForKey(label))
          tile.title = label
          tile.textContent = uiMonogramFor(label)
          toggleBtn.append(tile)
        }
        toggleBtn.addEventListener('click', () => {
          if (!statusTable) return
          statusTable.hidden = !statusTable.hidden
          toggleBtn.setAttribute('aria-expanded', String(!statusTable.hidden))
        }, { signal: hints })
        appliedCol.append(toggleBtn)
      } else {
        const dash = doc.createElement('span'); dash.className = 'arc-time-cell'; dash.textContent = '—'
        appliedCol.append(dash)
      }
      const updatedCol = doc.createElement('span'); updatedCol.className = 'arc-time-cell'
      const rawUpdated = origin?.acquiredAt
      updatedCol.textContent = rawUpdated && rawUpdated.length >= 10 ? rawUpdated.slice(5, 10).replace('-', '/') : '—'
      if (rawUpdated) updatedCol.title = rawUpdated
      section.prepend(nameCol, typePill, sourceBadge, versionCol, appliedCol, updatedCol, row, ...(modelParamsView ? [modelParamsView] : []), ...(statusTable ? [statusTable] : []))
      refreshCards.set(resource.id, () => {
        const focused = activeTab === 'added' && doc.activeElement === section
        lifetime.abort()
        const replacement = renderCard(resource)
        section.replaceWith(replacement)
        if (focused) focusCard(replacement, highlightUntil - performance.now())
      })
      return section
    }
    const resourceRows = resources.map(renderCard)
    if (resourceRows.length) {
      const tableCard = doc.createElement('div'); tableCard.className = 'arc-table-card'
      const head = doc.createElement('div'); head.className = 'arc-table-head arc-local-head'
      for (const label of ['名称', '类型', '来源', '版本', '应用到', '更新', '']) {
        const col = doc.createElement('span'); col.textContent = label; head.append(col)
      }
      tableCard.append(head, ...resourceRows)
      sections.push(tableCard)
    }
    if (!resources.length) {
      let title: string
      const actions: HTMLElement[] = []
      if (filterState.category || filterState.search) {
        title = '没有符合条件的资源。'
        actions.push(button('清空筛选', async () => { filterState.category = ''; filterState.search = ''; filterSearch.value = ''; drawFilters(); pager.reset(); await drawLocal() }))
      } else {
        title = '还没有资源'
        const add = button('从 Agent 配置添加', addFromAgent, 'resource.add'); add.className = ui.buttonPrimary
        actions.push(add, button('浏览资源广场', browseSquare, 'resource.add'))
      }
      sections.push(resourceEmpty(title, actions))
    }
    results.dataset.empty = String(!resources.length && sections.length === 1)
    const focusedId = activeTab === 'added' && doc.activeElement instanceof HTMLElement && results.contains(doc.activeElement) && doc.activeElement.dataset.localId
    results.replaceChildren(...sections)
    const card = focusedId && findLocalCard(focusedId)
    if (card) focusCard(card, highlightUntil - performance.now())
  }
  const checkRestore = async () => {
    if (restoreCheck.state === 'loading') return
    const ticket = interaction.read('restore')
    const snapshot = interaction.snapshot()
    if (snapshot.status !== 'ready') {
      restoreCheck = snapshot.status === 'pending'
        ? { state: 'loading', records: [] }
        : { state: 'failed', records: [], error: snapshot.error ?? '账号身份不可用', offline: classifyBusinessFailure(snapshot).kind === 'offline' }
      renderLocal(); return
    }
    if (!snapshot.value.identity) { restoreCheck = { state: 'signed-out', records: [] }; renderLocal(); return }
    const retrying = restoreCheck.state === 'failed'
    restoreCheck = { state: 'loading', records: [] }
    if (retrying) renderLocal()
    try {
      const records = checkedRestoreHistoryPage(await call({action:'acquisition.list',view:'restore'}, {identity:snapshot.value.identity})).rows
      if (!ticket.current()) return
      restoreCheck = { state: 'ready', records }
      if (!records.length) return
    } catch (error) {
      if (!ticket.current()) return
      restoreCheck = { state: 'failed', records: [], error: reasonOf(error), offline: classifyBusinessFailure(error).kind === 'offline' }
    }
    await waitForPressEnd(results, ticket.current)
    if (ticket.current()) renderLocal()
  }
  const applicationViews = new Map<string, ResourceApplyView>()
  let skillDiscovery: SharedSkillDiscovery | undefined
  let skillDiscoveryError: string | undefined
  const targetGenerations = new Map<string, number>()
  const targetQueries = new Map<string, Promise<ResourceApplyView>>()
  const targetQueryRevisions = new Map<string, string>()
  let localDrawGeneration = 0, localRefreshPending = 0
  let localWriteEpoch = 0, localReconcileTargetEpoch = 0, localReconciling = false
  const pendingReconcileHints = new Set<string>()
  let localReconcileInFlight: { promise: Promise<LocalResourceListPage | null> } | null = null
  const targetErrors = new Map<string, string>()
  const resourceApplicationSnapshot = (page: LocalResourceListPage, resourceId: string) => {
    const res = page.catalog.resources.find(item => item.id === resourceId)
    const card = page.cards[resourceId]
    const links = page.catalog.applications
      .filter(link => link.resourceId === resourceId)
      .map(link => {
        const key = configurationApplicationKey(link)
        return [key, link.appliedRevision ?? '', card?.applicationVersions?.[key] ?? '', page.applicationView?.applications[key] ?? '']
      })
      .sort((a, b) => a[0].localeCompare(b[0]))
    return JSON.stringify([res?.revision ?? '', card?.recordedVersion ?? '', links])
  }
  const invalidateApplicationView = (localId: string) => {
    targetGenerations.set(localId, (targetGenerations.get(localId) ?? 0) + 1)
    applicationViews.delete(localId); targetErrors.delete(localId); targetQueries.delete(localId); targetQueryRevisions.delete(localId)
  }
  const queryApplicationView = (localId: string, refresh = false): Promise<ResourceApplyView> => {
    const cached = applicationViews.get(localId)
    if (!refresh && cached) return Promise.resolve(cached)
    const pending = targetQueries.get(localId)
    if (pending) return pending
    const scope = interaction.capture(), generation = (targetGenerations.get(localId) ?? 0) + 1
    targetGenerations.set(localId, generation)
    const sourceRevision = localLibrary?.catalog.resources.find(resource => resource.id === localId)?.revision
    if (sourceRevision) targetQueryRevisions.set(localId, sourceRevision)
    const query = call<unknown>({ action: 'local.apply-targets', localId }).then(checkedResourceApplyView).then(view => {
      if (scope.current()) {
        if (targetGenerations.get(localId) !== generation) throw new StaleResourceInteraction()
        targetErrors.delete(localId); applicationViews.set(localId, view)
        recordAdapters(view.targets
          .filter(target => target.owner.adapterId !== USER_SHARED_SKILLS_OWNER.adapterId)
          .map(target => ({ id: target.owner.adapterId, name: target.name.split(' · ')[0] || target.owner.adapterId })))
      }
      return view
    }).finally(() => { if (targetQueries.get(localId) === query) { targetQueries.delete(localId); targetQueryRevisions.delete(localId) } })
    targetQueries.set(localId, query)
    return query
  }
  const publishLocalPage = (state: LocalResourceListPage, prevLibrary: LocalResourceListPage | null, drawMode: 'navigation' | 'reconcile', generation: number, scope: InteractionScope, hintIds?: Set<string>) => {
    const current = () => generation === localDrawGeneration && scope.current()
    localLibrary = state; localReadFailed = false; pager.commit(state.pagination)
    enableDiscovery(state.summary.resourceCount)
    const needed = new Set(Object.values(state.cards).flatMap(card => [card.origin?.publicationId, card.publication?.publicationId].filter((id): id is string => id !== undefined)))
    const missingOwners = new Set<string>()
    if (drawMode === 'navigation') {
      skillDiscovery = undefined; skillDiscoveryError = undefined
      publicationOwnerLabels.clear()
    }
    for (const id of needed) if (!publicationOwnerLabels.has(id)) missingOwners.add(id)
    const affectedIds = new Set<string>()
    for (const resource of state.catalog.resources) {
      const observed = applicationViews.get(resource.id)?.resourceRevision ?? targetQueryRevisions.get(resource.id)
      const revisionChanged = observed !== undefined && observed !== resource.revision
      const prevHas = prevLibrary?.catalog.resources.some(item => item.id === resource.id) ?? false
      const snapshotChanged = prevLibrary !== null && (!prevHas || resourceApplicationSnapshot(prevLibrary, resource.id) !== resourceApplicationSnapshot(state, resource.id))
      const hinted = hintIds?.has(resource.id) === true
      if (revisionChanged || (drawMode === 'reconcile' && (snapshotChanged || hinted))) invalidateApplicationView(resource.id)
      if (drawMode === 'navigation' || snapshotChanged || hinted || !applicationViews.has(resource.id) || targetErrors.has(resource.id)) {
        affectedIds.add(resource.id)
      }
    }
    renderLocal()
    const pendingCards = new Set<string>()
    const repaint = (id: string) => {
      if (!current() || pendingCards.has(id)) return
      pendingCards.add(id)
      if (pendingCards.size !== 1) return
      requestAnimationFrame(async () => {
        await waitForPressEnd(results, current)
        if (current()) for (const id of pendingCards) refreshCards.get(id)?.()
        pendingCards.clear()
      })
    }
    const sharedSkills = state.catalog.resources.filter(resource => resource.payload.kind === 'skill' && state.catalog.applications.some(link => link.resourceId === resource.id && link.target === USER_SHARED_SKILLS_TARGET))
    if (!sharedSkills.length) {
      skillDiscovery = undefined; skillDiscoveryError = undefined
    } else if (drawMode === 'navigation' || !skillDiscovery || skillDiscoveryError) {
      void run(async () => {
        try {
          const discovery = checkedSharedSkillDiscovery(await call<unknown>({ action: 'local.skill-discovery' }))
          if (!current()) return
          skillDiscovery = discovery; skillDiscoveryError = undefined
          recordAdapters(discovery.agents)
        } catch (error) {
          if (!current()) return
          skillDiscovery = undefined; skillDiscoveryError = `本机 Agent 检测失败：${reasonOf(error)}`
        }
        for (const resource of sharedSkills) repaint(resource.id)
      }, scope)
    }
    if (missingOwners.size) {
      void run(async () => {
        if (!scope.current()) return
        try {
          const catalog = await call<Array<Pick<PublishedResource, 'id' | 'owner'>>>({ action: 'catalog.owners', ids: [...missingOwners] })
          if (generation !== localDrawGeneration || !scope.current()) return
          await refreshOwnerLabels(catalog, scope)
          if (generation !== localDrawGeneration || !scope.current()) return
          for (const id of missingOwners) publicationOwnerLabels.set(id, '')
          for (const item of catalog) publicationOwnerLabels.set(item.id, ownerLabelOf(item.owner))
        } catch (error) {
          if (generation !== localDrawGeneration || !scope.current()) return
          const offline = classifyBusinessFailure(error).kind === 'offline'
          for (const id of missingOwners) publicationOwnerLabels.set(id, offline ? '归属待联机解析' : `归属名称解析失败：${reasonOf(error)}`)
        }
        for (const [id, card] of Object.entries(state.cards)) {
          if ((card.origin && missingOwners.has(card.origin.publicationId)) || (card.publication && missingOwners.has(card.publication.publicationId))) repaint(id)
        }
      }, scope)
    }
    if (!state.summary.hasAcquiredOrPublished && restoreCheck.state === 'idle') void checkRestore()
    const warmable = state.catalog.resources.filter(resource => state.applicationView.resources[resource.id]?.allowed === true && affectedIds.has(resource.id))
    setWarmupNote(drawMode === 'navigation' && warmable.length > 0)
    if (!warmable.length) return
    void run(async () => {
      try {
        await Promise.all(warmable.map(async resource => {
          try { await queryApplicationView(resource.id, true) }
          catch (error) { if (current() && !(error instanceof StaleResourceInteraction)) targetErrors.set(resource.id, reasonOf(error)) }
          if (current()) repaint(resource.id)
        }))
      } finally { if (drawMode === 'navigation' && current()) setWarmupNote(false) }
    }, scope)
  }
  const readLocalPage = async (mode: 'navigation' | 'background' | 'reconcile') => {
    const generation = ++localDrawGeneration, scope = interaction.capture()
    const current = () => generation === localDrawGeneration && scope.current()
    if (mode !== 'reconcile') {
      listPending(results, pager.loaded); results.inert = pager.loaded && mode === 'navigation'
      results.setAttribute('aria-busy', 'true'); pager.loading(true)
    }
    localRefreshPending++
    try {
      const state = checkedLocalResourceListPage(await call({ action: 'local.page', query: listQuery() }, scope.identity ? { identity: scope.identity } : undefined))
      if (!state.applicationView) throw new Error('资源应用状态缺失，请检查插件版本')
      const needsAdapterLabels = !adaptersLoaded && (
        Object.values(state.cards).some(card => card.sourceAdapter !== undefined && !adapterLabels[card.sourceAdapter])
        || (state.mcpInstallations ?? []).some(item => item.agents.some(id => !adapterLabels[id]))
        || state.catalog.applications.some(link => link.target !== USER_SHARED_SKILLS_TARGET && serializedTargetTuplePattern.test(link.target) && !adapterLabels[(JSON.parse(link.target) as [string, string])[0]])
      )
      if (needsAdapterLabels) await loadAdapters()
      if (mode === 'background') await waitForPressEnd(results, current)
      return { state, generation, scope, current }
    } catch (error) {
      if (!current()) return null
      localReadFailed = true
      if (mode !== 'reconcile') listFailed(results, pager.loaded, error, drawLocal)
      throw error
    } finally {
      localRefreshPending--
      if (current()) { results.inert = false; results.removeAttribute('aria-busy'); pager.loading(false) }
    }
  }
  const reconcileLocal = (options?: { hintResourceIds?: string[]; minEpoch?: number }): Promise<LocalResourceListPage | null> => {
    for (const id of options?.hintResourceIds ?? []) pendingReconcileHints.add(id)
    localReconcileTargetEpoch = Math.max(localReconcileTargetEpoch, options?.minEpoch ?? localWriteEpoch)
    if (localReconcileInFlight) return localReconcileInFlight.promise
    const runLoop = async (): Promise<LocalResourceListPage | null> => {
      if (localLibrary && !localReconciling) { localReconciling = true; renderLocal() }
      else localReconciling = true
      try {
        while (!signal.aborted) {
          const startedEpoch = localReconcileTargetEpoch
          const hints = new Set(pendingReconcileHints)
          pendingReconcileHints.clear()
          const read = await readLocalPage('reconcile')
          if (signal.aborted) return null
          if (startedEpoch < localReconcileTargetEpoch) {
            for (const id of hints) pendingReconcileHints.add(id)
            continue
          }
          if (!read?.current()) return null
          localReconciling = false
          publishLocalPage(read.state, localLibrary, 'reconcile', read.generation, read.scope, hints)
          return read.state
        }
        return null
      } finally {
        localReconcileInFlight = null
        if (localReconciling) {
          localReconciling = false
          if (localLibrary && !signal.aborted) renderLocal()
        }
      }
    }
    const promise = runLoop()
    localReconcileInFlight = { promise }
    return promise
  }
  const drawLocal = async (background = false) => {
    const read = await readLocalPage(background ? 'background' : 'navigation')
    if (!read?.current()) return
    localReconciling = false
    publishLocalPage(read.state, localLibrary, 'navigation', read.generation, read.scope)
  }
  redrawIdentity = () => {
    expandedDescriptions.clear()
    interaction.invalidate('published'); interaction.invalidate('restore'); pager.clear()
    if (discoveryRoot) {
      discoveryEpoch++; activeTab = undefined; discoveryApi = undefined
      discoveryRoot.render(null); tabsRoot?.render(null)
      discoveryHost.hidden = true; addedHost.hidden = addedActions.hidden = localCount.hidden = false
      restoreFilter.replaceChildren(); scrollPositions.added = 0; scrollPositions.discovery = 0
    }
    results.inert = false; results.removeAttribute('aria-busy'); localReconciling = false
    publicationOwnerLabels.clear(); restoreCheck = { state: 'idle', records: [] }
    for (const id of new Set([...applicationViews.keys(), ...targetQueries.keys()])) invalidateApplicationView(id)
    targetErrors.clear(); skillDiscovery = undefined; skillDiscoveryError = undefined
    if (mode === 'local') { void run(drawLocal); return }
    publishedPage = null
    const snapshot = interaction.snapshot()
    results.dataset.empty = 'true'
    results.replaceChildren(resourceEmpty(snapshot.status === 'ready' ? snapshot.value.identity ? '正在读取发布项…' : '请先登录 Teams 账号' : snapshot.error ?? '正在读取账号身份…'))
    if (snapshot.status === 'ready' && snapshot.value.identity) void run(drawPublished)
  }
  let backgroundRefresh: Promise<void> | undefined
  const disposeAutoRefresh = mode === 'local' ? bindAutoRefresh('subscriptions', async () => {
    if (signal.aborted || blockedLibrary || localRefreshPending > 0 || doc.visibilityState === 'hidden' || hasOpenModal()) return
    const refresh = run(() => drawLocal(true))
    backgroundRefresh = refresh
    try { await refresh } finally { if (backgroundRefresh === refresh) backgroundRefresh = undefined }
  }) : undefined
  drawFilters()
  redrawIdentity()
  return () => { disposeAutoRefresh?.() }
}

export default function agentResourcesUi(_ctx: Context, config: UiPluginConfig) { return contributions.map(config.register) }
