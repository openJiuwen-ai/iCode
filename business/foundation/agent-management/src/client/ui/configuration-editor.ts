// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { skillResourceGroups, skillResourceSources, skillInventoryCounts, preferredSkillResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { configurationLibrary, type CollectionPlan } from '../configuration-library.js'
import { mountConfigurationCollection } from './configuration-collection.js'
import { confirmConfigurationRemoval } from './configuration-remove-dialog.js'
import { mountCollectionControl, mountInvalidConfigurationField } from './configuration-controls.js'
import { normalizeConfigurationIssue, isConfigurationSaveRejectedError, isConfigurationFollowupError, isConfigurationSaveUnconfirmedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { configurationChangeDetails, configurationErrorMessage, configurationFieldError, configurationSaveLabel, legacyLibraryUpgradeError, legacyLibraryUpgradeMessage, unsupportedConfigurationCategoryMessage } from './configuration-messages.js'
import { compareConfiguration, isSaveConflict, type ConflictDraft } from './configuration-conflict.js'
import { confirmAction, ui, triggerUiDownload, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { agentCategories, type AgentCategory, type AgentConfigurationController, type AgentDraftCounts } from '../../../contracts/ui-contract.js'
import { pathTooltip } from './path-tooltip.js'
import { mountConfigurationSaveFeedback } from './configuration-save-feedback.js'
import { createFeedback } from '../../../contracts/feedback.js'
import { CONFIGURATION_SAVE_NOT_WRITTEN_REASON } from '../../../contracts/configuration-transport.js'
import { checkedConfigurationLibraryStatus, isManagedCategory, type ConfigurationLibraryStatus, type ConfigurationDocument, type ConfigurationPort, type ConfigurationResource, type ManagedCategory, type ConfigurationCatalogClient, type SharedConfigurationResource, type ConfigurationObservation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { routeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-routing'
import { loadingResult, savedConfiguration, type ConfigurationChange } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const myResourcesLink = (category: string, name: string) => `#subscriptions?${new URLSearchParams({ category, keyword: name })}`
const displayConfigurationError = (error: unknown) => {
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined
  if (cause && typeof cause === 'object' && 'reason' in cause && cause.reason === CONFIGURATION_SAVE_NOT_WRITTEN_REASON) {
    return failureMessage(error, '已确认本次保存未写入文件，草稿已保留。请重新读取配置后重试。')
  }
  return failureMessage(error, configurationErrorMessage(error))
}

export function mountConfigurationEditor(container: HTMLElement, context: ObservedUiMountContext, port: ConfigurationPort, mountNative: (container: HTMLElement, context: ObservedUiMountContext) => AgentConfigurationController, catalog?: {client: ConfigurationCatalogClient; target: string; status(): Promise<ConfigurationLibraryStatus>}): AgentConfigurationController {
  const doc = container.ownerDocument, abort = new AbortController()
  let library: ReturnType<typeof configurationLibrary> | undefined
  let libraryStatus: ConfigurationLibraryStatus | undefined
  let libraryAvailable = !catalog, libraryFailure: string | undefined, libraryEpoch = 0
  let detailEpoch = 0, staleRead = false
  let cancelDialog: (() => void) | undefined
  let pendingDirectory:string|undefined
  let pendingBinding: { port: ConfigurationPort; mountNative: typeof mountNative } | undefined
  const draftOwners = new Map<string, ConfigurationPort['context']>()
  let creationOwner: ConfigurationPort['context']
  let freshRequested = false
  let collection: ReturnType<typeof mountConfigurationCollection> | undefined
  let nativeCollection: ReturnType<typeof mountConfigurationCollection> | undefined
  const appliedResources=new Map<string,SharedConfigurationResource>()
  const skillSelections=new Map<string,string>()
  context.signal.addEventListener('abort', () => abort.abort(), {once:true})
  container.dataset.configurationEditor = ''; container.className = ui.section
  container.innerHTML = `<header data-tool-header class="${ui.actions}"><div data-target-box><p data-target class="${ui.note}"></p></div><button data-reload type="button" class="${ui.button}">读取配置</button></header><nav data-tabs class="${ui.actions}" aria-label="配置类型"></nav><div data-common><details data-source-issues hidden><summary data-source-issues-title></summary><ul data-source-issues-list></ul></details><div data-workspace><aside><label class="${ui.field}"><input data-search type="search" aria-label="搜索配置" placeholder="搜索名称、来源或路径"></label><div data-list></div><button data-library type="button" class="${ui.button}" hidden>＋ 选择已有资源</button><section data-library-picker hidden><div data-library-head><h4>选择已有资源</h4><button data-library-cancel type="button" class="${ui.button}">取消</button></div><label data-apply-target-label class="${ui.field}" hidden><span data-apply-target-title>应用角色</span><select data-apply-target></select></label><div data-library-choices></div></section><button data-add type="button" class="${ui.button}" hidden>＋ 添加 MCP</button><form data-create hidden><h3 data-create-title hidden></h3><label class="${ui.field}"><span data-create-label>新资源标识</span><input data-key required aria-label="新资源标识"></label><div data-create-fields data-fields></div><div class="${ui.actions}"><button data-create-submit type="submit" class="${ui.buttonPrimary}">添加配置</button><button data-create-cancel type="button" class="${ui.button}" hidden>取消</button></div></form></aside><section data-editor hidden><header data-editor-heading><h3 data-title></h3><span data-editor-draft data-draft-badge hidden>草稿</span><span data-read-only hidden></span><span data-collection-control hidden></span></header><section data-resource-link></section><p data-source class="${ui.note}"></p><label data-skill-sources class="${ui.field}" hidden><span data-skill-source-label>来源</span><select data-skill-source aria-label="Skill 来源"></select></label><div data-groups></div><div data-extras></div><details data-raw><summary>原始配置文件</summary><label class="${ui.field}"><span data-format></span><textarea data-content aria-label="原始配置文件内容" spellcheck="false" rows="16"></textarea></label></details><p data-validation class="${ui.note}" role="status"></p><div data-actions class="${ui.actions}"><button data-save type="button" class="${ui.buttonPrimary}">保存到当前 Agent</button><button data-discard type="button" class="${ui.button}">放弃修改</button><button data-remove type="button" class="${ui.button}" hidden>移除配置</button><span data-native-actions></span></div></section><section data-new-editor hidden></section><p data-empty class="${ui.note}">正在读取配置…</p></div></div><section data-native hidden><header class="${ui.actions}"><span data-native-tool class="${ui.note}"></span><span data-native-collection-control hidden></span><button data-native-choose type="button" class="${ui.button}" hidden>选择已有资源</button></header><div data-native-choices hidden></div><section data-native-editor></section></section><p data-status class="${ui.note}" role="status" aria-live="polite" hidden><span data-status-message></span><button data-view-resources type="button" class="${ui.button}" hidden>查看我的资源</button><button data-status-close type="button" class="${ui.button}" aria-label="关闭提示">×</button></p>`
  const style = doc.createElement('style'); style.textContent = `[data-configuration-editor]{height:100%;min-height:0;display:flex;flex-direction:column;gap:0;padding:0;background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden}[data-configuration-editor] [hidden]{display:none!important}[data-configuration-editor] p{margin:0;overflow-wrap:anywhere}[data-configuration-editor]>header[data-tool-header]{justify-content:space-between;align-items:center;gap:12px;padding:14px 20px;margin:0;min-height:0;border-bottom:1px solid var(--ui-color-divider);background:var(--ui-color-surface)}[data-configuration-editor] [data-target-box]{flex:1;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}[data-configuration-editor] [data-reload]{flex:none;white-space:nowrap}[data-configuration-editor] [data-target]{display:inline-flex;align-items:center;padding:3px 10px;border-radius:6px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);font-family:var(--ui-font-family-mono);font-size:12px;font-weight:550;color:var(--ui-color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
[data-configuration-editor] [data-version-warning]{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:12px;font-weight:600;white-space:nowrap}
[data-configuration-editor] [data-library-status]{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:12px;font-weight:600;white-space:nowrap}
[data-configuration-editor]>nav[data-tabs]{position:sticky;top:0;z-index:2;background:var(--ui-color-surface);border-bottom:1px solid var(--ui-color-divider);padding:0 20px;gap:20px}
[data-configuration-editor]>nav[data-tabs] button{display:inline-flex;align-items:center;gap:6px;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:10px 2px;min-height:40px;font-size:13.5px;font-weight:500;transition:color .14s ease,border-color .14s ease}
[data-configuration-editor]>nav[data-tabs] button:hover{color:var(--ui-color-text);background:transparent}
[data-configuration-editor] [data-resource-heading],[data-configuration-editor] [data-editor-heading]{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
[data-configuration-editor] [data-editor-heading]{padding-bottom:12px;border-bottom:1px solid var(--ui-color-divider)}
[data-configuration-editor] [data-draft-badge]{flex:none;display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:var(--ui-font-size-caption);font-weight:600;white-space:nowrap}
[data-configuration-editor]>nav[data-tabs] button[aria-pressed=true]{color:var(--ui-color-text);border-bottom-color:var(--ui-color-primary);background:transparent;font-weight:600}[data-configuration-editor] [data-common]{flex:1;min-height:0;display:flex;flex-direction:column;gap:0}
[data-configuration-editor] [data-source-issues]{padding:8px 20px;background:var(--ui-color-warning-soft);border-bottom:1px solid var(--ui-color-divider);font-size:12.5px;color:var(--ui-color-warning)}
[data-configuration-editor] [data-workspace]{flex:1;min-height:0;display:grid;grid-template-columns:280px minmax(0,1fr);gap:0;padding-top:0}
[data-configuration-editor] [data-status]{display:flex;align-items:center;gap:var(--ui-space-2);flex:none}
[data-configuration-editor] [data-update-offer]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--ui-space-2);background:var(--ui-color-primary-faint);border:1px solid var(--ui-color-ring);color:var(--ui-color-text);padding:10px 14px;border-radius:var(--ui-radius)}
[data-configuration-editor] [data-update-offer]>span{flex:1;min-width:min(100%, 12rem);overflow-wrap:anywhere}
[data-configuration-editor] [data-status][data-collected]{background:var(--ui-color-success-soft);color:var(--ui-color-success);padding:8px 20px;border-top:1px solid var(--ui-color-divider)}
[data-configuration-editor] [data-status]:not([data-collected]){background:var(--ui-color-surface-sunken);color:var(--ui-color-text-secondary);border-top:1px solid var(--ui-color-divider);padding:7px 20px;font-size:var(--ui-font-size-caption)}
[data-configuration-editor] [data-status-message]{flex:1;min-width:0}
[data-configuration-editor] [data-status-close]{flex:none;width:28px;min-height:28px;padding:0;border-radius:7px}
[data-configuration-editor] aside{position:relative;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:visible;background:var(--ui-color-surface-sunken);border-right:1px solid var(--ui-color-divider);border-radius:0;padding:14px}
[data-configuration-editor] aside input{width:100%;box-sizing:border-box}
[data-configuration-editor] [data-list]{flex:1;min-height:0;overflow:auto;align-content:start;grid-auto-rows:min-content;display:grid;gap:4px;margin-top:10px}
[data-configuration-editor] [data-list] h4[data-source-group]{margin:10px 4px 4px;font-size:11px;font-weight:650;letter-spacing:.04em;color:var(--ui-color-muted)}
[data-configuration-editor] [data-list] h4[data-source-group]:first-child{margin-top:2px}
[data-configuration-editor] [data-list] button{display:grid;width:100%;min-height:52px;min-width:0;box-sizing:border-box;align-content:center;justify-content:start;justify-items:start;text-align:left;white-space:normal;overflow-wrap:anywhere;gap:3px;border:1px solid transparent;border-radius:8px;background:transparent;padding:9px 12px;transition:background-color .14s ease,border-color .14s ease,box-shadow .14s ease}
[data-configuration-editor] [data-list] button [data-resource-heading]{font-size:13px;font-weight:600;color:var(--ui-color-text)}
[data-configuration-editor] [data-list] button:hover{background:var(--ui-color-surface)}
[data-configuration-editor] [data-list] button[aria-pressed=true]{border-color:var(--ui-color-ring);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);color:var(--ui-color-text)}[data-configuration-editor] small{color:var(--ui-color-muted);font-size:12px}[data-configuration-editor] [data-editor]{overflow:auto;min-width:0;display:flex;flex-direction:column;gap:14px;padding:20px 24px 0;scroll-padding-bottom:76px}
[data-configuration-editor] [data-resource-link]{display:flex;flex-wrap:wrap;align-items:center;gap:var(--ui-space-1);padding:8px 12px;border-radius:8px;background:var(--ui-color-primary-faint);border:1px solid var(--ui-color-border)}
[data-configuration-editor] [data-resource-link]:empty{display:none}
[data-configuration-editor] [data-resource-link] p{margin:0;min-width:0;overflow-wrap:anywhere}
[data-configuration-editor] [data-resource-link] [data-pending]{color:var(--ui-color-warning);background:var(--ui-color-warning-soft);border-radius:999px;padding:2px 8px;font-size:var(--ui-font-size-caption);font-weight:600}
[data-configuration-editor] [data-resource-link] button{font-size:var(--ui-font-size-note);min-height:0;padding:3px 10px}
[data-configuration-editor] h3{margin:0}
[data-configuration-editor] [data-title]{font-size:18px;font-weight:680;letter-spacing:-.015em;color:var(--ui-color-text);overflow-wrap:anywhere}
[data-configuration-editor] [data-source]{font-family:var(--ui-font-family-mono);font-size:12px;font-weight:450;line-height:1.5;color:var(--ui-color-text-secondary);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);border-radius:8px;padding:8px 12px;min-width:0;margin:0;overflow-wrap:anywhere;white-space:normal}
[data-configuration-editor] h4{margin:0 0 10px;font-size:14px;font-weight:650;color:var(--ui-color-text)}
[data-configuration-editor] [data-section-tabs]{position:sticky;top:0;z-index:1;flex-wrap:nowrap;overflow-x:auto;background:var(--ui-color-surface);border-bottom:1px solid var(--ui-color-divider);padding:0;gap:16px;margin-bottom:14px}
[data-configuration-editor] [data-section-tabs] button{flex-shrink:0;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:8px 2px;font-size:13px;font-weight:500}
[data-configuration-editor] [data-section-tabs] button:hover{color:var(--ui-color-text);background:transparent}
[data-configuration-editor] [data-section-tabs] button[aria-pressed=true]{color:var(--ui-color-text);border-bottom:2px solid var(--ui-color-primary);font-weight:600}[data-configuration-editor] [data-groups]{display:grid;gap:14px}[data-configuration-editor] [data-groups]>section,[data-configuration-editor] [data-groups]>details{margin:0;padding:16px 18px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}[data-configuration-editor] [data-groups]>details>summary{font-size:13.5px;font-weight:600;color:var(--ui-color-text);cursor:pointer}[data-configuration-editor] [data-fields]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin-top:10px}[data-configuration-editor] [data-fields] label{min-width:0}[data-configuration-editor] [data-single-column]{grid-template-columns:minmax(0,1fr)}[data-configuration-editor] label[data-toggle]{display:grid;grid-template-columns:auto 1fr;align-items:center;column-gap:var(--ui-space-1)}[data-configuration-editor] label[data-toggle] input{width:auto}[data-configuration-editor] label[data-toggle] small{grid-column:1/-1}[data-configuration-editor] [data-wide]{grid-column:1/-1}[data-configuration-editor] input,[data-configuration-editor] select,[data-configuration-editor] textarea{box-sizing:border-box;max-width:100%}
[data-configuration-editor] [data-fields] input,[data-configuration-editor] [data-fields] select,[data-configuration-editor] textarea{width:100%}
[data-configuration-editor] textarea{border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2);background:var(--ui-color-surface-sunken);color:var(--ui-color-text);resize:vertical}
[data-configuration-editor] .ui-field input:not([type=checkbox]),[data-configuration-editor] .ui-field select,[data-configuration-editor] .ui-field textarea{background:var(--ui-color-surface);border:1px solid var(--ui-color-border-strong);border-radius:8px;padding:7px 11px;font-family:inherit;font-size:13.5px;color:var(--ui-color-text)}
[data-configuration-editor] .ui-field input:not([type=checkbox]):focus,[data-configuration-editor] .ui-field select:focus,[data-configuration-editor] .ui-field textarea:focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}
[data-configuration-editor] [data-raw] [data-content]{font-family:var(--ui-font-family-mono);font-size:12.5px;line-height:1.6;min-height:260px;white-space:pre;background:var(--ui-color-surface);margin-top:8px}
[data-configuration-editor] [data-raw]{background:var(--ui-color-surface-sunken);border:var(--ui-border-block);border-radius:var(--ui-radius-card);padding:12px 16px;margin:0}
[data-configuration-editor] [data-raw] summary{cursor:pointer;color:var(--ui-color-text-secondary);font-size:13px;font-weight:600}
[data-configuration-editor] [data-actions]{position:sticky;bottom:0;z-index:2;background:var(--ui-color-surface);border-top:1px solid var(--ui-color-divider);box-shadow:0 -4px 12px var(--ui-color-surface);margin:auto -24px 0;padding:12px 24px;justify-content:flex-end;align-items:center}
[data-configuration-editor] [data-remove]:hover{border-color:var(--ui-color-danger);color:var(--ui-color-danger);background:var(--ui-color-danger-soft)}
[data-configuration-editor] [data-native-actions]{display:flex;gap:var(--ui-space-1)}
[data-configuration-editor] [data-empty]{align-self:center;text-align:center;padding:32px 24px}
[data-configuration-editor] [data-native]{flex:1;min-height:0;display:flex;flex-direction:column;gap:0}
[data-configuration-editor] [data-native]>header{background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider);padding:10px 20px}
[data-configuration-editor] [data-native-editor]{flex:1;min-height:0;overflow:auto;padding:16px 20px}
[data-configuration-editor] [data-native-choices]{display:grid;gap:var(--ui-space-1);padding:12px 20px;background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider);margin:0}
[data-configuration-editor] [data-native-choices] button{display:grid;grid-template-columns:minmax(0,1fr);justify-content:stretch;justify-items:start;align-content:start;align-items:start;width:100%;min-width:0;box-sizing:border-box;text-align:left;white-space:normal;overflow-wrap:anywhere;background:var(--ui-color-surface)}[data-configuration-editor] [data-native] [data-local-tabs],[data-configuration-editor] [data-native] [data-agent-categories],[data-configuration-editor] [data-native]>section>nav,[data-configuration-editor] [data-native]>nav{display:none!important}[data-configuration-editor] [data-create]{margin-top:var(--ui-space-2)}
[data-configuration-editor] [data-add]{margin-top:10px;width:100%;box-sizing:border-box}
[data-configuration-editor] [data-library]{margin-top:10px;width:100%;box-sizing:border-box}
[data-configuration-editor] [data-library-picker]{position:absolute;z-index:6;left:10px;right:10px;bottom:10px;box-sizing:border-box;max-height:min(60vh,360px);overflow:auto;background:var(--ui-color-elevated);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-elevated);padding:12px;display:grid;align-content:start;gap:var(--ui-space-1)}
[data-configuration-editor] [data-library-head]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-1)}
[data-configuration-editor] [data-library-head] h4{margin:0;font-size:13.5px;font-weight:650}
[data-configuration-editor] [data-library-head] [data-library-cancel]{flex:none;padding:2px 8px;font-size:var(--ui-font-size-caption)}
[data-configuration-editor] [data-library-choices]{display:grid;gap:var(--ui-space-1)}
[data-configuration-editor] [data-library-choices] button{display:grid;grid-template-columns:1fr auto;align-items:center;gap:2px var(--ui-space-1);width:100%;text-align:left;white-space:normal;overflow-wrap:anywhere;padding:8px 10px}
[data-configuration-editor] [data-choice-badge]{justify-self:end;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-eyebrow);color:var(--ui-color-primary);background:var(--ui-color-primary-faint);border-radius:999px;padding:1px 7px;white-space:nowrap}
[data-configuration-editor] [data-choice-name]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--ui-color-text)}
[data-configuration-editor] [data-library-choices] small{grid-column:1/-1;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
[data-configuration-editor] [data-empty-state]{display:grid;gap:var(--ui-space-1);padding:16px;text-align:center;background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius)}
[data-configuration-editor] [data-empty-state] [data-empty-state-title]{margin:0;font-size:var(--ui-font-size-body);font-weight:600;color:var(--ui-color-text-secondary)}
[data-configuration-editor] [data-empty-state] small{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}[data-configuration-editor] [data-new-editor]{min-width:0;overflow:auto;padding:20px 24px}[data-configuration-editor] [data-new-editor] form{display:grid;gap:var(--ui-space-2);max-width:560px}[data-configuration-editor] [data-new-editor] input,[data-configuration-editor] [data-new-editor] select{width:100%}[data-configuration-editor] [data-invalid=true]{color:var(--ui-color-danger)}@media(max-width:760px){[data-configuration-editor] [data-workspace]{grid-template-columns:minmax(0,1fr)}[data-configuration-editor] aside{max-height:220px;overflow:auto;border-right:0;border-bottom:1px solid var(--ui-color-divider)}[data-configuration-editor] [data-fields]{grid-template-columns:1fr}[data-configuration-editor] [data-editor]{padding:16px 16px 0}[data-configuration-editor] [data-actions]{margin:auto -16px 0;padding:12px 16px}}@media(max-width:520px){[data-configuration-editor] [data-workspace]{display:flex;flex-direction:column;overflow:auto}[data-configuration-editor] aside{max-height:180px;flex-shrink:0;border-right:0}[data-configuration-editor] [data-editor]{overflow:visible;flex-shrink:0}}`
  style.textContent += `[data-configuration-editor] [data-collection]{display:grid;gap:var(--ui-space-1);margin-top:var(--ui-space-1)}[data-configuration-editor] [data-collection=checklist]{grid-template-columns:repeat(auto-fit,minmax(180px,1fr));padding:var(--ui-space-2);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius)}[data-configuration-editor] [data-collection=checklist] label{display:flex;align-items:center;gap:var(--ui-space-1)}[data-configuration-editor] input[type=checkbox]{width:16px;height:16px;flex-shrink:0}[data-configuration-editor] [data-collection-row]{display:flex;gap:var(--ui-space-1);align-items:center}
[data-configuration-editor] [data-collection-row] input,[data-configuration-editor] [data-collection-row] select{min-width:0;flex:1;background:var(--ui-color-surface);border:1px solid var(--ui-color-border-strong);border-radius:8px;padding:7px 11px;font-size:13.5px}
[data-configuration-editor] [data-collection-row] input:focus,[data-configuration-editor] [data-collection-row] select:focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}
[data-configuration-editor] [data-collection] button{white-space:nowrap;justify-self:start}
[data-configuration-editor] [data-collection-entry]{background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);padding:var(--ui-space-2)}[data-configuration-editor] [data-collection-entry] header{display:flex;justify-content:space-between}`
  style.textContent += '[data-configuration-editor] [data-read-only]{display:inline-flex;align-items:center;color:var(--ui-color-text-secondary);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);border-radius:999px;padding:2px 9px;font-size:12px;font-weight:550}[data-configuration-editor] [data-validation]:empty,[data-configuration-editor] [data-resource-link]:empty{display:none}[data-configuration-editor] input[readonly],[data-configuration-editor] textarea[readonly]{color:var(--ui-color-text)}'
  style.textContent += '[data-configuration-editor] [data-collection-control]{margin-left:auto;display:inline-flex;gap:var(--ui-space-1);align-items:center}[data-configuration-editor] [data-native-collection-control]{display:inline-flex;gap:var(--ui-space-1);align-items:center}[data-configuration-editor] [data-collect],[data-configuration-editor] [data-native-collect]{white-space:nowrap}[data-configuration-editor] [data-native-tool]{margin-right:auto}[data-configuration-editor] [data-status]{flex-wrap:wrap}'
  container.append(style)
  const get = <T extends HTMLElement=HTMLElement>(s:string) => container.querySelector<T>(s)!
  const detailFailure=doc.createElement('section');detailFailure.dataset.detailFailure='';detailFailure.hidden=true
  get('[data-workspace]').append(detailFailure)
  const histories=new Map<string,{document:ConfigurationDocument;readAt:string}>()
  const staleNote=doc.createElement('span');staleNote.dataset.staleRead='';staleNote.className=ui.note;staleNote.hidden=true;get('[data-editor-heading]').append(staleNote)
  style.textContent+='[data-configuration-editor] [data-field-error]{border-left:2px solid var(--ui-color-danger);padding-left:var(--ui-space-2)}[data-configuration-editor] [data-field-error] [role=alert],[data-configuration-editor] [data-validation][data-invalid=true]{color:var(--ui-color-danger)}[data-configuration-editor] [data-field-error] pre{white-space:pre-wrap;overflow-wrap:anywhere}[data-configuration-editor] [data-detail-failure]{display:grid;align-content:start;gap:var(--ui-space-2);min-width:0;padding:20px 24px}[data-configuration-editor] [data-source-issues] li{overflow-wrap:anywhere}[data-configuration-editor] [data-resource-issue]{color:var(--ui-color-danger)}'
  const savedStates=new Map<string,ConfigurationChange>()
  const saveFeedback=mountConfigurationSaveFeedback(get('[data-actions]'),abort.signal)
  pathTooltip(get('[data-status-message]'),()=>get('[data-status-message]').dataset.details??'',abort.signal)
  const savedKey=(owner:ManagedCategory,id:string,directory=cwd)=>JSON.stringify([port.context,owner,id,directory])
  const paintSaved=(change?:ConfigurationChange)=>saveFeedback.restore(change?JSON.stringify([change.operationId,change.revision]):undefined)
  const remember=(owner:ManagedCategory,id:string,directory:string|undefined,change:ConfigurationChange)=>{
    savedStates.set(savedKey(owner,id,directory),change)
  }
  const versionWarning=doc.createElement('span');versionWarning.dataset.versionWarning='';versionWarning.className=ui.note;versionWarning.textContent=port.versionWarning??'';versionWarning.hidden=!port.versionWarning;get('[data-tool-header]').insertBefore(versionWarning,get('[data-reload]'))
  const text = get<HTMLTextAreaElement>('[data-content]'), drafts = new Map<string,ConfigurationDocument>(), selections = new Map<ManagedCategory,string>()
  const exportDrafts = doc.createElement('button')
  exportDrafts.type = 'button'; exportDrafts.className = ui.button; exportDrafts.textContent = '导出草稿'; exportDrafts.dataset.exportDrafts = ''; exportDrafts.hidden = true
  get('[data-tool-header]').append(exportDrafts)
  exportDrafts.onclick = () => {
    const entries = [...drafts].map(([key, draft]) => ({ key, context: draftOwners.get(key) ?? port.context, cwd, path: draft.path, revision: draft.revision, content: draft.content }))
    const creation = newDraft ? { category, context: creationOwner ?? port.context, id: get<HTMLInputElement>('[data-key]').value, fields: Object.fromEntries([...get('[data-create-fields]').querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-create-field]')].map(field=>[field.dataset.createField!,field.value])) } : undefined
    const url = URL.createObjectURL(new Blob([JSON.stringify({ entries, creation }, null, 2)], { type: 'application/json' }))
    try { triggerUiDownload(url, 'agent-configuration-drafts.json', doc) } finally { setTimeout(() => URL.revokeObjectURL(url), 0) }
  }
  const sectionSelections=new Map<string,string>();let newDraft=false;let needsReload = true; let category: AgentCategory = 'agent', resources: ConfigurationResource[] = [], current: ConfigurationDocument | undefined, cwd: string | undefined, busy = false, nativeDirty = false, native: AgentConfigurationController | undefined, extrasAbort: AbortController | undefined
  let queryEpoch=0, reading=false, listReadAt:string|undefined
  const observations=new Map<string,{data?:ConfigurationObservation;error?:string;loading:boolean;attemptAt?:string}>()
  const observation = doc.createElement('section')
  observation.dataset.configurationObservation = ''
  observation.innerHTML = `<div data-observation-bar>
    <p role="status"></p>
    <button type="button" data-toggle aria-expanded="false" class="${ui.button}">查看详情</button>
    <button type="button" data-inspect class="${ui.button}" title="此操作可能启动或连接 MCP 服务"></button>
  </div>
  <div data-observation-details role="region" aria-label="MCP 状态详情" tabindex="0" hidden>
    <p data-observation-error></p><p data-observation-time></p>
    <table><thead><tr><th>服务名称</th><th data-value-label></th><th data-status-label>连接状态</th><th>来源</th></tr></thead><tbody></tbody></table>
  </div>`
  style.textContent += `
[data-configuration-observation]{display:flex;flex-direction:column;max-height:35%;flex:none;padding:8px 20px;box-sizing:border-box;background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider);font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary)}
[data-observation-bar]{display:flex;align-items:center;gap:var(--ui-space-1)}
[data-observation-bar] p{min-width:0;font-size:inherit}
[data-observation-bar] button{flex:none;font-size:inherit;min-height:0;padding:calc(var(--ui-space-1) / 2) var(--ui-space-1)}
[data-observation-bar] [data-inspect]{margin-left:auto}
[data-observation-bar] [data-toggle]{background:transparent;border-color:transparent;color:var(--ui-color-primary)}
[data-observation-bar] [data-toggle]::after{content:'';display:inline-block;width:5px;height:5px;border:solid currentColor;border-width:0 1px 1px 0;transform:translateY(-2px) rotate(45deg);margin-left:var(--ui-space-1)}
[data-observation-bar] [data-toggle][aria-expanded=true]::after{transform:translateY(1px) rotate(225deg)}
[data-observation-details]{min-height:0;max-height:24vh;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;margin-top:var(--ui-space-1);background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius)}
[data-observation-details] p:empty{display:none}
[data-observation-details] p:not(:empty){padding:var(--ui-space-1) var(--ui-space-2)}
[data-observation-details] table{width:100%;table-layout:fixed;border-spacing:0;font:inherit;color:inherit;text-align:left;line-height:1.5}
[data-observation-details] th,[data-observation-details] td{padding:calc(var(--ui-space-1) / 2) var(--ui-space-2);text-align:left}
[data-observation-details] th{position:sticky;top:0;background:var(--ui-color-surface-sunken);color:var(--ui-color-muted);font-weight:500}
[data-observation-details] th:first-child{width:30%}
[data-observation-details] [data-value-label],[data-observation-details] [data-status-label]{width:18%}
[data-observation-details] td{font-variant-numeric:tabular-nums}
[data-observation-details] td:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-configuration-observation][data-query-state=error] [role=status],[data-observation-error]{color:var(--ui-color-danger)}
@media(max-width:520px){[data-observation-bar]{flex-wrap:wrap;gap:var(--ui-space-1)}[data-observation-bar] p{flex-basis:100%}}
`
  get('[data-common]').before(observation)
  const inspect = observation.querySelector<HTMLButtonElement>('[data-inspect]')!
  const toggle = observation.querySelector<HTMLButtonElement>('[data-toggle]')!
  const details = observation.querySelector<HTMLElement>('[data-observation-details]')!
  const observationKey = () => JSON.stringify([port.context,category,cwd])
  const drawObservation = () => {
    observation.hidden = category !== 'mcp' || !port.inspect
    if (observation.hidden) { details.hidden = true; return }
    const state = observations.get(observationKey())
    const data = state?.data
    inspect.disabled = !!state?.loading
    inspect.textContent = state?.loading ? '查询中…' : state?.error ? '重试' : port.observationMode === 'automatic' ? '刷新状态' : '检查状态'
    observation.dataset.queryState = state?.loading ? 'loading' : state?.error ? 'error' : data ? 'ready' : 'not-requested'
    const status = state?.error ? 'MCP 状态查询失败' : state?.loading ? '正在查询 MCP 状态' :
      data ? data.summary ?? `已读取 ${data.rows.length} 项 MCP 配置` : '尚未查询 MCP 状态'
    observation.querySelector('[role=status]')!.textContent = status
    toggle.hidden = !state?.error && !data?.rows.length
    if (toggle.hidden) details.hidden = true
    toggle.textContent = details.hidden ? '查看详情' : '收起详情'
    toggle.setAttribute('aria-expanded', String(!details.hidden))
    const time = (value: string) => new Date(value).toLocaleString()
    const scope = data?.context.scope === 'project' ? '当前项目' : '当前用户'
    toggle.title = data ? `${scope} · 查询时间 ${time(data.readAt)}` : ''
    if (details.hidden) return
    details.scrollTop = 0
    details.querySelector('[data-observation-error]')!.textContent = state?.error ?? ''
    details.querySelector('[data-observation-time]')!.textContent = [
      state?.error && state.attemptAt ? '查询失败时间 ' + time(state.attemptAt) : '',
      data && (state?.error || state?.loading) ? '上次查询结果 · ' + time(data.readAt) : '',
    ].filter(Boolean).join(' · ')
    const table = details.querySelector('table')!
    table.hidden = !data?.rows.length
    if (!data?.rows.length) return
    const showStatus = data.rows.some(row => row.status)
    table.querySelector<HTMLElement>('[data-status-label]')!.hidden = !showStatus
    table.querySelector('[data-value-label]')!.textContent = data.valueLabel ?? '有效配置'
    const body = table.tBodies[0]
    body.replaceChildren()
    for (const row of data.rows) {
      const tr = body.insertRow()
      tr.insertCell().textContent = row.name
      tr.insertCell().textContent = row.value
      if (showStatus) tr.insertCell().textContent = row.status || '未提供'
      const source = tr.insertCell()
      source.textContent = row.source
      source.title = row.source
    }
  }
  toggle.addEventListener('click', () => {
    details.hidden = !details.hidden
    drawObservation()
  }, { signal: abort.signal })
  const inspectNative=async(fresh=false)=>{
    if(!isManagedCategory(category)||!port.inspect)return
    const key=observationKey(),owner=category,directory=cwd,previous=observations.get(key)
    if(previous?.loading&&!fresh)return
    if(!fresh&&(previous?.data||previous?.error))return
    const state={...previous,error:undefined as string|undefined,loading:true,attemptAt:new Date().toISOString()};observations.set(key,state);drawObservation()
    try{const result=await port.inspect(owner,directory,fresh);if(abort.signal.aborted)return;state.data=result;delete state.error}
    catch(error){state.error=failureMessage(error);state.attemptAt=new Date().toISOString()}
    finally{state.loading=false;if(!abort.signal.aborted&&key===observationKey())drawObservation()}
  }
  inspect.addEventListener('click',()=>void inspectNative(true),{signal:abort.signal})
  const draftKey = (kind: ManagedCategory, resource: ConfigurationResource) => `${kind}:${resource.id}`
  const hasDrafts = () => nativeDirty || newDraft || drafts.size > 0
  const listDrafts = new Map<HTMLButtonElement, string[]>()
  const draftCounts = (): AgentDraftCounts => {
    const counts: AgentDraftCounts = {...native?.draftCounts?.()}
    for (const owner of agentCategories) {
      const count = [...drafts.keys()].filter(key => key.startsWith(owner + ':')).length + Number(newDraft && owner === category)
      if (count) counts[owner] = (counts[owner] ?? 0) + count
    }
    return counts
  }
  const badge = () => {const value=doc.createElement('span');value.dataset.draftBadge='';value.hidden=true;value.title='当前页面保留的草稿；保存到当前 Agent后才写入配置文件。';return value}
  const showDraft = (control:HTMLElement, value:HTMLElement, count:number) => {
    control.dataset.draftCount=String(count);value.hidden=count===0;value.textContent=count>1?'草稿 '+count:count?'草稿':''
    if(count)control.setAttribute('aria-description',count+' 项未保存草稿');else control.removeAttribute('aria-description')
  }
  const paintDrafts = () => {
    const counts=draftCounts()
    for(const tab of get('[data-tabs]').querySelectorAll<HTMLButtonElement>('[data-category]'))showDraft(tab,tab.querySelector('[data-draft-badge]')!,counts[tab.dataset.category as AgentCategory]??0)
    for(const [control,keys] of listDrafts)showDraft(control,control.querySelector('[data-draft-badge]')!,keys.filter(key=>drafts.has(key)).length)
    get('[data-editor-draft]').hidden=!current||!isManagedCategory(category)||!drafts.has(draftKey(category,current.resource))
  }
  const dirty = () => {if(hasDrafts())dismissOffer();paintDrafts();exportDrafts.hidden=!hasDrafts();context.setDirty(hasDrafts());collection?.update();nativeCollection?.update()}
  let loadingOwner: number | undefined
  const receipt = get('[data-status]')
  const viewResources = get<HTMLButtonElement>('[data-view-resources]')
  const offer = doc.createElement('div')
  offer.dataset.updateOffer = ''
  offer.className = ui.note
  offer.setAttribute('role', 'status')
  let feedbackVersion = 0
  const dismissOffer = () => {
    ++feedbackVersion
    offer.remove()
    offer.replaceChildren()
  }
  const feedback = createFeedback(message => {
    dismissOffer()
    viewResources.hidden = true
    receipt.removeAttribute('data-collected')
    const text = get('[data-status-message]')
    text.dataset.details = ''
    text.textContent = message
    receipt.hidden = !message
  }, abort.signal)
  const say = (message:string, mode?:'transient') => { loadingOwner=undefined;feedback(message,mode) }
  const showCollected = (category: string, name: string, warnings?: string[]) => {
    say([`「${name}」已保存到我的资源`, ...warnings ?? []].join('。'))
    viewResources.dataset.destination = myResourcesLink(category, name)
    receipt.dataset.collected = ''
    viewResources.hidden = !context.navigation
  }
  const clearLoading = () => { if(loadingOwner!==undefined)say('') }
  const readingMessage = () => { say('当前配置正在读取，请稍后操作');loadingOwner=queryEpoch }
  const libraryNotice=doc.createElement('span');libraryNotice.className=ui.note;libraryNotice.dataset.libraryStatus='';libraryNotice.hidden=true;get('[data-target-box]').append(libraryNotice)
  const checkLibrary = async () => {
    if(!catalog)return
    const owner=port,epoch=libraryEpoch
    const status=checkedConfigurationLibraryStatus(await catalog.status())
    abort.signal.throwIfAborted()
    if(owner!==port||epoch!==libraryEpoch)throw new Error('配置目标已变化，请重新读取。')
    libraryStatus=status
    libraryNotice.hidden=status.state!=='legacy'
    libraryNotice.textContent=status.state==='legacy'?'我的资源需要升级':''
    libraryNotice.title=status.state==='legacy'?legacyLibraryUpgradeMessage(status):''
    if(status.state==='legacy'){
      library=undefined
      for(const selector of ['[data-library]','[data-library-picker]','[data-native-choose]','[data-native-choices]','[data-collection-control]','[data-native-collection-control]'])get(selector).hidden=true
      get('[data-resource-link]').replaceChildren()
    }else library??=configurationLibrary(port,catalog.client,catalog.target)
  }
  const requireLibrary = async () => {
    await checkLibrary()
    if(libraryStatus?.state==='legacy')throw legacyLibraryUpgradeError(libraryStatus)
    if(!library)throw new Error('当前工具未接入资源库')
    if(!libraryAvailable)throw new Error('公共资源信息尚未读取，请重新读取后操作。')
    return library
  }
  get('[data-status-close]').addEventListener('click',()=>say(''),{signal:abort.signal})
  const button = (label:string, action:()=>void) => {const b=doc.createElement('button');b.type='button';b.className=ui.button;b.textContent=label;b.addEventListener('click',action,{signal:abort.signal});return b}
  const requestCollection = (plan: CollectionPlan, afterSave = false) => {
    const control = collection?.plan === plan ? collection : nativeCollection
    if (!control || control.plan !== plan || plan.refusal || hasDrafts()) return
    const epoch = queryEpoch
    const currentPlan = () => !abort.signal.aborted && epoch === queryEpoch && control.plan === plan && !hasDrafts()
    const submit = (confirmedOverwrite?: true, confirmationId?: string): void => void run(async () => {
      if (!currentPlan()) return
      say(plan.resource ? '正在更新我的资源…' : '正在添加到我的资源…')
      try {
        const shared = await requireLibrary()
        if (!currentPlan()) return
        const resource = await shared.collect(plan, confirmedOverwrite, confirmationId)
        if (!currentPlan()) return
        if ('confirmationId' in resource) {
          say('')
          const question = doc.createElement('span')
          question.textContent = '以下文件可能包含凭据，仍要保存到我的资源吗？' + resource.risks.join('、')
          const proceed = button('仍然保存', () => {
            if (offer.contains(proceed) && (control === collection || !native?.isBusy())) submit(confirmedOverwrite, resource.confirmationId)
          })
          const cancel = button('取消', dismissOffer)
          offer.replaceChildren(question, cancel, proceed)
          if (control === collection) get('[data-actions]').before(offer)
          else receipt.before(offer)
          cancel.focus()
          return
        }
        if (control === collection) { resourceLink(); drawList() }
        else void control.refresh()
        showCollected(resource.category, resource.name, resource.warnings)
      } catch (error) {
        if (currentPlan()) {
          const message = afterSave ? '已保存到当前 Agent，更新我的资源失败' : plan.resource ? '更新我的资源失败' : '添加到我的资源失败'
          say(message + '：' + (failureMessage(error)))
        }
      }
    })
    if (!plan.resource || (!plan.requiresOverwrite && !afterSave)) return submit()
    say('')
    const name = plan.resource.name
    const question = doc.createElement('span')
    question.textContent = plan.requiresOverwrite
      ? `「我的资源」中的「${name}」有未同步的更新，是否用当前配置覆盖？`
      : `是否同时更新「我的资源」中的「${name}」？`
    const confirm = doc.createElement('button'), skip = doc.createElement('button')
    confirm.type = skip.type = 'button'
    skip.className = ui.button
    skip.textContent = '暂不更新'
    skip.onclick = dismissOffer
    confirm.textContent = plan.requiresOverwrite ? '确认覆盖' : '同时更新'
    confirm.onclick = () => {
      if (offer.contains(confirm) && (control === collection || !native?.isBusy())) submit(plan.requiresOverwrite ? true : undefined)
    }
    confirm.className = ui.buttonPrimary
    offer.replaceChildren(question, skip, confirm)
    if (control === collection) get('[data-actions]').before(offer)
    else receipt.before(offer)
    if (!afterSave) skip.focus()
  }
  const suggestUpdate = async (ready: Promise<CollectionPlan | undefined>, previous?: CollectionPlan) => {
    const version = feedbackVersion, epoch = queryEpoch
    const plan = await ready
    if (abort.signal.aborted || epoch !== queryEpoch || version !== feedbackVersion
      || !plan?.resource || plan.refusal || plan.sourceSkill || !library) return
    const candidate = library.updateCandidate(plan.nativeId, plan.definition, previous?.definition)
    if (candidate?.resource.id === plan.resource.id && candidate.resource.revision === plan.resource.revision) requestCollection(plan, true)
  }
  const emptyState = (title:string, description:string) => {
    const box=doc.createElement('div');box.dataset.emptyState=''
    const heading=doc.createElement('p');heading.dataset.emptyStateTitle='';heading.textContent=title
    const note=doc.createElement('small');note.textContent=description
    box.append(heading,note);return box
  }
  const conflicts = new Map<string, ConflictDraft>()
  const recoveries=new Map<string,{message:string;label:string;retry:()=>Promise<void>}>()
  const recoveryPanel=doc.createElement('section');recoveryPanel.dataset.saveRecovery='';get('[data-validation]').after(recoveryPanel)
  const conflictNote = doc.createElement('span')
  conflictNote.className = ui.note
  conflictNote.setAttribute('role', 'status')
  conflictNote.style.marginInlineEnd = 'auto'
  get('[data-save]').before(conflictNote)
  const recoveryKey=()=>current&&isManagedCategory(category)?savedKey(category,current.resource.id,cwd):undefined
  const renderRecovery = () => {
    recoveryPanel.replaceChildren()
    const key = recoveryKey()
    const recovery = key && recoveries.get(key), conflict = key && !recovery && conflicts.get(key)
    saveFeedback.setReviewing(!!conflict)
    conflictNote.hidden = !conflict
    if (conflict) conflictNote.textContent = conflict.edits.size || conflict.previous.size ? '核对中的修改已保留，尚未保存。' : '文件已在别处修改，草稿已保留。'
    if (recovery) {
      const note = doc.createElement('p')
      note.setAttribute('role', 'status')
      note.textContent = recovery.message
      recoveryPanel.append(note, button(recovery.label, () => void run(recovery.retry)))
    }
  }
  const pending = (v:boolean) => {busy=v;text.readOnly=!!current?.readOnly||!!current?.contentReadOnly||recoveries.has(recoveryKey()??'');for(const c of container.querySelectorAll<HTMLInputElement|HTMLButtonElement|HTMLSelectElement|HTMLTextAreaElement>('[data-common] input,[data-common] button,[data-common] select,[data-common] textarea'))c.disabled=v||recoveries.has(recoveryKey()??'')&&!!c.closest('[data-editor]')&&!c.closest('[data-save-recovery]')||reading&&c.matches('[data-add],[data-library]')||c.dataset.fixed==='true'||!!current?.readOnly&&c.matches('[data-library]')||(staleRead||!libraryAvailable)&&c.matches('[data-save],[data-remove]')||!!current?.readOnly&&!!c.closest('[data-editor]')&&(c instanceof HTMLSelectElement&&!c.matches('[data-skill-source]')||c instanceof HTMLInputElement&&c.type==='checkbox'||c.matches('[data-save],[data-remove]')||!!c.closest('[data-native-actions]'));get<HTMLButtonElement>('[data-discard]').disabled=v;collection?.update();nativeCollection?.update();for(const b of get('[data-tabs]').querySelectorAll<HTMLButtonElement>('button')){const route=routeConfiguration(port,b.dataset.category as AgentCategory);b.disabled=v||native?.isBusy()===true||route.kind==='empty'&&!route.explicit}}
  const run = async (op:()=>Promise<void>, saving=false) => {if(busy||abort.signal.aborted)return;if(reading){readingMessage();return}const epoch=queryEpoch;pending(true);if(saving){enrichment?.abort();inventoryEnrichment?.abort();saveFeedback.clear();say('')}try{await op()}catch(e){if(!abort.signal.aborted){if(saving){if(epoch===queryEpoch)saveFeedback.failure(e)}else say(`操作未完成：${displayConfigurationError(e)}${hasDrafts()?'。修改已保留。':''}`)}}finally{if(!abort.signal.aborted){pending(false);if(pendingBinding)applyBinding();else if(!hasDrafts()&&pendingDirectory!==undefined)queueMicrotask(()=>{if(!abort.signal.aborted)void load(true)})}}}
  const mark = () => {if(!current||current.readOnly||!isManagedCategory(category))return;const key=draftKey(category,current.resource);if(text.value===current.content&&current.revision!==null&&!draftOwners.has(key)&&!conflicts.has(savedKey(category,current.resource.id)))drafts.delete(key);else {drafts.set(key,{...current,content:text.value,native:current});paintSaved()}dirty()}
  let validationEpoch=0
  const validate = () => {const epoch=++validationEpoch;const failed=(error:unknown)=>{if(epoch!==validationEpoch||abort.signal.aborted)return;get('[data-validation]').dataset.invalid='true';get('[data-validation]').textContent=displayConfigurationError(error)};try{get('[data-validation]').dataset.invalid='false';get('[data-validation]').textContent=libraryFailure?'公共资源信息读取失败，暂时不能保存。修改会保留为草稿。':'';if(current&&isManagedCategory(category)){const result=port.validate(category,current,text.value);if(result)void result.catch(failed)}}catch(e){failed(e)}}
  const fields = () => {
    extrasAbort?.abort();extrasAbort=new AbortController();const fieldSignal=extrasAbort.signal
    const groups=get('[data-groups]'),expanded=new Set([...groups.querySelectorAll('details[open]>summary')].map(s=>s.textContent));groups.replaceChildren();get('[data-extras]').replaceChildren()
    if(!current||!isManagedCategory(category))return
    const owner=category,document=current
    try{const definitions=port.groups(owner,document,text.value),tabs=[...new Set(definitions.map(g=>g.tab).filter((t):t is string=>!!t))],sectionKey=owner+':'+document.resource.id
      let active=sectionSelections.get(sectionKey);if(!active||!tabs.includes(active))active=tabs[0]
      if(tabs.length){const nav=doc.createElement('nav');nav.dataset.sectionTabs='';nav.className=ui.actions;nav.setAttribute('aria-label','角色配置分组');for(const tab of tabs){const b=button(tab,()=>{sectionSelections.set(sectionKey,tab);fields();get('[data-editor]').scrollTop=0});b.setAttribute('aria-pressed',String(tab===active));nav.append(b)}groups.append(nav)}
      for(const group of definitions){
      const section=doc.createElement(group.advanced?'details':'section'), heading=doc.createElement(group.advanced?'summary':'h4');heading.textContent=group.title;section.append(heading);if(group.tab){section.dataset.sectionPanel=group.tab;section.hidden=group.tab!==active}if(section instanceof HTMLDetailsElement)section.open=expanded.has(group.title)
      if(group.description){const p=doc.createElement('p');p.className=ui.note;p.textContent=group.description;section.append(p)}
      const grid=doc.createElement('div');grid.dataset.fields='';if(group.tab)grid.dataset.singleColumn='';section.append(grid)
      for(const field of group.fields){
        try {
        const invalid = configurationFieldError(field)
        if(invalid)throw new Error(invalid)
        const change=(value:string,redraw=true)=>{if(busy||document.readOnly||field.readOnly)return;try{text.value=port.patch(owner,document,text.value,field.id,value);mark();validate();if(redraw)fields()}catch(e){say(failureMessage(e))}}
        if(['list','map','checklist','table'].includes(field.kind??'')){const box=doc.createElement('div');box.dataset.wide='';const title=doc.createElement('p');title.className=ui.note;title.textContent=field.label;box.append(title);const controls=doc.createElement('div');box.append(controls);mountCollectionControl(controls,field,fieldSignal,!!field.readOnly||!!document.readOnly,change,say);if(field.hint){const hint=doc.createElement('small');hint.textContent=field.hint;box.append(hint)}grid.append(box);continue}
        const label=doc.createElement('label');label.className=ui.field;label.textContent=field.label;if(field.kind==='textarea')label.dataset.wide=''
        const control=doc.createElement(field.kind==='select'?'select':field.kind==='textarea'?'textarea':'input')
        if(control instanceof HTMLInputElement)control.type=field.kind==='password'?'password':field.kind==='number'?'number':field.kind==='toggle'?'checkbox':'text'
        if(control instanceof HTMLSelectElement)for(const [value,label] of field.choices??[]){const option=doc.createElement('option');option.value=value;option.textContent=label;control.append(option)}
        if(control instanceof HTMLSelectElement&&![...control.options].some(o=>o.value===field.value)){const o=doc.createElement('option');o.value=field.value;o.textContent=field.value||'原生默认';control.prepend(o)}
        control.value=field.value;if(control instanceof HTMLInputElement&&field.kind==='toggle')control.checked=field.value==='true';control.setAttribute('aria-label',field.label);control.dataset.field=field.id;const locked=!!field.readOnly||!!document.readOnly,selectable=control instanceof HTMLTextAreaElement||control instanceof HTMLInputElement&&control.type!=='checkbox';if(selectable)control.readOnly=locked;control.dataset.fixed=String(locked&&!selectable);control.disabled=busy||locked&&!selectable
        if(field.kind==='toggle'){label.dataset.toggle='';label.dataset.wide=''}control.addEventListener('change',()=>change(control instanceof HTMLInputElement&&field.kind==='toggle'?String(control.checked):control.value),{signal:fieldSignal});if(field.kind==='toggle')label.prepend(control);else label.append(control)
        if(control instanceof HTMLTextAreaElement||control instanceof HTMLInputElement&&!['checkbox','number'].includes(control.type))control.addEventListener('input',()=>change(control.value,false),{signal:fieldSignal})
        if(field.hint){const hint=doc.createElement('small');hint.textContent=field.hint;label.append(hint)}grid.append(label)
        } catch(error) { mountInvalidConfigurationField(grid,field,displayConfigurationError(error),()=>{get<HTMLDetailsElement>('[data-raw]').open=true;text.focus()},fieldSignal) }
      }groups.append(section)
    }
    }catch(e){get<HTMLDetailsElement>('[data-raw]').open=true;say(`无法显示配置表单：${displayConfigurationError(e)}。请查看下方原始配置文件。`)}
    try { port.mountExtras?.(get('[data-extras]'),owner,document,{content:()=>text.value,changed(value){if(busy||document.readOnly)return;text.value=value;mark();validate()},error:say,signal:fieldSignal,openResource(owner,id,section){if(hasDrafts()){say('请先保存或放弃修改，再切换角色');return}selections.set(owner,id);if(section)sectionSelections.set(owner+':'+id,section);selectCategory(owner)}}) }
    catch(error){const note=doc.createElement('p');note.setAttribute('role','alert');note.textContent=`部分配置内容未能显示：${displayConfigurationError(error)}。原始配置文件仍可查看。`;get('[data-extras]').append(note)}
  }
  const resourceLink = () => {
    const shared=libraryAvailable?library:undefined
    dismissOffer()
    collection?.dispose();collection=undefined
    const host=get('[data-collection-control]'),panel=get('[data-resource-link]')
    panel.replaceChildren()
    const separateFile = port.applicationTargetKind === 'file' && isManagedCategory(category) && port.applicationTargets?.(category).length
    get('[data-library]').hidden=!shared||!port.applyDefinition||category==='skill'||!!current?.resource.rawOnly&&!separateFile
    host.hidden=!shared||!current||!!current.resource.rawOnly||!isManagedCategory(category)||current.resource.origin?.activation==='inactive'
    if(host.hidden||!shared||!current||!isManagedCategory(category))return
    const owner=category,document=current,link=shared.linked(owner,document.resource.id)
    collection=mountConfigurationCollection(host,{
      signal:abort.signal,plan:()=>shared.collectPlan(owner,document),busy:()=>busy||reading||staleRead||recoveries.has(recoveryKey()??''),
      unavailable:()=>hasDrafts()?'请先保存到当前 Agent，或放弃未保存的修改':undefined,
      collect: requestCollection,
    })
    if(link){
      const info=doc.createElement('p')
      info.className=ui.note
      const count=link.applications.length
      info.textContent=shared.isSourceSkill(link.resource)
        ? '来源于当前 Agent 工具目录'
        : '我的资源 · '+link.resource.name+(count ? ' · '+count+' 个应用目标' : '')
      panel.append(info)
      const scopes=resources.filter(r=>shared.linked(owner,r.id)?.resource.id===link.resource.id)
      if(scopes.length>1&&owner!=='skill'){const row=doc.createElement('div');row.className=ui.actions;for(const r of scopes)row.append(button(r.scope,()=>void run(()=>open(r))));panel.append(row)}
      if(link.pending){
        const pendingLabel=doc.createElement('span')
        pendingLabel.dataset.pending='';pendingLabel.textContent='待同步'
        const sync=button('从我的资源载入',()=>void run(async()=>{
          if(hasDrafts())throw new Error('请先保存或放弃修改')
          await applyShared(link.resource)
        }))
        sync.disabled=!!document.readOnly;sync.dataset.fixed=String(sync.disabled)
        panel.append(pendingLabel,sync)
      }
    }
  }
  const applyShared=async(resource:SharedConfigurationResource,applicationTarget?:string)=>{
    if (resource.category === 'mcp') throw new Error('请从“我的资源”中选择此 MCP 进行应用或同步')
    if(!isManagedCategory(category))return
    const shared=await requireLibrary()
    if(shared.isSourceSkill?.(resource))throw new Error('此 Skill 来自 Agent 工具目录（来源资源）；请先在“我的资源”中另存本地副本，再应用副本')
    const destination = applicationTarget && port.applicationTargetKind === 'file' ? undefined : current
    const value=await shared.draft(category,resource,destination,applicationTarget),original={...value,content:value.originalContent??value.content},key=draftKey(category,value.resource)
    if(!resources.some(r=>r.id===value.resource.id))resources.push(value.resource)
    drafts.set(key,{...value,native:original});appliedResources.set(key,resource);selections.set(category,value.resource.id);dirty();get('[data-library-picker]').hidden=true;display(value,original);say('应用草稿已生成；保存后才写入当前目标。原有工具过滤和审批保留在目标配置中。')
  }
  const preferredResource = (items:ConfigurationResource[]) => {
    if(category!=='skill')return items.find(resource=>resource.id===current?.resource.id)??items[0]!
    const remembered=items.map(resource=>skillSelections.get(JSON.stringify([cwd,resource.id]))).find(Boolean)
    return preferredSkillResource(items,items.some(resource=>resource.id===current?.resource.id)?current!.resource.id:remembered)!
  }
  const drawSkillSources = () => {
    const field=get('[data-skill-sources]'),select=get<HTMLSelectElement>('[data-skill-source]')
    const group=category==='skill'&&current?skillResourceGroups(resources).find(items=>items.some(resource=>resource.id===current!.resource.id)):undefined
    const sources=skillResourceSources(group??[])
    field.hidden=sources.length<2
    select.replaceChildren(...sources.map(entries=>{
      const resource=preferredResource(entries)
      const option=doc.createElement('option')
      option.value=resource.id;option.textContent=resource.scope+(resource.source?' · '+resource.source:'')
      option.selected=resource.id===current?.resource.id
      return option
    }))
  }
  const drawList = () => {
    const query=get<HTMLInputElement>('[data-search]').value.toLocaleLowerCase()
    const groups=category==='skill'?skillResourceGroups(resources):libraryAvailable&&library&&isManagedCategory(category)?library.grouped(category,resources):resources.map(resource=>[resource])
    listDrafts.clear()
    const separated=resources.some(resource=>resource.origin?.activation==='inactive'),seen=new Set<string>()
    const sourceGroup=(resource:ConfigurationResource)=>resource.origin?.activation==='inactive'?'inactive':resource.origin?.fact==='effective'?'effective':'declaration'
    const sourceRanks={declaration:0,effective:1,inactive:2},sourceLabels={declaration:'配置声明',effective:'原生启用来源',inactive:'项目声明／未启用／只读'}
    get('[data-list]').replaceChildren(...groups.filter(items=>items.some(r=>[r.name,r.description??'',r.source??'',r.scope].join(' ').toLocaleLowerCase().includes(query))).map(items=>({items,resource:preferredResource(items)})).sort((a,b)=>separated?sourceRanks[sourceGroup(a.resource)]-sourceRanks[sourceGroup(b.resource)]:0).flatMap(({items,resource:r})=>{
      const control=button('',()=>void run(()=>open(r))),heading=doc.createElement('span'),name=doc.createElement('span'),draft=badge(),note=doc.createElement('small')
      control.setAttribute('aria-label',r.name);control.setAttribute('aria-pressed',String(items.some(item=>item.id===(current?.resource.id??selections.get(category as ManagedCategory)))));control.dataset.resourceId=r.id
      heading.dataset.resourceHeading='';name.textContent=r.name;heading.append(name,draft)
      const sources=category==='skill'?skillResourceSources(items):undefined
      const scope=sources&&sources.length>1?`${sources.length} 个来源`:r.scope
      note.textContent=[category==='skill'||category==='agent'?undefined:r.description,scope,library&&isManagedCategory(category)&&library.linked(category,r.id)?'我的资源':port.toolType].filter(Boolean).join(' · ')
      if(isManagedCategory(category))listDrafts.set(control,items.map(item=>draftKey(category as ManagedCategory,item)))
      control.append(heading,note);if(r.issue){const issue=doc.createElement('small');issue.dataset.resourceIssue='';issue.textContent=r.issue.code==='format'?'格式错误':r.issue.code==='invalid'?'设置有误':'读取失败';control.append(issue)}if(!separated)return [control];const group=sourceGroup(r);if(seen.has(group))return [control];seen.add(group);const title=doc.createElement('h4');title.dataset.sourceGroup=group;title.textContent=sourceLabels[group];return [title,control]
    }))
    drawSkillSources();paintDrafts()
  }
  const changeForDocument = (value:ConfigurationDocument) => {
    if(!isManagedCategory(category))return undefined
    const key=savedKey(category,value.resource.id)
    let known=savedStates.get(key)
    if(known&&known.revision!==value.revision){
      savedStates.delete(key);known=undefined
    }
    const received=value.change?.revision===value.revision?value.change:undefined
    return known?.operationId===received?.operationId&&known?.phase==='complete'?known:received??known
  }
  const display = (value:ConfigurationDocument, original=value) => {detailFailure.hidden=true;if(isManagedCategory(category))saveFeedback.bind(savedKey(category,value.resource.id));const change=changeForDocument(value);if(change&&isManagedCategory(category))remember(category,value.resource.id,cwd,change);paintSaved(value===original?change:undefined);saveFeedback.setEditable(!value.readOnly);if(current?.resource.id!==value.resource.id)get<HTMLDetailsElement>('[data-raw]').open=!!value.resource.rawOnly;current=original;text.value=value.content;renderRecovery();get('[data-actions]').hidden=!!value.readOnly;get('[data-new-editor]').hidden=true;get('[data-editor]').hidden=false;get('[data-empty]').hidden=true;get('[data-title]').textContent=value.resource.name;get('[data-read-only]').hidden=!value.readOnly;get('[data-read-only]').textContent=value.readOnlyReason??'只读';text.readOnly=!!value.readOnly||!!value.contentReadOnly;get('[data-source]').hidden=category==='skill';get('[data-source]').textContent=[...new Set([value.path,value.resource.scope,value.resource.source].filter(Boolean))].join(' · ');get('[data-raw] summary').textContent=value.rawTitle??'原始配置文件';get('[data-format]').textContent=value.formatDescription??`原生 ${value.format} · 未知字段在原文件中保留`;get('[data-remove]').textContent=category==='mcp'?'删除连接':category==='skill'&&port.toolType==='codex'?'取消应用（保留安装）':'移除配置';get('[data-remove]').hidden=!!value.resource.rawOnly||!port.remove||value.readOnly===true||value.revision===null||isManagedCategory(category)&&port.canRemove?.(category,original)===false;validate();fields();resourceLink();get('[data-native-actions]').replaceChildren(...(isManagedCategory(category)?port.actions?.(category,original)??[]:[]).map(a=>button(a.label,()=>void run(async()=>{if(drafts.size)throw new Error('请先保存或放弃修改');const result=await a.run();await load(true);if(result?.notice)say(result.notice)}))));drawList()}
  let enrichment: AbortController | undefined, inventoryEnrichment: AbortController | undefined
  const displayIssues = () => {
    if (!isManagedCategory(category)) return
    const nativeIssues = (port.issues?.(category, cwd) ?? []).map(normalizeConfigurationIssue)
    const issues = [...nativeIssues,...current?.issues??[],...(libraryFailure?[{message:libraryFailure,scope:'metadata' as const}]:[])]
    if(!staleRead&&get('[data-common]').dataset.queryState!=='loading')get('[data-common]').dataset.queryState = issues.length ? 'partial' : 'ready'
    get('[data-source-issues]').hidden = !issues.length
    get('[data-source-issues-title]').textContent = `${issues.length} 项来源问题`
    const list = get('[data-source-issues-list]'); list.replaceChildren()
    for (const issue of issues) { const item = doc.createElement('li'); item.textContent = (issue.path&&!issue.message.includes(issue.path)?issue.path+'：':'')+issue.message;const resource=issue.resourceId?resources.find(resource=>resource.id===issue.resourceId):undefined;if(resource)item.append(button('查看配置',()=>void run(()=>open(resource))));list.append(item) }
    if(issues.length)list.append(button('重新读取',()=>void load(true)))
    if(!resources.length&&!current&&nativeIssues.length)get('[data-empty]').textContent=port.readState?.(category,cwd)==='failed'?'配置读取失败，暂时无法显示列表。':'未发现可查看的配置，部分内容未能读取。'
  }
  const open = async (resource:ConfigurationResource) => {if(newDraft){say('请先完成或取消新增配置。');return}if(!isManagedCategory(category))return;const owner=category,directory=cwd,epoch=queryEpoch,selection=++detailEpoch;let rebindError:string|undefined
    if(current)histories.set(savedKey(owner,current.resource.id,directory),{document:current,readAt:listReadAt??new Date().toISOString()})
    selections.set(owner,resource.id);current=undefined;extrasAbort?.abort();get('[data-editor]').hidden=true;detailFailure.hidden=true;get('[data-empty]').hidden=false;get('[data-empty]').textContent='正在读取 '+resource.name+'…';drawList()
    try {
    try { await rebindDraft(owner, resource) } catch(error) { rebindError=failureMessage(error) }
    const draft=drafts.get(draftKey(owner,resource)),value=draft??await port.read(owner,resource,directory);if(abort.signal.aborted||owner!==category||directory!==cwd||epoch!==queryEpoch||selection!==detailEpoch)return;selections.set(owner,resource.id);if(owner==='skill'){const group=skillResourceGroups(resources).find(items=>items.some(item=>item.id===resource.id))??[resource];for(const item of group)skillSelections.set(JSON.stringify([directory,item.id]),resource.id)}detailFailure.hidden=true;staleNote.hidden=!staleRead;display(value,draft?draft.native as ConfigurationDocument:value);displayIssues();if(rebindError)say(rebindError);enrichment?.abort();if(!draft&&port.enrich){enrichment=new AbortController();const signal=AbortSignal.any([abort.signal,enrichment.signal]);void port.enrich(owner,value,directory,signal).then(next=>{if(signal.aborted||owner!==category||directory!==cwd||epoch!==queryEpoch||current!==value)return;if(!drafts.has(draftKey(owner,resource))&&text.value===value.content)display(next);displayIssues()}).catch(error=>{if(!signal.aborted)say(displayConfigurationError(error))})}
    }catch(error){if(abort.signal.aborted||owner!==category||directory!==cwd||epoch!==queryEpoch||selection!==detailEpoch)return;get('[data-empty]').hidden=true;detailFailure.hidden=false;const title=doc.createElement('h3'),message=doc.createElement('p');title.textContent=resource.name;message.setAttribute('role','alert');const reason=displayConfigurationError(error);message.textContent='无法读取内容：'+reason;detailFailure.replaceChildren(title,message,button('重试',()=>void run(()=>open(resource))));const previous=histories.get(savedKey(owner,resource.id,directory));if(previous)detailFailure.append(button('查看上次内容',()=>{if(detailFailure.querySelector('textarea'))return;const label=doc.createElement('p'),snapshot=doc.createElement('textarea');label.textContent='上次读取 · '+previous.readAt+' · 只读';snapshot.readOnly=true;snapshot.value=previous.document.content;snapshot.setAttribute('aria-label','上次读取的内容');detailFailure.append(label,snapshot)}));displayIssues();say(`${resource.name} 读取失败：${reason}`)}
  }
  get<HTMLSelectElement>('[data-skill-source]').addEventListener('change',event=>{
    const id=(event.target as HTMLSelectElement).value,resource=resources.find(item=>item.id===id)
    if(resource&&category==='skill')void run(async()=>{try{await open(resource)}finally{drawSkillSources()}})
  },{signal:abort.signal})
  const setupCreation = (owner:ManagedCategory) => {
    if (newDraft || !get('[data-new-editor]').hidden) return
    get('[data-library]').hidden=!libraryAvailable||!library||!port.applyDefinition||owner==='skill';get('[data-library-picker]').hidden=true;const creation=port.creation?.(owner),form=get<HTMLFormElement>('[data-create]'),enabled=!!port.create&&port.canCreate?.(owner)!==false
    get('[data-add]').textContent='＋ '+(creation?.title??'添加配置');get('[data-add]').hidden=!enabled||!creation;get<HTMLButtonElement>('[data-add]').disabled=busy||reading;get('[data-new-editor]').hidden=true
    ;(creation?get('[data-new-editor]'):get('aside')).append(form);form.hidden=!enabled||!!creation
    get('[data-create-title]').hidden=!creation;get('[data-create-title]').textContent=creation?.title??''
    get('[data-create-label]').textContent=creation?.nameLabel??'新资源标识';get<HTMLInputElement>('[data-key]').setAttribute('aria-label',creation?.nameLabel??'新资源标识')
    const keyInput=get<HTMLInputElement>('[data-key]');keyInput.readOnly=creation?.id!==undefined;keyInput.defaultValue=creation?.id??'';keyInput.value=creation?.id??''
    get('[data-create-submit]').textContent=creation?'继续配置':'添加配置';get('[data-create-cancel]').hidden=!creation;get('[data-create-fields]').replaceChildren()
    for(const f of creation?.fields??[]){const label=doc.createElement('label');label.className=ui.field;label.textContent=f.label;const input=doc.createElement(f.kind==='select'?'select':'input');input.setAttribute('aria-label',f.label);input.dataset.createField=f.id
      if(input instanceof HTMLSelectElement)for(const [value,title] of f.choices??[]){const o=doc.createElement('option');o.value=value;o.textContent=title;input.append(o)}else input.required=true
      input.value=f.value;label.append(input);if(f.hint){const note=doc.createElement('small');note.textContent=f.hint;label.append(note)}get('[data-create-fields]').append(label)
    }
    form.reset()
  }
  const unsupported = (reason:string) => {resources=[];current=undefined;drawList();get('[data-editor]').hidden=true;get('[data-new-editor]').hidden=true;get('[data-create]').hidden=true;get('[data-add]').hidden=true;get('[data-library]').hidden=true;get('[data-empty]').hidden=false;get('[data-empty]').textContent=reason}
  const inventorySummary = (owner: ManagedCategory) => {
    const skills=resources.filter(resource=>resource.skill),skillCounts=skillInventoryCounts(skills)
    return owner==='skill'&&skills.length?`Skill ${skillCounts.count} 项${skillCounts.sources>skillCounts.count?` · ${skillCounts.sources} 个来源`:''}${resources.length>skills.length?` · 配置 ${resources.length-skills.length} 项`:''} · ${listReadAt}`:`${resources.some(r=>r.origin?.activation==='inactive')?`项目声明／未启用 ${resources.filter(r=>r.origin?.activation==='inactive').length} 项 · `:''}配置 ${resources.filter(r=>(!r.origin||r.origin.fact==='declaration')&&r.origin?.activation!=='inactive').length} 项${resources.some(r=>r.origin?.fact==='effective')?` · 原生发现 ${resources.filter(r=>r.origin?.fact==='effective').length} 项`:''} · ${listReadAt}`
  }
  const load = async (fresh=false) => {
    if(routeConfiguration(port,category).kind!=='shared'){scheduleRead(fresh);return}
    if(!isManagedCategory(category))return
    fresh ||= freshRequested || category === 'skill'
    freshRequested = false
    if(!hasDrafts()&&pendingDirectory!==undefined){cwd=pendingDirectory;pendingDirectory=undefined;selections.clear();native?.setWorkingDirectory?.(cwd)}
    const owner=category,directory=cwd,epoch=++queryEpoch,active=()=>!abort.signal.aborted&&epoch===queryEpoch&&owner===category&&directory===cwd
    if(category==='mcp'&&port.observationMode==='automatic')void inspectNative(fresh)
    enrichment?.abort();inventoryEnrichment?.abort();reading=true;pending(busy);get('[data-common]').dataset.queryState='loading';get('[data-source-issues]').hidden=true
    say(listReadAt?`读取中 · 上次结果 ${listReadAt}`:'正在读取配置…')
    loadingOwner=epoch
    const libraryRead = ++libraryEpoch, binding = port
    const libraryActive = () => !abort.signal.aborted && libraryRead === libraryEpoch &&
      binding === port && owner === category && directory === cwd
    libraryAvailable=!catalog;libraryFailure=undefined;if(current)resourceLink()
    if (catalog) void (async () => {
      await checkLibrary()
      if (!libraryActive()) return
      const owned = library ? configurationLibrary(binding, catalog.client, catalog.target) : undefined
      if (owned) await owned.read()
      if (!libraryActive()) return
      library = owned
      libraryAvailable = true
      get('[data-library]').hidden = !library || !binding.applyDefinition || owner === 'skill'
      drawList()
      if (current) resourceLink()
      displayIssues()
      validate()
      pending(busy)
    })().catch(error => {
      if (!libraryActive()) return
      libraryAvailable = false
      libraryFailure = '公共资源库读取失败：' + displayConfigurationError(error)
      get('[data-library]').hidden = true
      get('[data-collection-control]').hidden = true
      displayIssues()
      validate()
      pending(busy)
    })
    try{
      const result=await port.list(owner,directory,fresh)
      if(!active())return
      resources=[...result];staleRead=false;staleNote.hidden=true;detailFailure.hidden=true;listReadAt=new Date().toISOString();get('[data-common]').dataset.readAt=listReadAt;get('[data-common]').dataset.queryState='ready';needsReload=false
      for(const [key,draft] of drafts)if(key.startsWith(owner+':')&&!resources.some(r=>r.id===draft.resource.id))resources.push(draft.resource)
      current=undefined;get('[data-editor]').hidden=true;get('[data-empty]').hidden=false;get('[data-empty]').textContent=resources.length?'选择左侧配置。':'当前范围暂无配置。';setupCreation(owner);drawList();say(inventorySummary(owner), 'transient')
      if(active())displayIssues()
      const requested = owner === 'mcp' ? requestedMcp : undefined
      if (requested) {
        if (!resources.some(row => row.id === requested)) {
          get('[data-empty]').textContent = '未找到刚才应用的 MCP 连接，请刷新或在左侧选择其他连接。'
          return
        }
        selections.set(owner, requested)
        requestedMcp = undefined
      }
      const selected=resources.find(r=>r.id===selections.get(owner))??(owner==='skill'&&resources.length?preferredResource(skillResourceGroups(resources)[0]!):resources[0]);if(selected){try{await open(selected)}catch(error){if(active())say(`${selected.name} 读取失败：${failureMessage(error)}`)}}
      if(active()&&port.enrichList){
        inventoryEnrichment=new AbortController()
        const signal=AbortSignal.any([abort.signal,inventoryEnrichment.signal])
        void port.enrichList(owner,directory,signal).then(async next=>{
          if(signal.aborted||!active())return
          if(next){resources=[...next];for(const [key,draft] of drafts)if(key.startsWith(owner+':')&&!resources.some(row=>row.id===draft.resource.id))resources.push(draft.resource);drawList();if(!hasDrafts())say(inventorySummary(owner), 'transient');if(!current&&resources[0])await open(owner==='skill'?preferredResource(skillResourceGroups(resources)[0]!):resources[0])}
          if(active())displayIssues()
        }).catch(error=>{if(!signal.aborted&&active())say(failureMessage(error))})
      }
    }catch(error){if(active()){staleRead=true;get('[data-common]').dataset.queryState='error';staleNote.hidden=!listReadAt;staleNote.textContent=listReadAt?'上次读取 · '+listReadAt:'';if(!resources.length)get('[data-empty]').textContent='配置读取失败，请查看错误后重试。';say(`读取失败：${displayConfigurationError(error)}${listReadAt?` · 上次结果 ${listReadAt}`:''}`)}}
    finally{if(active()){if(loadingOwner===epoch)clearLoading();reading=false;pending(busy)}}
  }
  let readQueued=false
  const scheduleRead = (fresh=false) => {
    freshRequested ||= fresh
    if(readQueued)return
    readQueued=true
    queueMicrotask(()=>{
      readQueued=false
      if(abort.signal.aborted||busy)return
      const route=routeConfiguration(port,category)
      if(route.kind==='empty'){clearLoading();unsupported(route.reason??unsupportedConfigurationCategoryMessage);return}
      if(route.kind==='shared'){if(!reading&&(needsReload||freshRequested))void load();return}
      clearLoading()
      const fresh=freshRequested;freshRequested=false
      native??=mountNative(get('[data-native-editor]'),{...context,setDirty(v){nativeDirty=v;dirty()}})
      if(cwd)native.setWorkingDirectory?.(cwd)
      if(fresh&&!hasDrafts())native.invalidate?.()
      native.selectCategory(category);native.activate(fresh&&!hasDrafts());paintDrafts()
      get('[data-native-tool]').textContent=(port.toolType??port.target)+' · 原生配置';get('[data-native-choose]').hidden=true;get('[data-native-choices]').hidden=true;get('[data-native-collection-control]').hidden=true
      nativeCollection?.dispose();nativeCollection=undefined
      const owner=category,epoch=queryEpoch
      libraryAvailable=!catalog
      void checkLibrary().then(async()=>{
        const candidate=library&&catalog?configurationLibrary(port,catalog.client,catalog.target):undefined
        if(candidate)await candidate.read()
        if(abort.signal.aborted||category!==owner||epoch!==queryEpoch)return
        library=candidate
        libraryAvailable=true
        const enabled=!!library&&native?.resourceCategories?.some(resource=>resource===owner)===true
        get('[data-native-choose]').hidden=!enabled||!native?.applyResource
        get('[data-native-collection-control]').hidden=!enabled||!native?.resourceDefinition
        if(enabled)nativeCollection=mountConfigurationCollection(get('[data-native-collection-control]'),{
          signal:abort.signal,native:true,busy:()=>busy||native?.isBusy()===true,
          unavailable:()=>hasDrafts()?'请先保存到当前 Agent，或放弃未保存的修改':undefined,
          plan:async()=>{
            if(!library || !native?.resourceDefinition)throw new Error('当前适配器不支持资源添加判定')
            const {nativeId,definition}=native.resourceDefinition()
            return library.planDefinition(nativeId, definition)
          },
          collect: requestCollection,
        })
      }).catch(error=>{if(!abort.signal.aborted&&epoch===queryEpoch)say(`我的资源读取失败：${failureMessage(error)}`)})
    })
  }
  let requestedMcp: string | undefined
  const selectCategory = (next:AgentCategory, nativeId?: string) => {if(newDraft){say('请先完成或取消新增配置。');return}if(busy||native?.isBusy())return
    detailFailure.hidden=true;staleNote.hidden=true;staleRead=false;++detailEpoch;++libraryEpoch
    const route=routeConfiguration(port,next)
    requestedMcp = next === 'mcp' && !hasDrafts() ? nativeId : undefined
    dismissOffer()
    nativeCollection?.dispose();nativeCollection=undefined
    category=next;get('[data-common]').hidden=route.kind==='native';get('[data-native]').hidden=route.kind!=='native'
    for(const b of get('[data-tabs]').querySelectorAll<HTMLButtonElement>('button'))b.setAttribute('aria-pressed',String(b.dataset.category===next))
    clearLoading();paintSaved();++queryEpoch;needsReload=true;enrichment?.abort();inventoryEnrichment?.abort();reading=false;resources=[];current=undefined;listReadAt=undefined;extrasAbort?.abort();get('[data-editor]').hidden=true;get('[data-empty]').hidden=false;get('[data-empty]').textContent='读取中…';get('[data-list]').replaceChildren();drawObservation()
    if(route.kind==='empty'){get('[data-common]').dataset.queryState='unsupported';unsupported(route.reason??unsupportedConfigurationCategoryMessage);return}
    scheduleRead()}
  get('[data-tabs]').append(...agentCategories.map(item=>{const label=item==='mcp'?'MCP':item[0].toUpperCase()+item.slice(1),b=button(label,()=>selectCategory(item));b.dataset.category=item;b.setAttribute('aria-label',label);b.append(badge());return b}));get('[data-target]').textContent=port.target
  const nativeApplied=new Map<string,SharedConfigurationResource>()
  let nativeSnapshotKey=''
  const nativeChanges=new MutationObserver(()=>{
    if(!nativeCollection||nativeDirty||native?.isBusy())return
    let key:string
    try{key=JSON.stringify(native?.resourceDefinition?.())}catch(error){key='error:'+(failureMessage(error))}
    if(key!==nativeSnapshotKey){dismissOffer();nativeSnapshotKey=key;void nativeCollection.refresh()}
  })
  nativeChanges.observe(get('[data-native-editor]'),{childList:true,subtree:true,characterData:true})
  abort.signal.addEventListener('abort',()=>nativeChanges.disconnect(),{once:true})
  viewResources.addEventListener('click',async()=>{
    if(!context.navigation||viewResources.disabled)return
    viewResources.disabled=true
    try { await context.navigation.go(viewResources.dataset.destination!) }
    catch(error){
      if(!abort.signal.aborted && !viewResources.hidden){
        say('资源已保存，无法打开「我的资源」：'+(failureMessage(error)))
        viewResources.hidden=false
      }
    } finally { viewResources.disabled=false }
  },{signal:abort.signal})
  get('[data-native-choose]').addEventListener('click',()=>void run(async()=>{
    if(category==='mcp')throw new Error('请从“我的资源”中选择 MCP 进行应用')
    if(!catalog||!native?.applyResource)throw new Error('当前适配器不支持资源应用');if(hasDrafts()||native.isBusy())throw new Error('请先保存或放弃原生草稿');await requireLibrary();const state=await catalog.client.read(),choices=state.resources.filter(r=>r.category===category&&r.toolType===port.toolType),box=get('[data-native-choices]');box.hidden=false;box.replaceChildren(...choices.map(r=>button(`${r.name} · ${r.toolType}`,()=>void run(async()=>{if(hasDrafts()||native!.isBusy())throw new Error('请先保存或放弃原生草稿');await requireLibrary();const snapshot=native!.resourceDefinition!();native!.applyResource!(r);nativeApplied.set(JSON.stringify([snapshot.definition.category,snapshot.nativeId]),r);box.hidden=true;say('应用草稿已生成；通过原生编辑器保存到当前 Agent。')}))));if(!choices.length)box.replaceChildren(emptyState('暂无匹配工具类型的资源。','可先将当前配置添加到我的资源，再在其他目标中复用。'))
  }),{signal:abort.signal})
  get('[data-native-editor]').addEventListener('configuration-resource-saved',()=>void run(async()=>{
    if(!catalog||!native?.resourceDefinition)return
    dismissOffer()
    const snapshot = native.resourceDefinition(), snapshotKey = JSON.stringify(snapshot)
    const { nativeId, definition } = snapshot, key = JSON.stringify([definition.category, nativeId])
    const previous = nativeCollection?.plan
    await checkLibrary()
    if(libraryStatus?.state==='legacy'){
      const applied=nativeApplied.get(key);nativeApplied.delete(key)
      if(applied)throw new Error('原生配置已保存，但我的资源需要升级，应用关系尚未登记；请升级后重新核对')
      return
    }
    const applied=nativeApplied.get(key);nativeApplied.delete(key)
    if (!library) return
    const state = await library.read()
    if (applied) {
      if (!state.revision) throw new Error('原生配置已保存，但资源目录已不存在')
      if (definition.category === 'mcp') throw new Error('原生保存不会接管 MCP，请从“我的资源”确认应用')
      await catalog.client.bind({resourceId:applied.id,target:catalog.target,category:definition.category,nativeId,appliedRevision:applied.revision},state.revision)
      await library.read()
    }
    if (!nativeCollection || JSON.stringify(native.resourceDefinition()) !== snapshotKey) return
    nativeSnapshotKey = snapshotKey
    void suggestUpdate(nativeCollection.refresh(), previous)
  }),{signal:abort.signal,capture:true})
  get('[data-library]').addEventListener('click',()=>void run(async()=>{
    if (category==='mcp') { say('请从“我的资源”中选择 MCP 进行应用或同步'); return }
    if(!isManagedCategory(category))return;if(hasDrafts())throw new Error('请先保存或放弃修改');const shared=await requireLibrary();await shared.read();get('[data-library-picker]').hidden=false
    const owner=category,targets=[...port.applicationTargets?.(owner)??[]],select=get<HTMLSelectElement>('[data-apply-target]')
    const pickFile=port.applicationTargetKind==='file'&&targets.length>0
    get('[data-apply-target-title]').textContent=pickFile?'写入文件':'应用角色'
    if(pickFile)targets.unshift(['','请选择写入文件'])
    select.replaceChildren(...targets.map(([value,label])=>{const o=doc.createElement('option');o.value=value;o.textContent=label;return o}));get('[data-apply-target-label]').hidden=!targets.length
    const choices=shared.choices(owner);get('[data-library-choices]').replaceChildren(...choices.map(r=>{
      const choice=button('',()=>void run(async()=>{if(hasDrafts())throw new Error('请先保存或放弃修改');if(pickFile&&!select.value)throw new Error('请选择写入文件');await applyShared(r,select.value||undefined)}))
      const name=doc.createElement('span');name.dataset.choiceName='';name.textContent=r.name
      const badge=doc.createElement('span');badge.dataset.choiceBadge='';badge.textContent=r.toolType??'通用'
      const note=doc.createElement('small');note.textContent=r.description||r.category
      choice.setAttribute('aria-label',`${r.name} · ${r.toolType??'通用'}`);choice.append(name,badge,note);return choice
    }))
    if(!choices.length)get('[data-library-choices]').replaceChildren(emptyState('我的资源中暂无适用于此工具的资源。','可先将已有配置添加到我的资源；已添加的资源请从「我的资源」管理。'))
  }),{signal:abort.signal})
  get('[data-library-cancel]').addEventListener('click',()=>{get('[data-library-picker]').hidden=true},{signal:abort.signal})
  get('[data-reload]').addEventListener('click',()=>{if(busy)return;if(newDraft||nativeDirty){say('请先完成或取消新增配置，或处理原生编辑器的草稿。');return}invalidate();scheduleRead(true)},{signal:abort.signal})
  get('[data-search]').addEventListener('input',drawList,{signal:abort.signal})
  text.addEventListener('input',()=>{if(current?.readOnly||current?.contentReadOnly){text.value=current.content;return}mark();validate();fields()},{signal:abort.signal})
  const submit = async (owner: ManagedCategory, original: ConfigurationDocument, submitted: string, reviewing: boolean) => {
    const directory = cwd, key = draftKey(owner, original.resource), editorContent = text.value, binding = port
    await binding.validate(owner, original, submitted)
    const applied = appliedResources.get(key)
    await checkLibrary()
    if(catalog&&!libraryAvailable)throw new Error('公共资源信息尚未读取，暂时不能保存。修改已保留，请重试读取。')
    if(staleRead)throw new Error('当前显示的是上次读取的内容，请重新读取后保存。')
    if(applied&&libraryStatus?.state==='legacy')throw legacyLibraryUpgradeError(libraryStatus)
    const keptSnapshot = !applied && library?.linked(owner, original.resource.id)?.via === 'provenance'
    const recoveryId=savedKey(owner,original.resource.id,directory)
    if (binding !== port || pendingBinding || directory !== cwd || owner !== category || current?.resource.id !== original.resource.id || abort.signal.aborted)
      throw new Error('配置目标已变化，草稿已保留。请重新核对。')
    const accept=(saved:ConfigurationDocument,checked:boolean,operationId?:string)=>{
      conflicts.delete(recoveryId);recoveries.delete(recoveryId);renderRecovery()
      const later=text.value!==editorContent?text.value:undefined
      if(checked&&(applied||library?.linked(owner,original.resource.id)))saved={...saved,saveNotice:'配置已保存，我的资源关联尚未核对，请在我的资源入口核对。'}
      drafts.delete(key);draftOwners.delete(key)
      if(!checked)appliedResources.delete(key)
      let change=saved.change??savedConfiguration({...port.context??{tool:port.toolType??port.target,instance:port.target,scope:'user'},cwd:directory},owner,saved.revision,operationId)
      if(keptSnapshot)change={...change,reason:change.reason+'；我的资源仍是上次快照'}
      if(saved.saveNotice)change={...change,state:'unconfirmed',reason:saved.saveNotice,evidence:[]}
      saved.change=change;remember(owner,saved.resource.id,directory,change)
      const index=resources.findIndex(resource=>resource.id===saved.resource.id);if(index<0)resources.push(saved.resource);else resources[index]=saved.resource
      needsReload=true
      const previous = collection?.plan
      display(saved)
      if(later!==undefined){text.value=later;mark();validate();fields()}
      dirty();say('');saveFeedback.success(JSON.stringify([change.operationId,change.revision]),{pendingEdits:later!==undefined,notice:later!==undefined?'上次提交已保存，当前还有未保存的修改。':saved.saveNotice,extra:keptSnapshot?'我的资源仍是上次快照。':undefined})
      if (collection && !checked && !saved.saveNotice && !saved.sharedSkillEdit && later === undefined && (applied || submitted !== original.content)) {
        void suggestUpdate(collection.ready, previous)
      }
    }
    const failed=(error:unknown)=>{
      const message=displayConfigurationError(error)
      if(isConfigurationSaveUnconfirmedError(error)&&error.changed){
        recoveries.delete(recoveryId);renderRecovery();say(message)
      }else if(isConfigurationFollowupError(error)||isConfigurationSaveUnconfirmedError(error)&&error.recover){
        const retry=isConfigurationFollowupError(error)?error.retry:error.recover!
        recoveries.set(recoveryId,{message,label:isConfigurationFollowupError(error)?'重试更新关联':'检查保存结果',retry:async()=>{try{accept(await retry(),false);renderRecovery()}catch(next){failed(next)}}})
        if(isConfigurationFollowupError(error)){drafts.delete(key);draftOwners.delete(key);dirty();if(current===original){display(error.document);paintSaved(error.document.change);original=error.document}}
        renderRecovery();say(message)
      }else {if(isConfigurationSaveRejectedError(error)){recoveries.delete(recoveryId);renderRecovery()}say('保存未完成：'+message);const recovery=recoveries.get(recoveryId);if(recovery){recovery.message=message;renderRecovery()}}
    }
    await saveFeedback.save({key:savedKey(owner,original.resource.id,directory),content:()=>text.value,
      onConflict:owner === 'agent' && binding.conflictFields && original.path && original.revision ? () => {
        if (!conflicts.has(recoveryId)) conflicts.set(recoveryId, { edits: new Map(), previous: new Map() })
        renderRecovery()
      } : undefined,
      isCurrent:()=>binding===port&&cwd===directory&&category===owner&&current?.resource.id===original.resource.id,
      write:()=>library?library.save(owner,original,submitted,applied,{cwd:directory}):port.save(owner,original,submitted),check:port.checkSave,
      previousResolved:message=>say(message),
      handleError:error=>{
        if (isConfigurationFollowupError(error) || !port.checkSave && isConfigurationSaveUnconfirmedError(error) && error.recover) {
          if (isConfigurationFollowupError(error)) conflicts.delete(recoveryId)
          failed(error); return true
        }
        if (isSaveConflict(error) || reviewing && !isConfigurationSaveUnconfirmedError(error)) throw error
        return false
      },
      read:async()=>{const disk=await port.read(owner,original.resource,directory);if(disk.resource.id!==original.resource.id||disk.path!==original.path||disk.readOnly)throw new Error('配置来源已变化');return disk},
      accept,rebase:disk=>{const draft=text.value;display(disk);text.value=draft;mark();validate();fields()},
    })
  }
  const reviewConflict = async (owner: ManagedCategory, original: ConfigurationDocument, key: string) => {
    const review = conflicts.get(key) ?? { edits: new Map<string, string>(), previous: new Map<string, string>() }
    conflicts.set(key, review)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    cancelDialog = cancel
    try {
      await compareConfiguration(container, {
        signal: AbortSignal.any([abort.signal, controller.signal]), port, category: owner, directory: cwd,
        original, draft: text.value, review,
        save: (disk, content) => submit(owner, disk, content, true),
      })
    } finally {
      if (cancelDialog === cancel) cancelDialog = undefined
      if (!abort.signal.aborted) renderRecovery()
    }
  }
  get('[data-save]').addEventListener('click', () => void run(async () => {
    if (!current || !isManagedCategory(category)) return
    const owner = category, key = savedKey(owner, current.resource.id)
    if (await saveFeedback.checkPending(key)) return
    const rebound = await rebindDraft(owner, current.resource)
    if (rebound) current = rebound
    if (!conflicts.has(key)) {
      try { return await submit(owner, current, text.value, false) }
      catch (error) {
        if (!isSaveConflict(error) || !port.conflictFields || owner !== 'agent' || !current.revision || !current.path || pendingBinding) throw error
      }
    }
    await reviewConflict(owner, current, key)
  }, true), { signal: abort.signal })
  get('[data-discard]').addEventListener('click',()=>{if(!current||busy||!isManagedCategory(category))return
    if(reading){readingMessage();return}
    const owner=category,directory=cwd,original=current,key=draftKey(owner,original.resource),epoch=++queryEpoch
    enrichment?.abort();inventoryEnrichment?.abort()
    void run(async()=>{
      const conflictKey = savedKey(owner, original.resource.id, directory)
      if (conflicts.has(conflictKey) && !await confirmAction({ signal: abort.signal, title: '放弃未保存的修改？',
        message: '将重新读取最新文件，当前草稿和核对中的修改会丢失。', confirmText: '放弃并重新读取', focusCancel: true })) return
      const listed=await port.list(owner,directory,true)
      const unsaved=!original.revision&&!listed.some(row=>row.id===original.resource.id)
      const target=unsaved?listed[0]:listed.find(row=>row.id===original.resource.id)??original.resource
      const disk=target?await port.read(owner,target,directory):undefined
      if(abort.signal.aborted||epoch!==queryEpoch||category!==owner||cwd!==directory||current!==original)return
      if(!unsaved&&(!disk||disk.resource.id!==original.resource.id||disk.path!==original.path))throw new Error('配置来源已变化，草稿保留，请重新检查来源。')
      if(disk)display(disk)
      else{current=undefined;get('[data-editor]').hidden=true;get('[data-empty]').hidden=false}
      conflicts.delete(conflictKey);recoveries.delete(conflictKey);renderRecovery();saveFeedback.forget();appliedResources.delete(key);drafts.delete(key);draftOwners.delete(key);dirty();paintDrafts();say('已放弃当前修改。', 'transient')
      resources=[...listed];for(const [id,draft]of drafts)if(id.startsWith(owner+':')&&!resources.some(row=>row.id===draft.resource.id))resources.push(draft.resource);drawList()
    })
  },{signal:abort.signal})
  get('[data-remove]').addEventListener('click',()=>void run(async()=>{
    if(!current||!isManagedCategory(category)||!port.remove)return
    if(hasDrafts())throw new Error('请先保存或放弃修改')
    const owner=category,document=current,binding=port,directory=cwd,confirmation=new AbortController()
    const cancel=()=>confirmation.abort();cancelDialog=cancel;abort.signal.addEventListener('abort',cancel,{once:true})
    const applicable=()=>!confirmation.signal.aborted&&binding===port&&directory===cwd&&owner===category&&current?.resource.id===document.resource.id&&current.revision===document.revision&&!pendingBinding
    const cancelling=owner==='mcp'||owner==='skill'&&port.toolType==='codex'
    try{
      const removed=await confirmConfigurationRemoval(container,{
        signal:confirmation.signal,title:`${cancelling?'取消应用':'移除配置'}「${document.resource.name}」？`,
        message:owner==='skill'&&port.toolType==='codex'?'将停用此 Skill，保留本机安装文件。':owner==='mcp'?'将从当前工具配置中移除这个 MCP。':'将从当前工具中移除此配置。',
        detail:libraryAvailable&&library?.linked(owner,document.resource.id)?'公共资源中的定义会保留。':undefined,
        confirmText:cancelling?'确认取消应用':'确认移除',pendingText:cancelling?'正在取消应用…':'正在移除…',
        async remove(){
          if(!applicable())throw new Error('配置目标已变化，请重新选择配置')
          if(document.readOnly||document.resource.rawOnly||document.revision===null||binding.canRemove?.(owner,document)===false)throw new Error('当前配置不可移除')
          await checkLibrary()
          if(!applicable())throw new Error('配置目标已变化，请重新选择配置')
          if(staleRead||!libraryAvailable)throw new Error('配置信息未能完整读取，请重新读取后移除')
          let change=library?await library.remove(owner,document):await binding.remove!(owner,document)
          if(!applicable())return
          change??=savedConfiguration({...binding.context??{tool:binding.toolType??binding.target,instance:binding.target,scope:'user'},cwd:directory},owner,null)
          await load(true)
          if(confirmation.signal.aborted)return
          const removed=cancelling?`已取消「${document.resource.name}」的应用`:`已移除「${document.resource.name}」`
          if(get('[data-common]').dataset.queryState==='error'){
            change=loadingResult(change,'unconfirmed','配置移除完成，后续读取失败')
            say(`${removed}，但列表刷新失败。请重新读取配置。`)
          }else say(configurationSaveLabel(change.state).replace('已保存',removed),change.state==='verified'&&change.phase!=='checking'?'transient':undefined)
          get('[data-status-message]').dataset.details=configurationChangeDetails(change)
        },
      })
      if(removed)requestAnimationFrame(()=>{if(!abort.signal.aborted)container.querySelector<HTMLButtonElement>('[data-list] [aria-pressed=true]')?.focus()})
    }finally{abort.signal.removeEventListener('abort',cancel);if(cancelDialog===cancel)cancelDialog=undefined}
  }).then(()=>{if(!abort.signal.aborted&&needsReload)scheduleRead()}),{signal:abort.signal})
  get('[data-add]').addEventListener('click',()=>{if(busy||reading)return;if(drafts.size){say('请先保存或放弃现有草稿，再添加配置。');return}++queryEpoch;inventoryEnrichment?.abort();enrichment?.abort();get('[data-new-editor]').hidden=false;get('[data-create]').hidden=false;get('[data-editor]').hidden=true;get('[data-empty]').hidden=true;get<HTMLInputElement>('[data-key]').focus()},{signal:abort.signal})
  get('[data-create]').addEventListener('input',()=>{if(isManagedCategory(category)&&port.creation?.(category)){newDraft=true;dirty()}},{signal:abort.signal})
  get('[data-create-cancel]').addEventListener('click',()=>{newDraft=false;creationOwner=undefined;dirty();get('[data-new-editor]').hidden=true;if(current){get('[data-editor]').hidden=false}else get('[data-empty]').hidden=false;if(needsReload)scheduleRead(true)},{signal:abort.signal})
  get('[data-create]').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{if(!isManagedCategory(category)||!port.create)return;if(creationOwner&&!sameOwner(creationOwner,port.context))throw new Error('配置目录或归属已变化；新增输入保留，请导出后重新选择目标');if(drafts.size)throw new Error('请先保存或放弃现有草稿，再添加配置');const values=Object.fromEntries([...get('[data-create-fields]').querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-create-field]')].map(c=>[c.dataset.createField!,c.value]));const value=await port.create(category,get<HTMLInputElement>('[data-key]').value.trim(),values);newDraft=false;creationOwner=undefined;const original={...value,content:value.originalContent??value.content};if(!resources.some(r=>r.id===value.resource.id))resources.push(value.resource);drafts.set(draftKey(category,value.resource),{...value,native:original});selections.set(category,value.resource.id);dirty();display(value,original);say('新配置草稿；保存后写入目标。')})},{signal:abort.signal})
  pending(false);drawObservation()
  const invalidate = () => { cancelDialog?.();dismissOffer();saveFeedback.clear();freshRequested=true;needsReload=true;++queryEpoch;++libraryEpoch;clearLoading();reading=false;enrichment?.abort();inventoryEnrichment?.abort();native?.invalidate?.() }
  const sameOwner = (left: ConfigurationPort['context'], right: ConfigurationPort['context']) => Boolean(left?.configRoot && right?.configRoot && left.tool===right.tool && left.instance===right.instance && left.entry===right.entry && left.configRoot===right.configRoot && left.scope===right.scope)
  const rebindDraft = async (owner: ManagedCategory, resource: ConfigurationResource) => {
    const key=draftKey(owner,resource),draft=drafts.get(key)
    if(!draft || !draftOwners.has(key))return
    if(!sameOwner(draftOwners.get(key),port.context))throw new Error('配置目录或归属已变化；草稿保留，可导出后重新选择目标')
    const binding=port,epoch=queryEpoch,original=draft.native as ConfigurationDocument
    const disk=await binding.read(owner,resource,cwd)
    if(abort.signal.aborted||port!==binding||epoch!==queryEpoch)throw new Error('配置目标再次变化，草稿仍保留')
    if(disk.path!==original.path||disk.revision!==original.revision||disk.content!==original.content||disk.readOnly||disk.contentReadOnly||disk.resource.id!==original.resource.id||disk.resource.scope!==original.resource.scope||disk.resource.source!==original.resource.source)throw new Error('配置文件或归属已变化，草稿存在冲突；请核对或导出草稿，不能直接覆盖')
    const latest=drafts.get(key)
    if(!latest||latest.native!==draft.native)throw new Error('草稿已变化，请重新核对')
    drafts.set(key,{...disk,content:latest.content,native:disk});draftOwners.delete(key)
    return disk
  }
  const applyBinding = () => {
    if(!pendingBinding||busy||abort.signal.aborted)return
    if(nativeDirty){say('原生编辑器有未保存草稿，请先处理后重新读取安装');return}
    for(const [key] of drafts)if(!draftOwners.has(key))draftOwners.set(key,port.context)
    if(newDraft)creationOwner??=port.context
    const next=pendingBinding;pendingBinding=undefined
    invalidate();native?.dispose();native=undefined;extrasAbort?.abort()
    savedStates.clear();library=undefined
    port=next.port;mountNative=next.mountNative
    get('[data-target]').textContent=port.target;versionWarning.textContent=port.versionWarning??'';versionWarning.hidden=!port.versionWarning
    exportDrafts.hidden=!hasDrafts()
    if(newDraft){say('安装已更新，新增配置输入已保留；完成或取消后读取新配置');return}
    scheduleRead(true)
  }
  return {
    getCategory:()=>category,
    rebindConfiguration(next, mount){cancelDialog?.();pendingBinding={port:next,mountNative:mount};applyBinding()},
    invalidate,
    activate(fresh=false){
      if (fresh) { details.hidden = true; drawObservation() }
      if(fresh&&!hasDrafts())invalidate()
      if(!hasDrafts())scheduleRead(fresh)
      else if(fresh&&category==='mcp'&&port.observationMode==='automatic')void inspectNative(true)
    },
    selectCategory,hasDrafts,draftCounts,isBusy:()=>busy||native?.isBusy()===true,getTargetLabel:()=>port.target,
    setWorkingDirectory(value){
      if(cwd===value)return
      details.hidden = true
      cancelDialog?.()
      if(hasDrafts()){pendingDirectory=value;say('当前草稿仍绑定原工作目录；保存或放弃后再读取新目录。');return}
      dismissOffer();saveFeedback.clear();cwd=value;needsReload=true;++queryEpoch;++detailEpoch;++libraryEpoch;detailFailure.hidden=true;staleRead=false;staleNote.hidden=true;clearLoading();reading=false;selections.clear();resources=[];current=undefined;listReadAt=undefined
      get('[data-editor]').hidden=true;get('[data-list]').replaceChildren();drawObservation();scheduleRead()
    },
    dispose(){abort.abort();extrasAbort?.abort();native?.dispose();container.replaceChildren()}
  }
}
