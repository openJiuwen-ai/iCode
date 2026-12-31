// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { diagnosticIdForFailure, failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { AccountBoundUiError, accountIdentityState, accountSessionRefreshRequested, isValidProfileText, sanitizeProfileSeed, type AccountProfile as RemoteAccountProfile } from '../../contract.js'
import { accountServerUpgradeRequired } from '../messages.js'
import { createVisibilityAwarePoller, ui, uiIconSvg, type UiStartupContext, type VisibilityAwarePoller } from '@icode-teams/plugin-sdk/ui'
import { bindProfile, ProfileIdentityError, sameIdentity, type ProfileOwner, type ProfileSession } from './profile-session.js'
import { OAuthBrowserTab } from './oauth-browser-tab.js'

export interface AccountProfile {
  username: string
  identity?: ProfileOwner['identity']
  nickname: string
  color: string
  employeeId: string
  department: string
  avatarDataUrl?: string
}
interface AccountStatus { account: { userId: string; username: string } | null; oauth?: 'authorizing' | 'awaiting-completion'; deviceBindingPending?: true; deviceActivationPending?: true; deviceBindError?: string }
interface LoginMethodEntry { id: string; kind: string; name: string; browserMode?: 'manual' }

export const RETURN_ROUTE_KEY = 'teams.account.return-route'
export const USERNAME_INPUT_PATTERN = '[A-Za-z0-9_.\\-]+'
const PROFILE_KEY = 'teams.account.profile'
const LEGACY_PROFILE_KEY = 'icode-profile'
const AVATAR_COLORS = ['var(--ui-color-avatar-1)', 'var(--ui-color-avatar-2)', 'var(--ui-color-avatar-3)', 'var(--ui-color-avatar-4)', 'var(--ui-color-avatar-5)']

let directorySyncFailure = ''
export const directorySyncFailureMessage = (): string => directorySyncFailure
export const setDirectorySyncFailure = (message: string): void => { directorySyncFailure = message }

let gateActive = false
export function isStartupGateActive(): boolean {
  return gateActive
}

const parseProfile = (raw: string | null): AccountProfile | null => {
  try {
    return JSON.parse(raw ?? 'null') as AccountProfile | null
  } catch { /* fallback-reviewed: account-profile-parse-plugin */ return null }
}

const validProfile = (profile: AccountProfile | null): profile is AccountProfile =>
  !!profile && typeof profile.username === 'string' && typeof profile.nickname === 'string' && !!profile.nickname.trim() && profile.nickname.length <= 128

function cachedProfile(username: string): AccountProfile | null {
  const profile = parseProfile(localStorage.getItem(PROFILE_KEY))
  if (!validProfile(profile) || profile.username !== username) return null
  return profile
}

export function readProfile(owner: ProfileOwner): AccountProfile | null {
  const profile = cachedProfile(owner.username)
  return profile && sameIdentity(profile.identity, owner.identity) ? profile : null
}

export function writeProfile(profile: AccountProfile): void {
  localStorage.setItem(PROFILE_KEY, JSON.stringify(profile))
}

export function saveProfileAvatar(owner: ProfileOwner, dataUrl: string | null): void {
  const profile = readProfile(owner) ?? displayProfile(owner)
  if (dataUrl === null) delete profile.avatarDataUrl
  else profile.avatarDataUrl = dataUrl
  writeProfile(profile)
  window.dispatchEvent(new Event('teams-account-profile-changed'))
}

export function saveProfileDetails(owner: ProfileOwner, details: { nickname: string; department: string; employeeId?: string }): AccountProfile {
  const profile = readProfile(owner) ?? displayProfile(owner)
  profile.nickname = details.nickname
  profile.department = details.department
  if (details.employeeId !== undefined) profile.employeeId = details.employeeId
  writeProfile(profile)
  window.dispatchEvent(new Event('teams-account-profile-changed'))
  return profile
}

export function clearProfile(): void {
  localStorage.removeItem(PROFILE_KEY)
}

export function displayProfile(owner: ProfileOwner): AccountProfile {
  return { ...owner, nickname: owner.username, color: 'var(--ui-color-avatar-1)', employeeId: '', department: '' }
}

const upgradeRequired = (cause: unknown): boolean => cause instanceof Error
  && (cause.message === accountServerUpgradeRequired || cause.message === 'invalid account profile response' || /\b(invalid profile command|unsupported account command)\b/.test(cause.message))
const sessionExpired = (cause: unknown): boolean => cause instanceof Error
  && (/^business request failed \(401\)/.test(cause.message) || cause.message === 'business login is required')
const checkedRemoteProfile = (remote: unknown): RemoteAccountProfile => {
  const row = remote as Partial<RemoteAccountProfile> | null | undefined
  if (!row || typeof row !== 'object' || typeof row.confirmationRequired !== 'boolean' || typeof row.directoryConfigured !== 'boolean' || typeof row.enterpriseIdentity !== 'boolean') throw new Error('invalid account profile response')
  return row as RemoteAccountProfile
}

const profileFromRemote = (owner: ProfileOwner, remote: RemoteAccountProfile): AccountProfile => {
  const existing = readProfile(owner)
  const base = existing ?? displayProfile(owner)
  base.nickname = sanitizeProfileSeed(remote.displayName, 1, 64) ?? owner.username
  base.department = sanitizeProfileSeed(remote.department, 0, 128) ?? ''
  base.employeeId = remote.employeeNumber ?? ''
  return base
}

function migrateLegacyProfile(owner: ProfileOwner): void {
  if (localStorage.getItem(PROFILE_KEY) !== null) return
  const legacy = parseProfile(localStorage.getItem(LEGACY_PROFILE_KEY))
  if (!validProfile(legacy) || legacy.username !== owner.username) return
  writeProfile({ ...displayProfile(owner), color: legacy.color })
  localStorage.removeItem(LEGACY_PROFILE_KEY)
}

const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character)

const gateCss = `
#account-startup{width:100%;min-height:100dvh;display:grid;background:var(--ui-color-surface)}
#account-startup .gate-shell{width:100%;min-height:100dvh;display:grid;grid-template-columns:minmax(380px,42%) minmax(0,1fr);background:var(--ui-color-surface)}
#account-startup .gate-hero{position:relative;overflow:hidden;background:radial-gradient(120% 80% at 0% 0%,var(--ui-color-brand-hero-start) 0%,var(--ui-color-brand-hero-mid) 45%,var(--ui-color-brand-hero-end) 100%);color:var(--ui-color-avatar-text);padding:40px 44px;display:flex;flex-direction:column;justify-content:space-between}
#account-startup .gate-hero-bg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:.26}
#account-startup .gate-hero-brand{position:relative;display:flex;align-items:center;gap:12px}
#account-startup .gate-hero-mark{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);font-size:14px;font-weight:700;letter-spacing:-.02em;box-shadow:var(--ui-shadow-card)}
#account-startup .gate-hero-word{font-size:18px;font-weight:650;letter-spacing:-.015em}
#account-startup .gate-hero-steps{position:relative;display:grid;gap:14px;margin:auto 0 40px}
#account-startup .gate-hero-step{display:flex;align-items:center;gap:12px;font-size:14px;opacity:.58}
#account-startup .gate-hero-step[data-active=true]{opacity:1;font-weight:600}
#account-startup .gate-hero-step-num{width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:650;background:color-mix(in srgb,var(--ui-color-avatar-text) 14%,transparent);color:var(--ui-color-avatar-text)}
#account-startup .gate-hero-step[data-active=true] .gate-hero-step-num{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
#account-startup .gate-hero-foot{position:relative;font-size:12.5px;opacity:.62;display:flex;align-items:center;gap:12px}
#account-startup .gate-hero-dot{width:3px;height:3px;border-radius:50%;background:currentColor;opacity:.55}
#account-startup .gate-pane{display:grid;place-items:center;padding:36px 28px;background:var(--ui-color-surface)}
#account-startup .gate-card{width:min(380px,100%);padding:0;background:transparent;border:0;border-radius:0;box-shadow:none}
#account-startup .gate-brand{display:none;align-items:center;gap:10px;margin-bottom:20px;font-size:18px;font-weight:650;letter-spacing:-.01em;color:var(--ui-color-text)}
#account-startup .gate-brand-mark{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:var(--ui-color-primary);color:var(--ui-color-surface);font-size:12px;font-weight:700}
#account-startup .gate-eyebrow{color:var(--ui-color-muted);font-size:12px;font-weight:550;letter-spacing:.04em;margin-bottom:8px}
#account-startup .gate-card h1{font-size:28px;font-weight:680;letter-spacing:-.02em;line-height:1.25;margin:0 0 12px;color:var(--ui-color-text)}
#account-startup .gate-tabs{display:flex;gap:3px;padding:3px;height:40px;border-radius:10px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);margin:16px 0 24px}
#account-startup .gate-tabs button{flex:1;border:0;border-radius:7px;background:transparent;padding:0 12px;font-size:13.5px;font-weight:500;color:var(--ui-color-muted);cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
#account-startup .gate-tabs button:hover{color:var(--ui-color-text)}
#account-startup .gate-tabs button.active{background:var(--ui-color-surface);color:var(--ui-color-text);font-weight:600;box-shadow:var(--ui-shadow-block),0 0 0 1px var(--ui-color-border)}
#account-startup .gate-card label{display:grid;gap:6px;margin:0 0 18px;font-size:13px;font-weight:550;color:var(--ui-color-text)}
#account-startup .gate-card input{height:40px;padding:0 12px;border-radius:10px;font-size:14px;border:1px solid var(--ui-color-border-strong);background:var(--ui-color-control);color:var(--ui-color-text);transition:border-color .15s ease,box-shadow .15s ease}
#account-startup .gate-card input:not([readonly]):not(:disabled):hover{border-color:var(--ui-color-ring)}
#account-startup .gate-card input:not([readonly]):not(:disabled):focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}
#account-startup .gate-card input:disabled{background:var(--ui-color-control-disabled);color:var(--ui-color-text-disabled);-webkit-text-fill-color:var(--ui-color-text-disabled);border-color:var(--ui-color-border);cursor:not-allowed}
#account-startup .gate-card .actions{display:grid;gap:10px;margin-top:20px}
#account-startup .gate-card .actions button{min-height:40px;border-radius:10px;font-size:14px;font-weight:600}
#account-startup .gate-body{display:flex;flex-direction:column;min-height:220px}
#account-startup .gate-body form{display:flex;flex-direction:column;flex:1}
#account-startup .gate-body .actions{margin-top:auto;padding-top:10px}
#account-startup .gate-card .note{color:var(--ui-color-muted);font-size:var(--ui-font-size-note);text-align:left;line-height:1.55;margin:0 0 18px}
#account-startup .gate-card .note a{color:var(--ui-color-primary);font-weight:550;text-decoration:none}
#account-startup .gate-card .note a:hover{text-decoration:underline}
#account-startup .gate-card .gate-switch-note{text-align:center;margin:18px 0 0;color:var(--ui-color-muted);font-size:13px}
#account-startup .gate-card .gate-switch-note a{color:var(--ui-color-primary);font-weight:550;text-decoration:none}
#account-startup .gate-card .gate-switch-note a:hover{text-decoration:underline}
#account-startup .gate-card .error{color:var(--ui-color-danger);font-size:13px;line-height:1.5;min-height:0;margin:14px 0 0;padding:10px 12px;border-radius:10px;background:var(--ui-color-danger-soft);border:1px solid color-mix(in srgb,var(--ui-color-danger) 24%,transparent);text-align:left}
#account-startup .gate-card .error:empty{display:none}
#account-startup .gate-avatar-picker{display:flex;align-items:center;gap:18px;margin:4px 0 22px}
#account-startup .gate-avatar-meta{display:grid;gap:10px;min-width:0}
#account-startup .gate-avatar-label{font-size:13px;font-weight:550;color:var(--ui-color-text);margin:0}
#account-startup .avatar-row{display:flex;gap:10px;align-items:center;margin:0}
#account-startup .avatar-row button{width:24px;height:24px;min-height:24px;border-radius:50%;border:0;padding:0;cursor:pointer;transition:transform .12s ease,box-shadow .12s ease}
#account-startup .avatar-row button:hover{transform:scale(1.1)}
#account-startup .avatar-row button.selected{box-shadow:0 0 0 2px var(--ui-color-surface),0 0 0 4px var(--ui-color-primary)}
#account-startup .avatar-preview{width:64px;height:64px;flex:none;border-radius:50%;display:grid;place-items:center;background:var(--ui-color-avatar-1);color:var(--ui-color-avatar-text);font-size:24px;font-weight:700;box-shadow:var(--ui-shadow-card)}
@media(max-width:860px){#account-startup .gate-shell{grid-template-columns:1fr}#account-startup .gate-hero{display:none}#account-startup .gate-brand{display:flex}}
`

const heroConstellation = `<svg class="gate-hero-bg" viewBox="0 0 600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><g stroke="currentColor" stroke-width="1" fill="none"><line x1="120" y1="210" x2="210" y2="150"/><line x1="210" y1="150" x2="300" y2="240"/><line x1="300" y1="240" x2="180" y2="330"/><line x1="210" y1="150" x2="380" y2="170"/><line x1="380" y1="170" x2="430" y2="300"/><line x1="300" y1="240" x2="430" y2="300"/><line x1="430" y1="300" x2="290" y2="380"/><line x1="180" y1="330" x2="290" y2="380"/><line x1="430" y1="300" x2="470" y2="420"/><line x1="290" y1="380" x2="360" y2="470"/><line x1="360" y1="470" x2="470" y2="420"/><line x1="140" y1="450" x2="250" y2="520"/><line x1="250" y1="520" x2="330" y2="610"/><line x1="330" y1="610" x2="450" y2="650"/></g><g fill="currentColor"><circle cx="120" cy="210" r="4"/><circle cx="210" cy="150" r="3"/><circle cx="300" cy="240" r="6"/><circle cx="180" cy="330" r="3"/><circle cx="380" cy="170" r="3"/><circle cx="430" cy="300" r="5"/><circle cx="290" cy="380" r="3"/><circle cx="360" cy="470" r="3"/><circle cx="470" cy="420" r="6"/><circle cx="140" cy="450" r="4"/><circle cx="250" cy="520" r="3"/><circle cx="330" cy="610" r="4"/><circle cx="450" cy="650" r="3"/></g></svg>`

const wrapGateShell = (card: HTMLElement, options?: { step?: 1 | 2 }) => {
  const shell = document.createElement('div')
  shell.className = 'gate-shell'
  const hero = document.createElement('aside')
  hero.className = 'gate-hero'
  hero.innerHTML = `${heroConstellation}
    <div class="gate-hero-brand"><span class="gate-hero-mark" aria-hidden="true">iC</span><span class="gate-hero-word">iCode Teams</span></div>
    ${options?.step ? `<div class="gate-hero-steps"><div class="gate-hero-step" data-active="${options.step === 1}"><span class="gate-hero-step-num">${options.step > 1 ? uiIconSvg('check', 13) : '1'}</span><span>账号验证</span></div><div class="gate-hero-step" data-active="${options.step === 2}"><span class="gate-hero-step-num">2</span><span>完善资料</span></div></div>` : ''}
    <div class="gate-hero-foot"><span>iCode Teams</span><span class="gate-hero-dot" aria-hidden="true"></span><span>Client Workspace</span></div>`
  const pane = document.createElement('div')
  pane.className = 'gate-pane'
  pane.append(card)
  shell.append(hero, pane)
  return shell
}

class CoreStartingError extends Error {
  constructor(message: string) { super(message) }
}
class AccountCallError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export function formatPasswordLoginError(cause: unknown): string {
  if (cause instanceof Error) {
    const status = 'status' in cause && typeof (cause as { status?: unknown }).status === 'number'
      ? (cause as { status: number }).status
      : undefined
    const invalidCredentials = status === 401
      || /^business request failed \(401\)/i.test(cause.message)
      || /\binvalid credentials\b/i.test(cause.message)
    if (invalidCredentials) return failureMessage(cause, '账号或密码错误，请检查后重试')
  }
  return failureMessage(cause)
}

export function mountStartupGate(container: HTMLElement, context: UiStartupContext): () => void {
  gateActive = true
  container.id = 'account-startup'
  const style = document.createElement('style')
  style.textContent = gateCss
  const view = document.createElement('div')
  container.append(style, view)
  window.dispatchEvent(new Event('teams-account-profile-changed'))

  const call = async (input: unknown, signal?: AbortSignal) => {
    const requestSignal = signal ? AbortSignal.any([context.signal, signal]) : context.signal
    const response = await context.observation.tracedFetch('account-access.startup.call', '/api/bundles/account-access/call', { method: 'POST', signal: requestSignal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const body = await response.json()
    requestSignal.throwIfAborted()
    if (!response.ok) {
      if (response.status === 503 && body?.code === 'core-starting') throw withDiagnosticId(new CoreStartingError(body.error ?? 'Core is starting and initializing plugins'), response)
      throw withDiagnosticId(new AccountCallError(body.error ?? `请求失败 (${response.status})`, response.status), response)
    }
    if (['register', 'login', 'oauth-complete', 'logout', 'refresh'].includes((input as { action: string }).action)) {
      window.dispatchEvent(new Event(accountSessionRefreshRequested))
      await requireUiState(context).request(accountIdentityState, { type: 'refresh' }, requestSignal)
    }
    return body.result
  }

  let poller: VisibilityAwarePoller | undefined
  let retryPoller: VisibilityAwarePoller | undefined
  const stopPolling = () => { poller?.stop(); poller = undefined }
  const stopRetry = () => { retryPoller?.stop(); retryPoller = undefined }
  let destroyed = false
  let loadEpoch = 0
  let loadAbort: AbortController | undefined
  const gone = () => destroyed || context.signal.aborted
  const abortActiveLoad = () => {
    loadEpoch += 1
    loadAbort?.abort()
    loadAbort = undefined
  }

  let oauthTab: OAuthBrowserTab | undefined

  const renderStarting = (retry = true, retryInteractive = false) => {
    if (gone()) return
    stopPolling()
    stopRetry()
    if (retry) retryPoller = createVisibilityAwarePoller({ intervalMs: 400, refreshOnFocus: true, signal: context.signal, tick: () => { if (!gone()) return load(retryInteractive) } })
    const card = document.createElement('div')
    card.className = 'gate-card'
    card.setAttribute('role', 'status')
    card.innerHTML = `<div class="gate-brand"><span class="gate-brand-mark" aria-hidden="true">iC</span><span>iCode Teams</span></div>
<h1>正在启动服务…</h1>
<p class="note">客户端插件正在初始化，就绪后自动进入工作台。</p>`
    view.replaceChildren(wrapGateShell(card))
  }

  const showCard = (html: string, options?: { role?: string; retryMs?: number; onRetry?: () => void }): HTMLElement | null => {
    if (gone()) return null
    stopPolling()
    stopRetry()
    if (options?.retryMs) retryPoller = createVisibilityAwarePoller({ intervalMs: options.retryMs, refreshOnFocus: true, signal: context.signal, tick: () => { if (!gone()) return (options.onRetry ?? (() => load()))() } })
    const card = document.createElement('div')
    card.className = 'gate-card'
    if (options?.role) card.setAttribute('role', options.role)
    card.innerHTML = `<div class="gate-brand"><span class="gate-brand-mark" aria-hidden="true">iC</span><span>iCode Teams</span></div>\n${html}`
    view.replaceChildren(wrapGateShell(card))
    return card
  }

  const signOutToLogin = async (button: HTMLButtonElement, errorLine: HTMLElement, otherButtons: HTMLButtonElement[] = [], restore?: () => void) => {
    if (gone()) return
    abortActiveLoad()
    stopPolling()
    stopRetry()
    button.disabled = true
    for (const item of otherButtons) item.disabled = true
    errorLine.textContent = ''
    try {
      await call({ action: 'logout' })
      if (gone()) return
      clearProfile()
      await load(false)
    } catch (cause) {
      if (gone()) return
      button.disabled = false
      for (const item of otherButtons) item.disabled = false
      restore?.()
      errorLine.textContent = failureMessage(cause)
    }
  }

  const renderServerUpgradeRequired = (interactive = false) => {
    const card = showCard(`<h1>服务端需要升级</h1>
<p class="note">当前服务端不支持成员信息确认，请先将服务端升级到与本客户端匹配的版本。</p>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-retry>重试</button></div>`)
    card?.querySelector<HTMLButtonElement>('[data-retry]')!.addEventListener('click', () => void load(interactive))
  }

  const renderSessionExpired = () => {
    const card = showCard(`<h1>登录已失效</h1>
<p class="note">当前登录凭证已过期或失效，请重新登录。</p>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-relogin>重新登录</button></div>
<p class="error" data-error></p>`)
    if (!card) return
    const relogin = card.querySelector<HTMLButtonElement>('[data-relogin]')!
    relogin.addEventListener('click', () => void signOutToLogin(relogin, card.querySelector<HTMLElement>('[data-error]')!))
  }

  const renderUnavailable = (detail?: string, options?: { canLogout?: boolean; interactive?: boolean; diagnosticId?: string }) => {
    const retryInteractive = Boolean(options?.interactive)
    const card = showCard(`<h1>服务不可用</h1>
<p class="note">${detail ? `成员信息读取失败：${escape(detail)}。` : '客户端服务未就绪，'}正在自动重试；也可手动重试。</p>${options?.diagnosticId ? `<p class="note">诊断 ID：${escape(options.diagnosticId)}</p>` : ''}
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-retry>重试</button>${options?.canLogout ? `<button type="button" class="${ui.button}" data-logout>退出登录</button>` : ''}</div>${options?.canLogout ? '\n<p class="error" data-error></p>' : ''}`, { retryMs: 5_000, onRetry: () => void load(retryInteractive) })
    if (!card) return
    const retryButton = card.querySelector<HTMLButtonElement>('[data-retry]')!
    retryButton.addEventListener('click', () => void load(retryInteractive))
    if (options?.canLogout) {
      const logoutButton = card.querySelector<HTMLButtonElement>('[data-logout]')!
      logoutButton.addEventListener('click', () => void signOutToLogin(logoutButton, card.querySelector<HTMLElement>('[data-error]')!, [retryButton]))
    }
  }

  const renderSyncing = () => {
    showCard(`<h1>正在同步企业人员信息…</h1>
<p class="note">正在从企业人员目录更新你的姓名与部门，完成后自动进入工作台。</p>`, { role: 'status' })
  }

  const renderOnboard = (session: ProfileSession, remote: RemoteAccountProfile, releaseWorkbench: () => void) => {
    stopPolling()
    stopRetry()
    const { owner } = session
    const { username } = owner
    const existing = readProfile(owner)
    let color = existing?.color && AVATAR_COLORS.includes(existing.color) ? existing.color : AVATAR_COLORS[0]
    const intranet = remote.directoryConfigured === true && remote.enterpriseIdentity === true
    let directoryReady = !intranet
    const initialNickname = sanitizeProfileSeed(remote.displayName, 1, 64) ?? ''
    const initialDepartment = remote.department !== undefined ? (sanitizeProfileSeed(remote.department, 0, 128) ?? '') : ''
    let employeeIdValue = remote.employeeNumber || existing?.employeeId || ''
    const card = document.createElement('div')
    card.className = 'gate-card'
    card.innerHTML = `<div class="gate-brand"><span class="gate-brand-mark" aria-hidden="true">iC</span><span>iCode Teams</span></div>
<div class="gate-eyebrow">步骤 2 / 2</div>
<h1>确认成员信息</h1>
<p class="note" data-lead></p>
<form data-onboard>
<div class="gate-avatar-picker">
  <span class="avatar-preview" data-avatar-preview></span>
  <div class="gate-avatar-meta">
    <p class="gate-avatar-label">头像颜色</p>
    <div class="avatar-row" data-avatars></div>
  </div>
</div>
<label class="${ui.field}">姓名<input name="nickname" autocomplete="name" maxlength="64" value="${escape(initialNickname)}"></label>
<label class="${ui.field}" data-employee-field hidden>工号<input name="employee" disabled></label>
<label class="${ui.field}">部门<input name="department" maxlength="128" value="${escape(initialDepartment)}"></label>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-save>保存并进入</button><button type="button" class="${ui.button}" data-retry-sync hidden>重试获取企业人员信息</button><button type="button" class="${ui.button}" data-back>返回登录</button></div>
</form>
<p class="error" data-error></p>`
    const form = card.querySelector<HTMLFormElement>('[data-onboard]')!
    const nickname = form.querySelector<HTMLInputElement>('[name=nickname]')!
    const department = form.querySelector<HTMLInputElement>('[name=department]')!
    const employee = form.querySelector<HTMLInputElement>('[name=employee]')!
    const employeeField = form.querySelector<HTMLElement>('[data-employee-field]')!
    const errorLine = card.querySelector<HTMLElement>('[data-error]')!
    const lead = card.querySelector<HTMLElement>('[data-lead]')!
    const avatars = card.querySelector<HTMLElement>('[data-avatars]')!
    const preview = card.querySelector<HTMLElement>('[data-avatar-preview]')!
    const saveButton = card.querySelector<HTMLButtonElement>('[data-save]')!
    const retryButton = card.querySelector<HTMLButtonElement>('[data-retry-sync]')!
    const backButton = card.querySelector<HTMLButtonElement>('[data-back]')!
    const showEmployeeId = (value: string) => { if (value) { employee.value = value; employeeField.hidden = false } }
    showEmployeeId(employeeIdValue)
    const renderAvatars = () => {
      preview.style.background = color
      preview.textContent = (nickname.value.trim() || '?').slice(0, 1).toUpperCase()
      avatars.replaceChildren(...AVATAR_COLORS.map(item => {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = item === color ? 'selected' : ''
        button.style.background = item
        button.setAttribute('aria-label', item)
        button.addEventListener('click', () => { color = item; renderAvatars() })
        return button
      }))
    }
    nickname.addEventListener('input', renderAvatars)
    renderAvatars()
    let saving = false
    let syncing = false
    let syncAttempts = 0
    const setInputsEnabled = (enabled: boolean) => {
      nickname.disabled = !enabled
      department.disabled = !enabled
      saveButton.disabled = !enabled || saving
    }
    const syncDirectory = async () => {
      if (syncing) return
      syncing = true
      syncAttempts += 1
      setInputsEnabled(false)
      retryButton.hidden = true
      backButton.disabled = true
      lead.textContent = '正在从企业人员目录获取姓名与部门…'
      errorLine.textContent = ''
      try {
        const synced = checkedRemoteProfile(await session.profile({ action: 'profile-sync' }))
        if (gone()) return
        if (typeof synced.displayName !== 'string' || !synced.displayName) throw new Error('企业人员目录响应无效')
        nickname.value = sanitizeProfileSeed(synced.displayName, 1, 64) ?? ''
        department.value = synced.department !== undefined ? (sanitizeProfileSeed(synced.department, 0, 128) ?? '') : ''
        employeeIdValue = synced.employeeNumber || employeeIdValue
        showEmployeeId(employeeIdValue)
        directoryReady = true
        lead.textContent = '已从企业人员目录获取，确认或修改后保存。'
      } catch (cause) {
        if (gone()) return
        lead.textContent = '企业人员目录暂时无法提供你的信息，已阻止进入，请重试。'
        errorLine.textContent = `${failureMessage(cause)}${syncAttempts >= 3 ? '；如持续失败，请联系 iCode-teams 管理员' : ''}`
        retryButton.hidden = false
      } finally {
        if (!gone()) {
          syncing = false
          backButton.disabled = false
          setInputsEnabled(directoryReady)
          renderAvatars()
        }
      }
    }
    if (intranet) lead.textContent = '正在从企业人员目录获取姓名与部门…'
    else lead.textContent = remote.updatedAt === undefined && initialNickname === ''
      ? `账号「${escape(username)}」验证通过。${remote.directoryConfigured === true ? '当前账号未关联企业身份，无法自动获取姓名' : '当前环境未接入企业人员目录，无法自动获取姓名'}，请手动填写后保存。`
      : `账号「${escape(username)}」验证通过，确认或修改后保存。`
    setInputsEnabled(directoryReady)
    retryButton.addEventListener('click', () => void syncDirectory())
    const save = () => {
      if (saving || !directoryReady) return
      if (!form.reportValidity()) return
      const name = nickname.value.trim()
      if (!name) { errorLine.textContent = '请填写姓名'; return }
      if (!isValidProfileText(name, 1, 64)) { errorLine.textContent = '姓名长度需为 1-64 个有效字符且不能包含控制字符'; return }
      const dept = department.value.trim()
      if (!isValidProfileText(dept, 0, 128)) { errorLine.textContent = '部门长度不能超过 128 个字符且不能包含控制字符'; return }
      saving = true
      saveButton.disabled = true
      backButton.disabled = true
      retryButton.disabled = true
      nickname.disabled = true
      department.disabled = true
      errorLine.textContent = ''
      void (async () => {
        try {
          const savedProfile = await session.profile({ action: 'profile-confirm', displayName: name, department: dept })
          if (gone()) return
          if (!savedProfile || typeof savedProfile !== 'object' || typeof savedProfile.displayName !== 'string' || !savedProfile.displayName) throw new Error('个人资料响应无效')
          writeProfile({
            ...owner,
            nickname: savedProfile.displayName,
            color,
            employeeId: savedProfile.employeeNumber || employeeIdValue,
            department: savedProfile.department ?? '',
            ...(existing?.avatarDataUrl ? { avatarDataUrl: existing.avatarDataUrl } : {}),
          })
          releaseWorkbench()
        } catch (cause) {
          if (gone()) return
          errorLine.textContent = failureMessage(cause)
        } finally {
          if (!gone()) {
            saving = false
            retryButton.disabled = false
            backButton.disabled = false
            setInputsEnabled(directoryReady)
          }
        }
      })()
    }
    form.addEventListener('submit', event => { event.preventDefault(); save() })
    saveButton.addEventListener('click', save)
    backButton.addEventListener('click', () => void signOutToLogin(backButton, errorLine, [saveButton, retryButton], () => setInputsEnabled(directoryReady)))
    view.replaceChildren(wrapGateShell(card, { step: 2 }))
    if (intranet) void syncDirectory()
  }
  const renderLogin = (methods: LoginMethodEntry[], oauthActive = false) => {
    stopPolling()
    stopRetry()
    const oauthName = methods.find(method => method.kind === 'oauth2')?.name ?? ''
    const hasLocal = methods.some(method => method.kind === 'local')
    let tab: 'internal' | 'password' = !oauthName && hasLocal && !oauthActive ? 'password' : 'internal'
    let authorizing = false
    let authorizeUrl = ''
    let manualBrowser = false
    let busy = false
    let error = ''

    const card = document.createElement('div')
    card.className = 'gate-card'
    card.innerHTML = `<div class="gate-brand"><span class="gate-brand-mark" aria-hidden="true">iC</span><span>iCode Teams</span></div>
<h1>登录 iCode Teams</h1>
<div class="gate-tabs"><button type="button" data-tab="internal">内部验证</button><button type="button" data-tab="password">账号密码</button></div>
<div class="gate-body" data-body></div>
<p class="error" data-error></p>`
    const body = card.querySelector<HTMLElement>('[data-body]')!
    const errorLine = card.querySelector<HTMLElement>('[data-error]')!
    const tabs = [...card.querySelectorAll<HTMLButtonElement>('[data-tab]')]
    const showError = (message: string) => { error = message; errorLine.textContent = message }

    const renderInternal = () => {
      if (authorizing) {
        const link = authorizeUrl ? `<a href="${escape(authorizeUrl)}" target="_blank" rel="noopener noreferrer">授权链接</a>` : ''
        body.innerHTML = `<p class="note">${manualBrowser && link ? `等待浏览器完成授权；可重新打开 ${link}` : `等待浏览器完成授权${link ? `；未自动打开时可打开 ${link}` : ''}`}。</p>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-cancel-oauth>取消本次登录</button></div>`
        body.querySelector<HTMLButtonElement>('[data-cancel-oauth]')!.addEventListener('click', () => void cancelOauth())
        return
      }
      body.innerHTML = `<p class="note">${oauthName ? `使用 ${escape(oauthName)} 完成验证。` : '使用企业统一身份完成验证。'}</p>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-start-oauth ${!oauthName || busy ? 'disabled' : ''}>${oauthName ? `${escape(oauthName)} 跳转验证` : '企业跳转验证'}</button></div>`
      body.querySelector<HTMLButtonElement>('[data-start-oauth]')!.addEventListener('click', () => void startOauth())
    }

    const continueIfDeviceBindFailed = async (cause: unknown): Promise<boolean> => {
      if (gone()) return true
      if (!(cause instanceof AccountCallError)) return false
      try {
        const state = await call({ action: 'status' }) as AccountStatus
        if (gone()) return true
        if (!state.account || !state.deviceBindError) return false
        window.dispatchEvent(new Event(accountSessionRefreshRequested))
        await requireUiState(context).request(accountIdentityState, { type: 'refresh' }, context.signal)
        if (gone()) return true
        await load(true)
        return true
      } catch (statusError) {
        if (!gone()) showError(`${failureMessage(cause)}；读取登录状态失败：${failureMessage(statusError)}`)
        return true
      }
    }

    const renderPassword = () => {
      body.innerHTML = `<p class="note">使用平台账号登录。</p>
<form data-password>
<label class="${ui.field}">账号<input name="username" autocomplete="username" minlength="3" maxlength="64" pattern="${USERNAME_INPUT_PATTERN}" required placeholder="账号名"></label>
<label class="${ui.field}">密码<input name="password" type="password" autocomplete="current-password" minlength="8" maxlength="128" required placeholder="请输入密码"></label>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-login ${busy ? 'disabled' : ''}>登录</button></div>
</form>
<p class="gate-switch-note">没有账号？<a href="#" data-to-register>注册新账号</a></p>`
      const form = body.querySelector<HTMLFormElement>('[data-password]')!
      const button = form.querySelector<HTMLButtonElement>('[data-login]')!
      button.addEventListener('click', () => void (async () => {
        if (!form.reportValidity()) return
        const values = new FormData(form)
        busy = true
        button.disabled = true
        showError('')
        try {
          const result = await call({ action: 'login', username: values.get('username'), password: values.get('password') }) as { account: { username: string } | null }
          if (result.account) { await load(true); return }
          showError('登录失败，请检查账号与密码')
        } catch (cause) {
          if (!await continueIfDeviceBindFailed(cause) && !gone()) showError(formatPasswordLoginError(cause))
        } finally {
          busy = false
          button.disabled = false
        }
      })())
      body.querySelector<HTMLAnchorElement>('[data-to-register]')!.addEventListener('click', event => { event.preventDefault(); error = ''; renderRegister() })
    }

    const renderRegister = () => {
      body.innerHTML = `<p class="note">注册平台账号，注册成功即登录。</p>
<form data-register>
<label class="${ui.field}">账号<input name="username" autocomplete="username" minlength="3" maxlength="64" pattern="${USERNAME_INPUT_PATTERN}" required placeholder="3-64 位字母、数字、_ . -"></label>
<label class="${ui.field}">密码<input name="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required placeholder="至少 8 位"></label>
<label class="${ui.field}">确认密码<input name="confirm" type="password" autocomplete="new-password" minlength="8" maxlength="128" required placeholder="再次输入密码"></label>
<div class="actions"><button type="button" class="${ui.buttonPrimary}" data-register-submit ${busy ? 'disabled' : ''}>注册并进入</button></div>
</form>
<p class="gate-switch-note">已有账号？<a href="#" data-to-login>返回登录</a></p>`
      const form = body.querySelector<HTMLFormElement>('[data-register]')!
      const button = form.querySelector<HTMLButtonElement>('[data-register-submit]')!
      button.addEventListener('click', () => void (async () => {
        if (!form.reportValidity()) return
        const values = new FormData(form)
        if (values.get('password') !== values.get('confirm')) { showError('两次输入的密码不一致'); return }
        busy = true
        button.disabled = true
        showError('')
        try {
          const result = await call({ action: 'register', username: values.get('username'), password: values.get('password') }) as { account: { username: string } | null }
          if (result.account) { await load(true); return }
          showError('注册未成功，请重试')
        } catch (cause) {
          if (!await continueIfDeviceBindFailed(cause) && !gone()) showError(formatPasswordLoginError(cause))
        } finally {
          busy = false
          button.disabled = false
        }
      })())
      body.querySelector<HTMLAnchorElement>('[data-to-login]')!.addEventListener('click', event => { event.preventDefault(); error = ''; renderPassword() })
    }

    const renderBody = () => {
      for (const item of tabs) item.classList.toggle('active', item.dataset.tab === tab)
      if (tab === 'internal') renderInternal()
      else renderPassword()
      errorLine.textContent = error
    }

    const startPolling = () => {
      stopPolling()
      poller = createVisibilityAwarePoller({
        intervalMs: 2_000,
        refreshOnFocus: true,
        signal: context.signal,
        tick: async () => {
          try {
            const state = await call({ action: 'status' }) as AccountStatus
            if (!state.oauth) { stopPolling(); authorizing = false; renderBody(); showError('企业登录已结束，请重新发起'); return }
            if (state.oauth === 'awaiting-completion') {
              stopPolling()
              authorizing = false
              await call({ action: 'oauth-complete' })
              await load(true)
            }
          } catch (cause) {
            if (gone()) { stopPolling(); return }
            stopPolling()
            authorizing = false
            if (await continueIfDeviceBindFailed(cause)) return
            renderBody()
            showError(failureMessage(cause))
          }
        },
      })
    }

    const startOauth = async () => {
      if (busy || authorizing) return
      oauthTab?.close()
      const opened = oauthTab = new OAuthBrowserTab(methods.some(method => method.kind === 'oauth2' && method.browserMode === 'manual'))
      busy = true
      renderBody()
      try {
        const result = await call({ action: 'oauth-login' }) as { oauth: string; authorizeUrl: string; browserError?: string; browserMode?: 'manual' }
        authorizeUrl = result.authorizeUrl
        manualBrowser = result.browserMode === 'manual'
        authorizing = true
        error = opened.navigate(result)
        startPolling()
      } catch (cause) {
        opened.close()
        if (gone()) return
        const message = cause instanceof Error ? cause.message : String(cause)
        error = failureMessage(cause, /not configured|unavailable/i.test(message) ? '企业统一登录尚未配置，请使用账号密码登录' : `验证发起失败：${message}`)
      } finally {
        busy = false
        if (!gone()) renderBody()
      }
    }

    const cancelOauth = async () => {
      try {
        await call({ action: 'oauth-cancel' })
        oauthTab?.close()
        if (gone()) return
        stopPolling()
        authorizing = false
        error = ''
        renderBody()
      } catch (cause) {
        if (gone()) return
        showError(`取消登录未完成（${failureMessage(cause)}）。可重试取消；若授权页已关闭，等待其自行过期后即可重新发起。`)
        renderBody()
      }
    }

    for (const item of tabs) item.addEventListener('click', () => { tab = item.dataset.tab as 'internal' | 'password'; error = ''; renderBody() })
    authorizing = oauthActive
    renderBody()
    view.replaceChildren(wrapGateShell(card))
    if (authorizing) startPolling()
  }

  const load = async (interactive = false) => {
    stopRetry()
    abortActiveLoad()
    const epoch = loadEpoch
    const controller = new AbortController()
    loadAbort = controller
    const stale = () => gone() || epoch !== loadEpoch || controller.signal.aborted
    try {
      const state = await call({ action: 'status' }, controller.signal) as AccountStatus
      if (stale()) return
      if (state.account) {
        if (state.deviceBindingPending || state.deviceActivationPending) {
          renderStarting(false, interactive)
          await requireUiState(context).request(accountIdentityState, { type: 'refresh' }, AbortSignal.any([context.signal, controller.signal]))
          if (stale()) return
        }
        const latestState = state.deviceBindingPending ? await call({ action: 'status' }, controller.signal) as AccountStatus : state
        if (stale()) return
        const hasDeviceBindError = Boolean(latestState.deviceBindError)
        const releaseWorkbench = () => {
          if (hasDeviceBindError) {
            sessionStorage.removeItem(RETURN_ROUTE_KEY)
            location.hash = '#account'
          }
          context.continue()
        }
        const signal = AbortSignal.any([context.signal, controller.signal])
        const session = await bindProfile(context, state.account, call, signal)
        if (stale()) return
        const { owner } = session
        directorySyncFailure = ''
        let remote: RemoteAccountProfile
        try {
          remote = checkedRemoteProfile(await session.profile({ action: 'profile-get' }))
        } catch (cause) {
          if (stale()) return
          if (cause instanceof ProfileIdentityError) throw cause
          if (cause instanceof AccountBoundUiError && cause.code === 'core-starting') { renderStarting(true, interactive); return }
          if (upgradeRequired(cause)) { renderServerUpgradeRequired(interactive); return }
          if (sessionExpired(cause)) { renderSessionExpired(); return }
          const serviceAnswer = cause instanceof Error && /^business request failed \(\d{3}\)/.test(cause.message)
          if (interactive || serviceAnswer) { renderUnavailable(failureMessage(cause), { canLogout: true, interactive }); return }
          const cached = cachedProfile(owner.username)
          if (!cached || cached.identity !== undefined && !sameIdentity(cached.identity, owner.identity)) writeProfile(displayProfile(owner))
          releaseWorkbench()
          return
        }
        if (stale()) return
        migrateLegacyProfile(owner)
        if (remote.confirmationRequired === true) {
          loadAbort = undefined
          renderOnboard(session, remote, releaseWorkbench)
          return
        }
        if (remote.directoryConfigured === true && remote.enterpriseIdentity === true) {
          renderSyncing()
          try {
            const synced = checkedRemoteProfile(await session.profile({ action: 'profile-sync' }))
            if (!stale()) writeProfile(profileFromRemote(owner, synced))
          } catch (cause) {
            if (stale()) return
            if (cause instanceof ProfileIdentityError) throw cause
            directorySyncFailure = failureMessage(cause)
            writeProfile(profileFromRemote(owner, remote))
          }
          if (stale()) return
        } else {
          writeProfile(profileFromRemote(owner, remote))
        }
        releaseWorkbench()
        return
      }
      const methods = await (call({ action: 'login-methods' }) as Promise<LoginMethodEntry[]>).catch(() => /* fallback-reviewed: login-methods-probe-plugin */ [])
      if (stale()) return
      renderLogin(methods, !!state.oauth)
    } catch (cause) {
      if (stale()) return
      if (cause instanceof CoreStartingError) { renderStarting(true, interactive); return }
      renderUnavailable(cause instanceof ProfileIdentityError ? cause.message : undefined, { interactive, diagnosticId: diagnosticIdForFailure(cause) })
    }
  }
  void load()

  return () => {
    destroyed = true
    abortActiveLoad()
    oauthTab?.close()
    gateActive = false
    stopPolling()
    stopRetry()
    container.replaceChildren()
    window.dispatchEvent(new Event('teams-account-profile-changed'))
  }
}
