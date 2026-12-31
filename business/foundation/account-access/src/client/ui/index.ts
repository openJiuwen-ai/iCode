// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { Context } from '@deepseek-ai/cordis'

import { UI_STATE_API_VERSION, confirmAction, createVisibilityAwarePoller, mountUiOverlay, trackUiDrafts, type UiMountContext, type UiStartupContext, type VisibilityAwarePoller, ui, uiIconSvg, uiToneForKey } from '@icode-teams/plugin-sdk/ui'
import { requireUiState, type UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState, accountSessionRefreshRequested, classifyBusinessFailure, isValidProfileText, sanitizeProfileSeed } from '../../contract.js'
import { installAccountIdentity } from './identity-provider.js'
export { uiExtensions } from './identity-provider.js'
import { bindProfile, ProfileIdentityError, type ProfileSession } from './profile-session.js'
import type { LoginMethod } from '../../contract.js'
import { OAuthBrowserTab } from './oauth-browser-tab.js'
import { clearProfile, directorySyncFailureMessage, displayProfile, formatPasswordLoginError, isStartupGateActive, mountStartupGate, readProfile, RETURN_ROUTE_KEY, saveProfileAvatar, saveProfileDetails, setDirectorySyncFailure, USERNAME_INPUT_PATTERN, writeProfile } from './startup-gate.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_STATE_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'account-access-page', slot: 'page', hostPage: 'account', title: '个人信息' },
  { id: 'account-access-startup', slot: 'startup', title: '登录 iCode Teams' },
]

const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character)
class AccountCallError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
}

const accountCardCss = `
[data-account-card]{background:transparent;border:0;box-shadow:none;padding:0;display:grid;gap:0;max-width:760px}
[data-account-card] .account-heading{margin:0 0 20px;font-size:22px;font-weight:650;letter-spacing:-.015em;line-height:1.25;color:var(--ui-color-text)}
[data-account-card] .account-identity{display:flex;align-items:center;gap:18px;padding:20px 22px;margin-bottom:8px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
[data-account-card] .account-identity-main{flex:1;min-width:0}
[data-account-card] .account-status{margin:0;flex-shrink:0}
[data-account-card] .avatar-wrap{position:relative;flex:none;width:64px;height:64px}
[data-account-card] .avatar-letter{width:64px;height:64px;border-radius:50%;display:grid;place-items:center;background:var(--ui-color-avatar-1);color:var(--ui-color-avatar-text);font-size:24px;font-weight:700;box-shadow:var(--ui-shadow-block)}
[data-account-card] .avatar-image{position:absolute;inset:0;width:100%;height:100%;border-radius:50%;object-fit:cover}
[data-account-card] .avatar-letter[hidden],[data-account-card] .avatar-image[hidden]{display:none}
[data-account-card] .avatar-edit{position:absolute;right:-2px;bottom:-2px;width:24px;height:24px;min-height:24px;padding:0;border-radius:50%;display:grid;place-items:center;background:var(--ui-color-surface);border:var(--ui-border-block);color:var(--ui-color-text-secondary);box-shadow:var(--ui-shadow-block);opacity:1;transition:border-color .15s,color .15s,background-color .15s}
[data-account-card] .avatar-edit:hover{border-color:var(--ui-color-primary);color:var(--ui-color-primary);background:var(--ui-color-primary-faint)}
[data-account-card] .avatar-edit svg{width:12px;height:12px}
[data-account-card] .account-nickname{margin:0 0 3px;font-size:18px;font-weight:650;letter-spacing:-.01em;color:var(--ui-color-text)}
[data-account-card] .account-meta-line{margin:0;font-size:13px;color:var(--ui-color-muted);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
[data-account-card] .account-meta-mono{font-family:var(--ui-font-family-mono);font-size:12.5px}
[data-account-card] .account-profile-fields{display:grid;gap:0}
[data-account-card] .account-profile-fields .ui-field,[data-account-card] .account-setting-row{display:grid;grid-template-columns:200px minmax(0,1fr);align-items:center;gap:24px;padding:18px 0;margin:0;border-bottom:1px solid var(--ui-color-divider);font-size:13.5px;font-weight:600;color:var(--ui-color-text)}
[data-account-card] .account-profile-fields .ui-field[hidden],[data-account-card] .account-setting-row[hidden]{display:none}
[data-account-card] .account-profile-fields .ui-field input{max-width:420px;width:100%;height:36px;padding:0 12px;border-radius:8px;box-sizing:border-box;font-weight:400}
[data-account-card] .account-profile-fields .ui-field input:not([readonly]):not(:disabled):focus{border-color:var(--ui-color-primary);box-shadow:0 0 0 3px var(--ui-color-primary-soft);outline:none}
[data-account-card] .account-color-swatches{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
[data-account-card] .account-color-swatch{width:26px;height:26px;min-height:26px;padding:0;border:0;border-radius:50%;cursor:pointer;transition:transform .12s ease,box-shadow .12s ease}
[data-account-card] .account-color-swatch:hover{transform:scale(1.1)}
[data-account-card] .account-color-swatch[aria-pressed="true"]{box-shadow:0 0 0 2px var(--ui-color-bg),0 0 0 4px var(--ui-color-primary)}
[data-account-card] .account-footer{padding-top:20px;margin-top:4px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
[data-account-card] .account-footer [data-action="logout"]{margin-left:auto}
[data-account-card] .account-directory-alert{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:14px 0 0;padding:10px 12px;border-radius:10px;background:var(--ui-color-warning-soft);color:var(--ui-color-warning);font-size:13px}
#account-access form:has([data-account-card])>[data-status]:not(.error){order:2;margin:10px 0 0;font-size:var(--ui-font-size-caption);color:var(--ui-color-faint)}
@media(max-width:640px){[data-account-card] .account-profile-fields .ui-field,[data-account-card] .account-setting-row{grid-template-columns:minmax(0,1fr);gap:8px}}
`

const avatarBinaryBudget = 39_000

const canvasBlob = (canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> => new Promise(resolve => canvas.toBlob(resolve, type, quality))

const encodeAvatar = async (file: File, signal: AbortSignal): Promise<{ bytesBase64: string; contentType: string }> => {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image()
    element.onerror = () => reject(new Error('图片无法解码'))
    element.onload = () => resolve(element)
    element.src = dataUrl
  })
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('头像上传已取消')
  const scale = Math.min(1, 192 / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.width * scale))
  canvas.height = Math.max(1, Math.round(image.height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('图片处理不可用')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const candidates: Array<{ blob: Blob | null; contentType: string }> = [{ blob: await canvasBlob(canvas, 'image/png', 0), contentType: 'image/png' }]
  const opaque = document.createElement('canvas')
  opaque.width = canvas.width
  opaque.height = canvas.height
  const opaqueContext = opaque.getContext('2d')
  if (opaqueContext) {
    opaqueContext.fillStyle = 'white'
    opaqueContext.fillRect(0, 0, opaque.width, opaque.height)
    opaqueContext.drawImage(canvas, 0, 0)
    for (const quality of [0.92, 0.75, 0.6]) candidates.push({ blob: await canvasBlob(opaque, 'image/jpeg', quality), contentType: 'image/jpeg' })
  }
  const chosen = candidates.find(candidate => candidate.blob && candidate.blob.size > 0 && candidate.blob.size <= avatarBinaryBudget)
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('头像上传已取消')
  const blob = chosen?.blob
  if (!blob) throw new Error('压缩后的头像仍过大，请换一张图片')
  const encoded = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('图片编码失败'))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      if (comma < 0) { reject(new Error('图片编码失败')); return }
      resolve(result.slice(comma + 1))
    }
    reader.readAsDataURL(blob)
  })
  if (encoded.length > 52_428) throw new Error('压缩后的头像仍过大，请换一张图片')
  return { bytesBase64: encoded, contentType: chosen.contentType }
}

export function mount(container: HTMLElement, context: UiMountContext) {
  if (context.contributionId === 'account-access-startup') return mountStartupGate(container, context as unknown as UiStartupContext)
  const drafts = trackUiDrafts(container, context, 'input[name=username],input[name=password],input[name=nickname],input[name=department]')
  container.id = 'account-access'
  container.innerHTML = `
<form class="${ui.form}">
  <p class="${ui.note}" data-status>正在读取账号状态…</p>
  <div data-view></div>
</form>`
  container.querySelector('form')!.addEventListener('submit', event => event.preventDefault())
  const view = container.querySelector<HTMLElement>('[data-view]')!
  const status = container.querySelector<HTMLElement>('[data-status]')!
  const show = (message: string, error = false) => { status.textContent = message; status.hidden = !message; status.classList.toggle('error', error) }
  const call = async (input: unknown, signal = context.signal) => {
    if (!context.observation) throw new Error('账号页面需要宿主观测能力')
    const response = await context.observation.tracedFetch('account-access.ui.call', '/api/bundles/account-access/call', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const body = await response.json()
    signal.throwIfAborted()
    if (!response.ok) {
      const status = typeof body?.status === 'number' && Number.isSafeInteger(body.status) && body.status >= 400 && body.status < 600 ? body.status : response.status
      const code = typeof body?.code === 'string' && body.code ? body.code : undefined
      throw withDiagnosticId(new AccountCallError(body.error ?? `请求失败 (${status})`, status, code), response)
    }
    if (['register', 'login', 'oauth-complete', 'logout', 'refresh'].includes((input as { action: string }).action)) {
      window.dispatchEvent(new Event(accountSessionRefreshRequested))
      await requireUiState(context).request(accountIdentityState, { type: 'refresh' }, context.signal)
    }
    return body.result
  }

  const reloadIfDeviceBindFailed = async (cause: unknown, onCommitted?: () => void): Promise<boolean> => {
    if (context.signal.aborted) return true
    if (!(cause instanceof AccountCallError)) return false
    try {
      const state = await call({ action: 'status' }) as { account: { username: string } | null; deviceBindError?: string }
      if (!state.account || !state.deviceBindError) return false
      onCommitted?.()
      sessionStorage.removeItem(RETURN_ROUTE_KEY)
      show('登录成功，正在进入…')
      location.reload()
      return true
    } catch (statusError) {
      if (!context.signal.aborted) show(`${failureMessage(cause)}；读取登录状态失败：${failureMessage(statusError)}`, true)
      return true
    }
  }

  let poller: VisibilityAwarePoller | undefined
  let oauthTab: OAuthBrowserTab | undefined
  const stopPolling = () => { poller?.stop(); poller = undefined }
  const startPolling = () => {
    stopPolling()
    poller = createVisibilityAwarePoller({
      intervalMs: 2_000,
      refreshOnFocus: true,
      signal: context.signal,
      tick: async () => {
        try {
          const state = await call({ action: 'status' }) as { account: { username: string } | null; oauth?: 'authorizing' | 'awaiting-completion' }
          if (!state.oauth) { stopPolling(); await load(); return }
          if (state.oauth === 'awaiting-completion') {
            stopPolling()
            show('正在完成登录…')
            await call({ action: 'oauth-complete' }) as { account: { username: string } }
            show('登录成功，正在进入…')
            location.reload()
          }
        } catch (error) {
          stopPolling()
          if (!await reloadIfDeviceBindFailed(error) && !context.signal.aborted) show(failureMessage(error), true)
        }
      },
    })
  }

  const oauthMethod = (methods: LoginMethod[]) => methods.find(method => method.kind === 'oauth2')
  let currentMethods: LoginMethod[] = []

  const renderLocal = (methods: LoginMethod[]) => {
    const section = document.createElement('section')
    section.className = ui.section
    section.innerHTML = `<h3>账号密码登录</h3>
<label class="${ui.field}">账号名<input name="username" autocomplete="username" minlength="3" maxlength="64" pattern="${USERNAME_INPUT_PATTERN}" required></label>
<label class="${ui.field}">密码<input name="password" type="password" autocomplete="current-password" minlength="8" maxlength="128" required></label>
<div class="${ui.actions}"><button type="button" class="${ui.buttonPrimary}" data-action="login">登录</button><button type="button" class="${ui.button}" data-action="register">注册新账号</button><button type="button" class="${ui.button}" data-action="back">返回选择登录方式</button></div>`
    section.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
      if (!button) return
      if (button.dataset.action === 'back') { drafts.discard(); show('请选择一种登录方式。'); renderSelector(methods); return }
      const form = button.form!
      const action = button.dataset.action!
      if (!form.reportValidity()) return
      const values = new FormData(form)
      const saved = drafts.capture(form)
      const fields = form.querySelectorAll<HTMLInputElement>('input')
      fields.forEach(field => { field.disabled = true })
      void (async () => {
        button.disabled = true
        show(action === 'register' ? '正在注册账号…' : '正在登录账号…')
        try {
          const body = await call({ action, username: values.get('username'), password: values.get('password') }) as { account: { username: string } | null }
          saved()
          if (body.account) {
            show('登录成功，正在进入…')
            location.reload()
            return
          }
          form.querySelector<HTMLInputElement>('[name=password]')!.value = ''; show('账号已创建，请登录。')
        } catch (error) {
          if (!await reloadIfDeviceBindFailed(error, saved) && !context.signal.aborted) show(action === 'login' ? formatPasswordLoginError(error) : failureMessage(error), true)
        } finally {
          button.disabled = false
          fields.forEach(field => { field.disabled = false })
        }
      })()
    })
    view.replaceChildren(section)
  }

  const renderOauth = (method: LoginMethod, authorizeUrl?: string, flowActive = false, manualBrowser = false) => {
    const section = document.createElement('section')
    section.className = ui.section
    const link = authorizeUrl ? `<a href="${escape(authorizeUrl)}" target="_blank" rel="noopener noreferrer">授权链接</a>` : ''
    section.innerHTML = `<h3>${escape(method.name)}</h3>
<p class="${ui.note}">${link ? manualBrowser ? `等待浏览器完成授权；可重新打开 ${link}。` : `等待浏览器完成授权；未自动打开时可打开 ${link}。` : '使用企业账号在浏览器中完成一次登录。'}</p>
<div class="${ui.actions}"><button type="button" class="${ui.buttonPrimary}" data-oauth-login ${flowActive ? 'disabled' : ''}>跳转验证</button>${flowActive ? `<button type="button" class="${ui.button}" data-oauth-cancel>取消本次登录</button>` : `<button type="button" class="${ui.button}" data-oauth-back>返回选择登录方式</button>`}</div>`
    if (flowActive) section.querySelector('[data-oauth-cancel]')!.addEventListener('click', event => {
      const button = event.currentTarget as HTMLButtonElement
      void (async () => {
        button.disabled = true
        try {
          await call({ action: 'oauth-cancel' })
          oauthTab?.close()
          stopPolling()
          show('已取消本次企业登录。')
          await load()
        } catch (error) {
          show(failureMessage(error), true)
        } finally {
          button.disabled = false
        }
      })()
    })
    else section.querySelector('[data-oauth-back]')!.addEventListener('click', () => { show('请选择一种登录方式。'); renderSelector(currentMethods) })
    section.querySelector('[data-oauth-login]')!.addEventListener('click', event => {
      const button = event.currentTarget as HTMLButtonElement
      oauthTab?.close()
      const opened = oauthTab = new OAuthBrowserTab(method.kind === 'oauth2' && method.browserMode === 'manual')
      void (async () => {
        button.disabled = true
        try {
          show('正在发起企业登录…')
          const result = await call({ action: 'oauth-login' }) as { oauth: string; authorizeUrl: string; browserError?: string; browserMode?: 'manual' }
          const browserError = opened.navigate(result)
          renderOauth(method, result.authorizeUrl, true, result.browserMode === 'manual')
          show(browserError || (result.browserMode === 'manual' ? '' : '已在浏览器打开授权页，完成后自动继续。'), Boolean(browserError))
          startPolling()
        } catch (error) {
          opened.close()
          show(failureMessage(error), true)
        } finally {
          button.disabled = false
        }
      })()
    })
    view.replaceChildren(section)
  }

  const renderSelector = (methods: LoginMethod[], selected?: 'local' | 'oauth') => {
    currentMethods = methods
    const oauth = oauthMethod(methods)
    if (selected === 'oauth' && oauth) return renderOauth(oauth, undefined, true)
    if (selected === 'local') return renderLocal(methods)
    const section = document.createElement('section')
    section.className = ui.section
    section.innerHTML = `<h3>选择登录方式</h3><div class="${ui.actions}" data-methods></div>`
    const holder = section.querySelector<HTMLElement>('[data-methods]')!
    const entries = [{ id: 'local', title: '账号密码登录', description: '使用平台账号直接登录' }, ...(oauth ? [{ id: 'oauth' as const, title: escape(oauth.name), description: '跳转企业统一登录门户' }] : [])]
    holder.replaceChildren(...entries.map(entry => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = ui.buttonSecondary
      button.dataset.method = entry.id
      button.innerHTML = `<strong>${entry.title}</strong><span class="${ui.note}">${entry.description}</span>`
      return button
    }))
    holder.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-method]')
      if (!button) return
      if (button.dataset.method === 'oauth') renderOauth(oauth!)
      else renderLocal(methods)
    })
    view.replaceChildren(section)
  }

  const renderLoggedIn = (session: ProfileSession) => {
    const { owner: account } = session
    const storedProfile = readProfile(account)
    const profile = storedProfile ?? displayProfile(account)
    let savedNickname = profile.nickname
    let savedDepartment = typeof profile.department === 'string' ? profile.department : ''
    const employeeId = typeof profile.employeeId === 'string' ? profile.employeeId.trim() : ''
    const metaText = (nick: string, dept: string) => (nick !== account.username
      ? `账号 ${account.username}${dept ? ` · ${dept}` : ''}`
      : dept || (employeeId ? '个人企业账号' : '个人账号'))
    const section = document.createElement('section')
    section.className = ui.section
    section.dataset.accountCard = ''
    const style = document.createElement('style')
    style.textContent = accountCardCss
    section.append(style)
    const defaultTone = uiToneForKey(account.username)
    const colorOptions = [...new Set([defaultTone, 'var(--ui-color-avatar-1)', 'var(--ui-color-avatar-2)', 'var(--ui-color-avatar-3)', 'var(--ui-color-avatar-4)', 'var(--ui-color-avatar-5)'])]
    let selectedColor = storedProfile && /^var\(--ui-color-(?:avatar-[1-5]|cat-[1-6])\)$/.test(storedProfile.color) ? storedProfile.color : defaultTone
    const card = document.createElement('div')
    card.innerHTML = `<h1 class="account-heading">个人资料</h1>
<div class="account-identity">
  <span class="avatar-wrap">
    <span class="avatar-letter" data-avatar-letter style="background:${selectedColor}">${escape(savedNickname.slice(0, 1).toUpperCase())}</span>
    <img class="avatar-image" data-avatar alt="个人头像" hidden>
    <button type="button" class="avatar-edit" data-action="change-avatar" aria-label="更换头像" title="更换头像">${uiIconSvg('pencil', 14)}</button>
    <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden data-avatar-file>
  </span>
  <div class="account-identity-main">
    <p class="account-nickname" data-account-nickname>${escape(savedNickname)}</p>
    <p class="account-meta-line" data-account-meta>${escape(metaText(savedNickname, savedDepartment))}</p>
  </div>
  <p class="${ui.pill} account-status" data-account-status data-tone="ok" data-dot="true" role="status">已登录</p>
</div>
<div class="account-profile-fields" data-profile-fields>
  <label class="${ui.field}">姓名<input name="nickname" autocomplete="name" required maxlength="64" value="${escape(savedNickname)}"></label>
  <label class="${ui.field}" data-employee-field ${employeeId ? '' : 'hidden'}>工号<input name="employee" value="${escape(employeeId)}" disabled></label>
  <label class="${ui.field}">部门<input name="department" maxlength="128" value="${escape(savedDepartment)}"></label>
  <div class="account-setting-row"><span>头像颜色</span><div class="account-color-swatches" data-avatar-colors></div></div>
</div>
<p class="account-directory-alert" data-directory-notice hidden>企业人员目录同步失败：<span data-directory-error></span> <button type="button" class="${ui.button}" data-retry-directory>重试</button></p>
<div class="account-footer ${ui.actions}"><button type="button" class="${ui.buttonPrimary}" data-action="save-profile" disabled>保存资料</button><button type="button" class="${ui.button}" data-action="claim-device">绑定当前设备</button><button type="button" class="${ui.buttonDanger}" data-action="logout">退出登录</button></div>`
    section.append(card)
    const avatarImage = card.querySelector<HTMLImageElement>('[data-avatar]')!
    const avatarLetter = card.querySelector<HTMLElement>('[data-avatar-letter]')!
    const avatarColors = card.querySelector<HTMLElement>('[data-avatar-colors]')!
    const renderColorSwatches = () => {
      avatarLetter.style.background = selectedColor
      avatarColors.replaceChildren(...colorOptions.map((tone, index) => {
        const swatch = document.createElement('button')
        swatch.type = 'button'
        swatch.className = 'account-color-swatch'
        swatch.style.background = tone
        swatch.setAttribute('aria-label', `头像颜色 ${index + 1}`)
        swatch.setAttribute('aria-pressed', String(tone === selectedColor))
        swatch.addEventListener('click', async () => {
          try {
            await session.verify()
            if (!view.contains(swatch)) return
            selectedColor = tone
            const current = readProfile(account) ?? displayProfile(account)
            writeProfile({ ...current, color: tone })
            window.dispatchEvent(new Event('teams-account-profile-changed'))
            renderColorSwatches()
          } catch (error) {
            if (!context.signal.aborted) show(failureMessage(error), true)
          }
        })
        return swatch
      }))
    }
    renderColorSwatches()
    const fileInput = card.querySelector<HTMLInputElement>('[data-avatar-file]')!
    const nicknameText = card.querySelector<HTMLElement>('[data-account-nickname]')!
    const metaElement = card.querySelector<HTMLElement>('[data-account-meta]')!
    const profileFields = card.querySelector<HTMLElement>('[data-profile-fields]')!
    const nicknameInput = profileFields.querySelector<HTMLInputElement>('[name=nickname]')!
    const departmentInput = profileFields.querySelector<HTMLInputElement>('[name=department]')!
    const saveButton = card.querySelector<HTMLButtonElement>('[data-action=save-profile]')!
    const directoryRetry = card.querySelector<HTMLButtonElement>('[data-retry-directory]')!
    directoryRetry.disabled = true
    let profileRevision = 0
    let savingProfile = false
    let loadingProfile = true
    const syncProfileDirty = () => {
      const changed = nicknameInput.value !== savedNickname || departmentInput.value !== savedDepartment
      directoryRetry.disabled = loadingProfile || savingProfile
      saveButton.disabled = loadingProfile || savingProfile || !changed
      if (!changed && !savingProfile) queueMicrotask(() => {
        if (nicknameInput.value === savedNickname && departmentInput.value === savedDepartment) drafts.discard(profileFields)
      })
    }
    const applySavedProfileDisplay = (nextNickname: string, nextDepartment: string, updateInputs: { nickname: boolean; department: boolean }) => {
      savedNickname = nextNickname
      savedDepartment = nextDepartment
      if (updateInputs.nickname) nicknameInput.value = savedNickname
      if (updateInputs.department) departmentInput.value = savedDepartment
      nicknameText.textContent = savedNickname
      avatarLetter.textContent = savedNickname.slice(0, 1).toUpperCase()
      metaElement.textContent = metaText(savedNickname, savedDepartment)
    }
    const saveProfile = () => {
      if (loadingProfile || savingProfile) return
      const nextNickname = nicknameInput.value.trim()
      if (!nextNickname) { show('请填写姓名。', true); nicknameInput.focus(); return }
      if (!isValidProfileText(nextNickname, 1, 64)) { show('姓名需为 1-64 个有效字符且不能包含控制字符。', true); nicknameInput.focus(); return }
      const nextDepartment = departmentInput.value.trim()
      if (!isValidProfileText(nextDepartment, 0, 128)) { show('部门长度不能超过 128 个字符且不能包含控制字符。', true); departmentInput.focus(); return }
      const saved = drafts.capture(profileFields)
      const revision = ++profileRevision
      savingProfile = true
      syncProfileDirty()
      nicknameInput.disabled = true
      departmentInput.disabled = true
      show('正在保存个人资料…')
      void (async () => {
        try {
          const remote = await session.profile({ action: 'profile-update', displayName: nextNickname, department: nextDepartment })
          if (context.signal.aborted || revision !== profileRevision || !view.contains(card)) return
          if (!remote || typeof remote !== 'object' || typeof remote.displayName !== 'string' || !remote.displayName) throw new Error('个人资料响应无效')
          const updated = saveProfileDetails(account, { nickname: remote.displayName, department: remote.department ?? '' })
          applySavedProfileDisplay(updated.nickname, updated.department, { nickname: true, department: true })
          saved()
          show('个人资料已保存。')
        } catch (error) {
          if (!context.signal.aborted && view.contains(card)) show(`个人资料保存失败：${failureMessage(error)}`, true)
        } finally {
          if (!context.signal.aborted && revision === profileRevision && view.contains(card)) {
            savingProfile = false
            nicknameInput.disabled = false
            departmentInput.disabled = false
            syncProfileDirty()
          }
        }
      })()
    }
    for (const input of [nicknameInput, departmentInput]) {
      input.addEventListener('input', syncProfileDirty)
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !saveButton.disabled) { event.preventDefault(); saveProfile() }
      })
    }
    void (async () => {
      try {
        const remote = await session.profile({ action: 'profile-get' })
        if (profileRevision !== 0 || context.signal.aborted || !view.contains(card)) return
        if (!remote || typeof remote !== 'object') throw new Error('个人资料响应无效')
        const hasRemote = remote.updatedAt !== undefined || remote.displayName !== undefined || remote.department !== undefined
        loadingProfile = false
        if (!hasRemote) { syncProfileDirty(); return }
        const remoteNickname = sanitizeProfileSeed(remote.displayName, 1, 64) ?? account.username
        const remoteDepartment = remote.department !== undefined ? (sanitizeProfileSeed(remote.department, 0, 128) ?? '') : (remote.updatedAt ? '' : savedDepartment)
        const nicknameClean = nicknameInput.value === savedNickname
        const departmentClean = departmentInput.value === savedDepartment
        const changed = remoteNickname !== savedNickname || remoteDepartment !== savedDepartment
        applySavedProfileDisplay(remoteNickname, remoteDepartment, { nickname: nicknameClean, department: departmentClean })
        const cached = readProfile(account)
        if (changed || !cached || cached.nickname !== remoteNickname || cached.department !== remoteDepartment) {
          saveProfileDetails(account, { nickname: remoteNickname, department: remoteDepartment })
        }
        syncProfileDirty()
      } catch (error) {
        if (!context.signal.aborted && profileRevision === 0 && view.contains(card)) {
          loadingProfile = error instanceof ProfileIdentityError
          syncProfileDirty()
          const classified = classifyBusinessFailure(error)
          if (classified.kind === 'offline') {
            status.title = failureMessage(error)
            show('云端服务暂不可达，当前展示本机资料。', false)
          } else {
            status.title = ''
            show(`个人资料加载失败：${failureMessage(error)}`, true)
          }
        }
      }
    })()
    const directoryNotice = card.querySelector<HTMLElement>('[data-directory-notice]')!
    const directoryError = card.querySelector<HTMLElement>('[data-directory-error]')!
    const employeeField = card.querySelector<HTMLElement>('[data-employee-field]')!
    const employeeInput = card.querySelector<HTMLInputElement>('[name=employee]')!
    const renderDirectoryNotice = () => {
      const message = directorySyncFailureMessage()
      directoryError.textContent = message
      directoryNotice.hidden = !message
    }
    renderDirectoryNotice()
    directoryRetry.addEventListener('click', () => {
      if (loadingProfile || savingProfile) return
      ++profileRevision
      savingProfile = true
      syncProfileDirty()
      void (async () => {
        try {
          const synced = await session.profile({ action: 'profile-sync' })
          if (context.signal.aborted || !view.contains(card)) return
          if (!synced || typeof synced !== 'object' || typeof synced.displayName !== 'string' || !synced.displayName) throw new Error('企业人员目录响应无效')
          setDirectorySyncFailure('')
          const remoteNickname = sanitizeProfileSeed(synced.displayName, 1, 64) ?? account.username
          const remoteDepartment = synced.department !== undefined ? (sanitizeProfileSeed(synced.department, 0, 128) ?? '') : savedDepartment
          const remoteEmployeeId = typeof synced.employeeNumber === 'string' && synced.employeeNumber ? synced.employeeNumber : employeeId
          const updated = saveProfileDetails(account, { nickname: remoteNickname, department: remoteDepartment, employeeId: remoteEmployeeId })
          employeeInput.value = remoteEmployeeId
          employeeField.hidden = !remoteEmployeeId
          applySavedProfileDisplay(updated.nickname, updated.department, { nickname: nicknameInput.value === savedNickname, department: departmentInput.value === savedDepartment })
          show('已从企业人员目录更新姓名、部门与工号。')
        } catch (error) {
          if (!context.signal.aborted && view.contains(card)) {
            if (error instanceof ProfileIdentityError) show(failureMessage(error), true)
            else setDirectorySyncFailure(failureMessage(error))
          }
        } finally {
          if (!context.signal.aborted && view.contains(card)) {
            savingProfile = false
            syncProfileDirty()
            renderDirectoryNotice()
          }
        }
      })()
    })
    const showAvatarImage = (dataUrl: string | null) => {
      avatarLetter.toggleAttribute('hidden', dataUrl !== null)
      avatarImage.toggleAttribute('hidden', dataUrl === null)
      if (dataUrl !== null) avatarImage.src = dataUrl
    }
    let avatarRevision = 0
    void (async () => {
      try {
        const image = await session.avatar({ action: 'avatar-image' }) as { contentType: string; bytesBase64: string } | null
        if (avatarRevision === 0 && !context.signal.aborted && view.contains(card)) {
          const dataUrl = image ? `data:${image.contentType};base64,${image.bytesBase64}` : null
          showAvatarImage(dataUrl)
          saveProfileAvatar(account, dataUrl)
        }
      } catch (error) {
        if (!context.signal.aborted && view.contains(card) && avatarRevision === 0) {
          const classified = classifyBusinessFailure(error)
          if (classified.kind === 'offline') {
            status.title = failureMessage(error)
            show('云端服务暂不可达，当前展示本机资料。', false)
          } else {
            status.title = ''
            show(`头像加载失败：${failureMessage(error)}`, true)
          }
        }
      }
    })()
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0]
      fileInput.value = ''
      if (!file) return
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) { show('仅支持 png、jpeg、gif 或 webp 图片。', true); return }
      if (file.size > 8 * 1024 * 1024) { show('图片过大，请选择 8MB 以内的文件。', true); return }
      const revision = ++avatarRevision
      void (async () => {
        show('正在上传头像…')
        try {
          const payload = await encodeAvatar(file, context.signal)
          await session.avatar({ action: 'avatar-upload', ...payload }) as { avatar?: { digest: string } }
          if (context.signal.aborted || revision !== avatarRevision || !view.contains(card)) return
          const dataUrl = `data:${payload.contentType};base64,${payload.bytesBase64}`
          showAvatarImage(dataUrl)
          saveProfileAvatar(account, dataUrl)
          show('头像已更新。')
        } catch (error) {
          if (!context.signal.aborted && view.contains(card)) show(`头像上传失败：${failureMessage(error)}`, true)
        }
      })()
    })
    card.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
      if (!button) return
      const action = button.dataset.action!
      if (action === 'change-avatar') { fileInput.click(); return }
      if (action === 'save-profile') { saveProfile(); return }
      void (async () => {
        if (action === 'logout') {
          const confirmed = await confirmAction({
            title: '退出登录',
            message: `确定退出当前账号「${account.username}」？`,
            detail: '退出后将清除本机登录会话，需重新登录才能继续使用。',
            confirmText: '退出登录',
            danger: true,
          })
          if (!confirmed || context.signal.aborted) return
        }
        button.disabled = true
        drafts.discard(profileFields)
        show(action === 'claim-device' ? '正在绑定当前设备…' : '正在退出登录…')
        try {
          const body = await call({ action }) as { account?: { username: string }; device?: { bound: boolean } }
          if (action === 'logout' && !body.account) { clearProfile(); location.hash = '#account'; location.reload(); return }
          const notice = body.device?.bound ? `当前设备已绑定到 ${body.account?.username}。` : !body.account ? '已退出登录。' : ''
          await load(notice)
        } catch (error) {
          show(failureMessage(error), true)
        } finally {
          button.disabled = false
        }
      })()
    })
    view.replaceChildren(section)
  }

  const load = async (notice = '') => {
    try {
      const state = await call({ action: 'status' }) as { account: { userId: string; username: string } | null; oauth?: 'authorizing' | 'awaiting-completion'; deviceBindError?: string }
      if (state.account) {
        stopPolling()
        const bindError = notice ? '' : (state.deviceBindError ?? '')
        renderLoggedIn(await bindProfile(context, state.account, call))
        show(notice || bindError, Boolean(bindError))
      } else {
        const methods = await call({ action: 'login-methods' }) as LoginMethod[]
        renderSelector(methods, state.oauth ? 'oauth' : undefined)
        show(notice || (state.oauth ? '企业登录授权进行中…' : '请选择一种登录方式。'))
        if (state.oauth) startPolling()
      }
      window.dispatchEvent(new Event('teams-account-profile-changed'))
    } catch (error) {
      show(failureMessage(error), true)
    }
  }
  void load()
  return () => { oauthTab?.close(); stopPolling(); container.replaceChildren() }
}

export function installAccountNavigationGuard(config: UiPluginConfig) {
  if (typeof document === 'undefined') return () => {}
  const returnKey = RETURN_ROUTE_KEY
  const overlay = document.createElement('div'); overlay.className = ui.dialog
  const card = document.createElement('div'); card.className = ui.dialogCard
  const message = document.createElement('p'), retry = document.createElement('button')
  retry.type = 'button'; retry.className = ui.buttonPrimary; retry.textContent = '重试'
  card.append(message, retry); overlay.append(card)
  let unmountOverlay: (() => void) | undefined
  const clearOverlay = () => { unmountOverlay?.(); unmountOverlay = undefined }
  const check = () => {
    clearOverlay()
    if (isStartupGateActive() || config.signal.aborted) return
    const snapshot = config.state.read(accountIdentityState)
    const accountPage = location.hash.split('?')[0] === '#account'
    if (snapshot.status !== 'ready') {
      if (!accountPage) { message.textContent = snapshot.status === 'failed' ? snapshot.error : '正在检查登录状态…'; overlay.setAttribute('role', snapshot.status === 'failed' ? 'alert' : 'status'); retry.hidden = snapshot.status !== 'failed'; unmountOverlay = mountUiOverlay(overlay, config.signal) }
      return
    }
    if (!snapshot.value.identity && !accountPage) { sessionStorage.setItem(returnKey, location.hash || '#home'); location.hash = '#account' }
    else if (snapshot.value.identity && accountPage) {
      const target = sessionStorage.getItem(returnKey)
      if (target && target.startsWith('#') && target.length <= 2048 && target.split('?')[0] !== '#account') { sessionStorage.removeItem(returnKey); location.hash = target }
    }
  }
  const unsubscribe = config.state.subscribe(accountIdentityState, check)
  retry.addEventListener('click', () => { void config.state.request(accountIdentityState, { type: 'refresh' }, config.signal).catch(config.signal.aborted ? () => {} : check) }, { signal: config.signal })
  window.addEventListener('hashchange', check, { signal: config.signal })
  window.addEventListener('teams-account-profile-changed', check, { signal: config.signal })
  check()
  return () => { unsubscribe(); clearOverlay() }
}

export default function accountAccessUi(_ctx: Context, config: UiPluginConfig) {
  installAccountIdentity(config)
  return [...contributions.map(config.register), installAccountNavigationGuard(config)]
}
