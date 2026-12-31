// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserObservation, BrowserOperation } from '../../client/ui/src/contracts/browser-observation.js'
import type { NavigationGroupId, PageNavigation } from '../../client/ui/src/contracts/navigation.js'
import type { NoticeLevel, UiAttention, UiNotice, UiNotifications } from '../../client/ui/src/contracts/notifications.js'
import type { SlotContribution } from '../../client/ui/src/contracts/slot-contribution.js'
import type {
  ConfirmActionOptions,
  NotifiedUiMountContext,
  ObservedUiMountContext,
  UiApiVersion,
  UiAppearance,
  UiGlobalPanel,
  UiMount,
  UiMountContext,
  UiPageContext,
  UiRegionInputs,
  UiRegionMount,
  UiRegionPresence,
  UiRegionRequest,
  UiRegions,
  UiRegionTab,
  UiStartupContext,
} from '../../client/ui/src/contracts/ui.js'
import type {
  UiContributionPoint,
  UiContributionSnapshot,
  UiDataContribution,
  UiDiscoveredContribution,
  UiExtensionsDeclaration,
  UiNavigationLocation,
  UiNavigationPlan,
  UiNavigationPreparation,
  UiNavigationProvider,
  UiPluginConfig,
  UiStateAccess,
  UiStateOwner,
  UiStatePublication,
  UiStateRef,
  UiStateSnapshot,
} from '../../client/ui/src/contracts/ui-state.js'
import type { ClientRequestIdentity } from '../../shared/plugin-contracts/calls.js'
import { clientRequestIdentityHeader } from '../../shared/plugin-contracts/calls.js'
import { ui as hostUiClasses } from '../../client/ui/src/contracts/ui.js'
import {
  defaultUiPalette,
  isUiPaletteId,
  teamsAntdThemeConfig,
  uiPaletteIds,
  uiPaletteLabels,
  type TeamsAntdThemeAlgorithms,
  type TeamsAntdThemeConfig,
  type UiPaletteId,
  type UiThemeMode,
} from '../../client/ui/src/contracts/theme-palettes.js'

export type { UiFilePreview, FileSetPreviewRequest, PreviewRequest, PreviewVersion } from '../../client/ui/src/contracts/ui.js'
export type { PathPickMode, PathPickOptions, PathPickResult, PathPickSuggestion, PathPickTarget, UiPathPicker } from '../../client/ui/src/contracts/path-picker.js'
export {
  SUPPORTED_UI_API_VERSIONS,
  UI_API_VERSION,
  UI_DISCOVERY_API_VERSION,
  UI_FILE_PREVIEW_API_VERSION,
  UI_FILE_SET_PREVIEW_API_VERSION,
  UI_PATH_PICKER_API_VERSION,
  UI_REGION_PROBE_API_VERSION,
  UI_NAVIGATION_API_VERSION,
  UI_NOTIFICATION_API_VERSION,
  UI_OBSERVATION_API_VERSION,
  UI_REGION_API_VERSION,
  UI_STATE_API_VERSION,
  UI_STRUCTURE_API_VERSION,
  confirmAction,
  declaresUiContributions,
  isSupportedUiApi,
  supportsUiFilePreview,
  supportsUiFileSetPreview,
  supportsUiPathPicker,
  supportsUiRegionProbe,
  supportsUiRegions,
  supportsUiState,
  supportsUiStructure,
  trackUiDrafts,
} from '../../client/ui/src/contracts/ui.js'
export {
  navigationGroups,
  navigationIcons,
  validatePageNavigation,
} from '../../client/ui/src/contracts/navigation.js'
export {
  readyUiState,
  requireUiState,
  validateUiExtensions,
  waitUiState,
} from '../../client/ui/src/contracts/ui-state.js'
export {
  supportedSlots,
  validateUiContribution,
  workspaceModes,
} from '../../client/ui/src/contracts/ui-contributions.js'

export type {
  BrowserObservation,
  BrowserOperation,
  ConfirmActionOptions,
  NavigationGroupId,
  NoticeLevel,
  NotifiedUiMountContext,
  ObservedUiMountContext,
  PageNavigation,
  SlotContribution,
  UiApiVersion,
  UiAppearance,
  UiAttention,
  UiContributionPoint,
  UiContributionSnapshot,
  UiDataContribution,
  UiDiscoveredContribution,
  UiExtensionsDeclaration,
  UiGlobalPanel,
  UiMount,
  UiMountContext,
  UiNavigationLocation,
  UiNavigationPlan,
  UiNavigationPreparation,
  UiNavigationProvider,
  UiNotice,
  UiNotifications,
  UiPageContext,
  UiPluginConfig,
  UiRegionInputs,
  UiRegionMount,
  UiRegionPresence,
  UiRegionRequest,
  UiRegions,
  UiRegionTab,
  UiStartupContext,
  UiStateAccess,
  UiStateOwner,
  UiStatePublication,
  UiStateRef,
  UiStateSnapshot,
}

export type { UiThemeMode }

export const uiClasses = {
  form: hostUiClasses.form,
  field: hostUiClasses.field,
  actions: hostUiClasses.actions,
  note: hostUiClasses.note,
  empty: hostUiClasses.empty,
  section: hostUiClasses.section,
  button: hostUiClasses.button,
  buttonPrimary: hostUiClasses.buttonPrimary,
  buttonSecondary: hostUiClasses.buttonSecondary,
  buttonDanger: hostUiClasses.buttonDanger,
  list: hostUiClasses.list,
  stack: hostUiClasses.stack,
  table: hostUiClasses.table,
  dialog: hostUiClasses.dialog,
  dialogCard: hostUiClasses.dialogCard,
  dialogWide: hostUiClasses.dialogWide,
  dialogHead: hostUiClasses.dialogHead,
  dialogFoot: hostUiClasses.dialogFoot,
  panelHead: hostUiClasses.panelHead,
  toolbarEnd: hostUiClasses.toolbarEnd,
  split: hostUiClasses.split,
  splitMain: hostUiClasses.splitMain,
  splitSide: hostUiClasses.splitSide,
  searchInput: hostUiClasses.searchInput,
  chip: hostUiClasses.chip,
  tag: hostUiClasses.tag,
  tagMuted: hostUiClasses.tagMuted,
} as const

export const UI_COLOR_TOKENS = {
  bg: '--ui-color-bg',
  surface: '--ui-color-surface',
  surfaceSunken: '--ui-color-surface-sunken',
  fill: '--ui-color-fill',
  control: '--ui-color-control',
  controlDisabled: '--ui-color-control-disabled',
  elevated: '--ui-color-elevated',
  tableHeader: '--ui-color-table-header',
  text: '--ui-color-text',
  textSecondary: '--ui-color-text-secondary',
  muted: '--ui-color-muted',
  faint: '--ui-color-faint',
  disabled: '--ui-color-disabled',
  textDisabled: '--ui-color-text-disabled',
  placeholder: '--ui-color-placeholder',
  primary: '--ui-color-primary',
  primaryHover: '--ui-color-primary-hover',
  primaryDeep: '--ui-color-primary-deep',
  primarySoft: '--ui-color-primary-soft',
  primaryFaint: '--ui-color-primary-faint',
  primaryGhost: '--ui-color-primary-ghost',
  ring: '--ui-color-ring',
  border: '--ui-color-border',
  borderStrong: '--ui-color-border-strong',
  borderBlock: '--ui-color-border-block',
  divider: '--ui-color-divider',
  success: '--ui-color-success',
  successSoft: '--ui-color-success-soft',
  online: '--ui-color-online',
  danger: '--ui-color-danger',
  dangerSoft: '--ui-color-danger-soft',
  warning: '--ui-color-warning',
  warningSoft: '--ui-color-warning-soft',
  info: '--ui-color-info',
  infoSoft: '--ui-color-info-soft',
  workspace: '--ui-color-workspace',
  workspaceSoft: '--ui-color-workspace-soft',
  workspaceText: '--ui-color-workspace-text',
  workspaceMuted: '--ui-color-workspace-muted',
  workspaceLine: '--ui-color-workspace-line',
  workspaceAccent: '--ui-color-workspace-accent',
  workspaceTint: '--ui-color-workspace-tint',
  workspaceOverlay: '--ui-color-workspace-overlay',
} as const

export const UI_TYPOGRAPHY_TOKENS = {
  fontFamily: '--ui-font-family',
  fontFamilyMono: '--ui-font-family-mono',
  fontSizeH1: '--ui-font-size-h1',
  fontSizeH2: '--ui-font-size-h2',
  fontSizeH3: '--ui-font-size-h3',
  fontSizeBody: '--ui-font-size-body',
  fontSizeNote: '--ui-font-size-note',
  fontSizeCaption: '--ui-font-size-caption',
  fontSizeEyebrow: '--ui-font-size-eyebrow',
} as const

export const UI_SPACE_TOKENS = {
  space1: '--ui-space-1',
  space2: '--ui-space-2',
  space3: '--ui-space-3',
  block: '--ui-space-block',
  inner: '--ui-space-inner',
  blockPaddingX: '--ui-block-padding-x',
  blockPaddingY: '--ui-block-padding-y',
  cardPadding: '--ui-card-padding',
} as const

export const UI_RADIUS_TOKENS = {
  base: '--ui-radius',
  card: '--ui-radius-card',
  block: '--ui-radius-block',
} as const

export const UI_SHADOW_TOKENS = {
  block: '--ui-shadow-block',
  card: '--ui-shadow-card',
  glowPrimary: '--ui-shadow-glow-primary',
  glowSuccess: '--ui-shadow-glow-success',
  glowWarning: '--ui-shadow-glow-warning',
  glowInfo: '--ui-shadow-glow-info',
  elevated: '--ui-shadow-elevated',
} as const

export const UI_TOKENS = {
  color: UI_COLOR_TOKENS,
  typography: UI_TYPOGRAPHY_TOKENS,
  space: UI_SPACE_TOKENS,
  radius: UI_RADIUS_TOKENS,
  shadow: UI_SHADOW_TOKENS,
} as const

export type UiTokenName =
  | typeof UI_COLOR_TOKENS[keyof typeof UI_COLOR_TOKENS]
  | typeof UI_TYPOGRAPHY_TOKENS[keyof typeof UI_TYPOGRAPHY_TOKENS]
  | typeof UI_SPACE_TOKENS[keyof typeof UI_SPACE_TOKENS]
  | typeof UI_RADIUS_TOKENS[keyof typeof UI_RADIUS_TOKENS]
  | typeof UI_SHADOW_TOKENS[keyof typeof UI_SHADOW_TOKENS]

export function uiVar(token: UiTokenName, fallback?: string): string {
  return fallback === undefined ? `var(${token})` : `var(${token}, ${fallback})`
}

export type { TeamsAntdThemeAlgorithms, TeamsAntdThemeConfig, UiPaletteId }
export { defaultUiPalette, uiPaletteIds, uiPaletteLabels, isUiPaletteId }

export function createTeamsAntdThemeConfig<Algorithm = unknown>(
  mode: UiThemeMode,
  algorithms?: TeamsAntdThemeAlgorithms<Algorithm>,
  palette: UiPaletteId = defaultUiPalette,
): TeamsAntdThemeConfig<Algorithm> {
  return teamsAntdThemeConfig(mode, palette, algorithms)
}

export interface PluginBrowserClientOptions {
  observation?: BrowserObservation
  fetch?: typeof fetch
  baseUrl?: string
}

export interface PluginBrowserClient {
  ensureBrowserSession(options?: { signal?: AbortSignal }): Promise<string>
  call<Output = unknown, Input = unknown>(input: Input, options?: { signal?: AbortSignal }): Promise<Output>
  callBound<Output = unknown, Input = unknown>(
    input: Input,
    expectedIdentity: ClientRequestIdentity,
    options?: { signal?: AbortSignal },
  ): Promise<Output>
  issueTerminalTicket(terminalId: string, options?: { signal?: AbortSignal }): Promise<{ ticket: string; expiresAt?: number }>
}

function readJsonError(body: unknown, fallback: string): string {
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' && (body as { error: string }).error) {
    return (body as { error: string }).error
  }
  return fallback
}

export function createPluginBrowserClient(
  pluginId: string,
  options: PluginBrowserClientOptions = {},
): PluginBrowserClient {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(pluginId)) {
    throw new RangeError(`invalid Teams pluginId: ${pluginId}`)
  }
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
  const runFetch = (operationName: string, path: string, init: RequestInit): Promise<Response> => {
    const url = `${baseUrl}${path}`
    if (options.observation) return options.observation.tracedFetch(operationName, url, init)
    const impl = options.fetch ?? globalThis.fetch
    if (typeof impl !== 'function') throw new Error('fetch is unavailable in this environment')
    return impl(url, init)
  }

  const ensureBrowserSession = async (callOptions?: { signal?: AbortSignal }): Promise<string> => {
    const response = await runFetch('plugin.browser-session', '/api/browser-session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: callOptions?.signal,
    })
    const body = await response.json() as { csrfToken?: unknown; error?: unknown }
    if (!response.ok || typeof body?.csrfToken !== 'string' || !body.csrfToken) {
      throw new Error(readJsonError(body, `browser session request failed (${response.status})`))
    }
    return body.csrfToken
  }

  const postBundle = async <Output>(
    operationName: string,
    path: string,
    payload: unknown,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Output> => {
    const csrfToken = await ensureBrowserSession({ signal })
    const response = await runFetch(operationName, path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-icode-csrf': csrfToken,
        ...extraHeaders,
      },
      body: JSON.stringify(payload),
      signal,
    })
    const body = await response.json() as { result?: Output; error?: unknown }
    if (!response.ok) {
      throw Object.assign(new Error(readJsonError(body, `plugin request failed (${response.status})`)), { status: response.status })
    }
    return body.result as Output
  }

  return {
    ensureBrowserSession,
    call: <Output = unknown, Input = unknown>(input: Input, callOptions?: { signal?: AbortSignal }) =>
      postBundle<Output>(`plugin.${pluginId}.call`, `/api/bundles/${pluginId}/call`, input, undefined, callOptions?.signal),
    callBound: <Output = unknown, Input = unknown>(
      input: Input,
      expectedIdentity: ClientRequestIdentity,
      callOptions?: { signal?: AbortSignal },
    ) =>
      postBundle<Output>(
        `plugin.${pluginId}.call-bound`,
        `/api/bundles/${pluginId}/call-bound`,
        input,
        { [clientRequestIdentityHeader]: JSON.stringify(expectedIdentity) },
        callOptions?.signal,
      ),
    issueTerminalTicket: async (terminalId: string, callOptions?: { signal?: AbortSignal }) => {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(terminalId)) {
        throw new RangeError('invalid terminalId')
      }
      const result = await postBundle<{ ticket?: unknown; expiresAt?: unknown }>(
        `plugin.${pluginId}.terminal-ticket`,
        `/api/bundles/${pluginId}/terminals/${terminalId}/ticket`,
        {},
        undefined,
        callOptions?.signal,
      )
      if (!result || typeof result.ticket !== 'string' || !result.ticket) {
        throw new Error('terminal ticket response missing ticket')
      }
      return {
        ticket: result.ticket,
        ...(typeof result.expiresAt === 'number' ? { expiresAt: result.expiresAt } : {}),
      }
    },
  }
}
