// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { Context } from '@deepseek-ai/cordis'

import { UI_API_VERSION, confirmAction, createVisibilityAwarePoller, trackUiDrafts, type UiMountContext, type VisibilityAwarePoller, ui } from '@icode-teams/plugin-sdk/ui'
import type { AuthProviderState, LoginResult } from '../../contract.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'auth-management-settings', slot: 'settings', title: '外部系统鉴权设置' },
]

const STYLE_ATTR = 'data-auth-management-ui'

const authManagementCss = `
#auth-management.am-root{width:100%;max-width:720px;justify-items:stretch;gap:var(--ui-space-3)}
#auth-management .am-status{margin:0;padding:10px 14px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.5}
#auth-management .am-status.ok{border-color:transparent;background:var(--ui-color-success-soft);color:var(--ui-color-success)}
#auth-management .am-status.error{border-color:transparent;background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
#auth-management .am-list{display:grid;gap:var(--ui-space-3)}
#auth-management .am-card{display:grid;gap:var(--ui-space-3);padding:var(--ui-card-padding);border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);transition:border-color .15s ease}
#auth-management .am-card[data-state="credentials-invalid"],#auth-management .am-card[data-state="error"]{border-color:var(--ui-color-danger)}
#auth-management .am-head{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap}
#auth-management .am-title-wrap{display:flex;align-items:center;gap:var(--ui-space-1);min-width:0;flex-wrap:wrap}
#auth-management .am-title-wrap h3{margin:0;font-size:16px;font-weight:600;line-height:1.35;color:var(--ui-color-text)}
#auth-management .am-kind{display:inline-flex;align-items:center;padding:2px 8px;border-radius:var(--ui-radius);background:var(--ui-color-fill);color:var(--ui-color-muted);font-size:var(--ui-font-size-caption);font-weight:500}
#auth-management .am-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:var(--ui-font-size-caption);font-weight:600;white-space:nowrap}
#auth-management .am-dot{width:6px;height:6px;border-radius:50%;flex:none}
#auth-management .am-badge[data-tone="success"]{background:var(--ui-color-success-soft);color:var(--ui-color-success)}
#auth-management .am-badge[data-tone="success"] .am-dot{background:var(--ui-color-online)}
#auth-management .am-badge[data-tone="primary"]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
#auth-management .am-badge[data-tone="primary"] .am-dot{background:var(--ui-color-primary)}
#auth-management .am-badge[data-tone="warning"]{background:var(--ui-color-warning-soft);color:var(--ui-color-warning)}
#auth-management .am-badge[data-tone="warning"] .am-dot{background:var(--ui-color-warning)}
#auth-management .am-badge[data-tone="danger"]{background:var(--ui-color-danger-soft);color:var(--ui-color-danger)}
#auth-management .am-badge[data-tone="danger"] .am-dot{background:var(--ui-color-danger)}
#auth-management .am-badge[data-tone="neutral"]{background:var(--ui-color-fill);color:var(--ui-color-muted)}
#auth-management .am-badge[data-tone="neutral"] .am-dot{background:var(--ui-color-faint)}
#auth-management .am-meta{display:grid;gap:10px;padding:12px 14px;border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken)}
#auth-management .am-facts{display:flex;flex-wrap:wrap;gap:6px 24px;align-items:baseline}
#auth-management .am-fact{display:inline-flex;align-items:baseline;gap:6px;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
#auth-management .am-fact code{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);font-weight:500;color:var(--ui-color-text);font-variant-numeric:tabular-nums}
#auth-management .am-bindings{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
#auth-management .am-chip-env{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);font-weight:500}
#auth-management .am-error{margin:0;padding:9px 12px;border-radius:var(--ui-radius);background:var(--ui-color-danger-soft);color:var(--ui-color-danger);font-size:var(--ui-font-size-note);line-height:1.45}
#auth-management .am-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2)}
#auth-management .am-form .ui-field{gap:6px}
#auth-management .am-form .ui-field input{height:34px;box-sizing:border-box;width:100%}
#auth-management .am-form .ui-field input:focus{outline:none;border-color:var(--ui-color-primary);box-shadow:0 0 0 2px var(--ui-color-primary-soft)}
#auth-management .am-auth-link{margin:0;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);line-height:1.5}
#auth-management .am-auth-link a{color:var(--ui-color-primary);font-weight:500;text-decoration:none}
#auth-management .am-auth-link a:hover{text-decoration:underline}
#auth-management .am-footer{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap;padding-top:var(--ui-space-2);border-top:1px solid var(--ui-color-divider)}
@media(max-width:560px){#auth-management .am-form{grid-template-columns:minmax(0,1fr)}}
`

function ensureStyles(container: HTMLElement) {
  const doc = container.ownerDocument
  if (!doc?.head || doc.head.querySelector(`style[${STYLE_ATTR}]`)) return
  const style = doc.createElement('style')
  style.setAttribute(STYLE_ATTR, '1')
  style.textContent = authManagementCss
  doc.head.append(style)
}

type StatusTone = 'success' | 'primary' | 'warning' | 'danger' | 'neutral'

const statusTone: Record<AuthProviderState['status'], StatusTone> = {
  authenticated: 'success',
  anonymous: 'neutral',
  authorizing: 'primary',
  'awaiting-completion': 'primary',
  expired: 'warning',
  'credentials-invalid': 'danger',
  error: 'danger',
}

function statusLabel(provider: Pick<AuthProviderState, 'kind' | 'status'>): string {
  switch (provider.status) {
    case 'authenticated': return '已生效'
    case 'anonymous': return provider.kind === 'server-exchange-token' ? '未配置' : '未登录'
    case 'authorizing': return '浏览器授权中…'
    case 'awaiting-completion': return '正在换取会话…'
    case 'expired': return '凭证已过期'
    case 'credentials-invalid': return '密码已失效'
    case 'error': return '异常'
  }
}

function formatExpiry(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)

export function mount(container: HTMLElement, context: UiMountContext) {
  ensureStyles(container)
  const drafts = trackUiDrafts(container, context, 'input[data-field]')
  container.id = 'auth-management'
  container.className = `${ui.stack} am-root`
  container.innerHTML = `<p class="${ui.note} am-status" data-status role="status" aria-live="polite">正在读取鉴权状态…</p><div class="${ui.list} am-list" data-providers></div>`
  const status = container.querySelector<HTMLElement>('[data-status]')!
  const list = container.querySelector<HTMLElement>('[data-providers]')!
  const show = (message: string, tone: 'info' | 'ok' | 'error' = 'info') => {
    status.textContent = message
    status.hidden = !message
    status.classList.toggle('error', tone === 'error')
    status.classList.toggle('ok', tone === 'ok')
  }
  const call = async (input: unknown) => {
    if (!context.observation) throw new Error('客户端观测能力不可用')
  const response = await context.observation.tracedFetch('auth.management.call', '/api/bundles/auth-management/call', { method: 'POST', signal: context.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const body = await response.json()
    context.signal.throwIfAborted()
    if (!response.ok) throw withDiagnosticId(new Error(body.error ?? `请求失败 (${response.status})`), response)
    return body.result
  }

  let latestProviders: AuthProviderState[] = []
  const editingKeys = new Set<string>()
  const authorizeLinks = new Map<string, string>()

  let poller: VisibilityAwarePoller | undefined
  const stopPolling = () => { poller?.stop(); poller = undefined }
  const startPolling = (sourceKey: string) => {
    stopPolling()
    poller = createVisibilityAwarePoller({
      intervalMs: 2_000,
      refreshOnFocus: true,
      signal: context.signal,
      tick: async () => {
        try {
          const { providers } = await call({ action: 'list' }) as { providers: AuthProviderState[] }
          render(providers)
          const state = providers.find(provider => provider.id === sourceKey)
          if (!state || state.status !== 'authorizing' && state.status !== 'awaiting-completion') { stopPolling(); return }
          if (state.status === 'awaiting-completion') {
            stopPolling()
            show('正在换取外部会话…')
            const result = await call({ action: 'complete', sourceKey }) as LoginResult
            show(result.state.subject ? `已登录 ${result.state.subject.userId}。` : '授权完成。', 'ok')
          }
        } catch (error) {
          stopPolling()
          show(failureMessage(error), 'error')
        }
      },
    })
  }

  const render = (providers: AuthProviderState[]) => {
    latestProviders = providers
    if (!providers.length) {
      list.innerHTML = `<p class="${ui.empty}">当前没有可用的外部系统。</p>`
      return
    }
    const previous = [...list.querySelectorAll<HTMLElement>('section[data-source-key]')]
    list.replaceChildren(...providers.map(provider => {
      const existing = previous.find(section => section.dataset.sourceKey === provider.id)
      const previousFields = new Map(
        [...(existing?.querySelectorAll<HTMLInputElement>('[data-field]') ?? [])].map(field => [field.dataset.field!, field]),
      )
      const section = existing ?? document.createElement('section')
      section.className = `${ui.section} am-card`
      section.dataset.sourceKey = provider.id
      section.dataset.kind = provider.kind
      section.dataset.state = provider.status

      const authorizeLink = authorizeLinks.get(provider.id)
      const authorizing = provider.status === 'authorizing' || provider.status === 'awaiting-completion'
      const usesPasswordForm = provider.kind === 'api-token' || provider.kind === 'server-exchange-token'
      const isEditing = editingKeys.has(provider.id)
      const showPasswordForm = usesPasswordForm && (
        isEditing
        || provider.status === 'anonymous'
        || provider.status === 'credentials-invalid'
        || provider.status === 'error'
      )
      const kindLabel = provider.kind === 'oauth2' ? 'OAuth2' : provider.kind === 'server-exchange-token' ? '企业部门凭证' : '账号密码'
      const subjectLabel = provider.subject
        ? (provider.subject.displayName ? `${provider.subject.displayName} (${provider.subject.userId})` : provider.subject.userId)
        : undefined

      const factsHtml = (subjectLabel || provider.expiresAt !== undefined)
        ? `<div class="am-facts">${
          subjectLabel ? `<span class="am-fact">账号<code>${escape(subjectLabel)}</code></span>` : ''
        }${
          provider.expiresAt !== undefined ? `<span class="am-fact">有效期至<code>${escape(formatExpiry(provider.expiresAt))}</code></span>` : ''
        }</div>`
        : ''

      const envHtml = provider.envVar ? `<div class="am-bindings"><span class="am-chip-env">${escape(provider.envVar)}</span></div>` : ''
      const metaHtml = (factsHtml || envHtml) ? `<div class="am-meta">${factsHtml}${envHtml}</div>` : ''
      const errorHtml = provider.lastError ? `<p class="am-error">${escape(provider.lastError)}</p>` : ''

      const defaultAccount = provider.subject?.userId ?? ''
      const formHtml = showPasswordForm
        ? `<div class="${ui.form} am-form">
<label class="${ui.field}">账号<input data-field="account" placeholder="输入账号" value="${escape(defaultAccount)}" autocomplete="off"></label>
<label class="${ui.field}">密码<input data-field="password" type="password" placeholder="${isEditing || provider.status === 'credentials-invalid' ? '输入新密码' : '输入密码'}" autocomplete="new-password"></label>
</div>`
        : ''

      const authLinkHtml = authorizing && authorizeLink
        ? `<p class="am-auth-link">等待浏览器完成授权；未自动打开时可打开 <a href="${escape(authorizeLink)}" target="_blank" rel="noopener">授权链接</a>。</p>`
        : ''

      const mainButtons: string[] = []
      if (usesPasswordForm) {
        if (showPasswordForm) {
          const submitLabel = provider.kind === 'server-exchange-token'
            ? (provider.status === 'anonymous' ? '保存并登录' : '保存新密码')
            : '登录'
          mainButtons.push(`<button type="button" class="${ui.buttonPrimary}" data-action="login">${submitLabel}</button>`)
          if (isEditing && provider.status !== 'anonymous') {
            mainButtons.push(`<button type="button" class="${ui.button}" data-action="cancel-edit">取消</button>`)
          }
        } else {
          const editLabel = provider.kind === 'server-exchange-token' ? '更新密码' : '重新登录'
          mainButtons.push(`<button type="button" class="${ui.buttonSecondary}" data-action="edit">${editLabel}</button>`)
          if (provider.kind === 'server-exchange-token') {
            mainButtons.push(`<button type="button" class="${ui.button}" data-action="refresh">刷新凭证</button>`)
          }
        }
      } else {
        const oauthClass = provider.status === 'authenticated' ? ui.button : ui.buttonPrimary
        const oauthLabel = provider.status === 'authenticated' ? '重新授权' : '登录'
        mainButtons.push(`<button type="button" class="${oauthClass}" data-action="login">${oauthLabel}</button>`)
      }
      mainButtons.push(`<button type="button" class="${ui.button}" data-action="diagnose">诊断</button>`)

      const dangerButton = provider.status !== 'anonymous'
        ? `<button type="button" class="${ui.buttonDanger}" data-action="logout">${provider.kind === 'server-exchange-token' ? '清除凭据' : '退出登录'}</button>`
        : ''

      section.innerHTML = `<div class="am-head">
  <div class="am-title-wrap">
    <h3>${escape(provider.name)}</h3>
    <span class="am-kind">${kindLabel}</span>
  </div>
  <span class="am-badge" data-tone="${statusTone[provider.status]}"><span class="am-dot" aria-hidden="true"></span>${statusLabel(provider)}</span>
</div>
${metaHtml}
${errorHtml}
${formHtml}
${authLinkHtml}
<div class="am-footer">
  <div class="${ui.actions}">${mainButtons.join('')}</div>
  ${dangerButton ? `<div class="${ui.actions}">${dangerButton}</div>` : ''}
</div>`

      if (showPasswordForm) {
        section.querySelectorAll<HTMLInputElement>('[data-field]').forEach(field => {
          const preserved = previousFields.get(field.dataset.field!)
          if (preserved) {
            preserved.disabled = false
            field.replaceWith(preserved)
          }
        })
      }
      return section
    }))
  }

  const runAction = async (button: HTMLButtonElement) => {
    const section = button.closest<HTMLElement>('section[data-source-key]')!
    const sourceKey = section.dataset.sourceKey!
    const kind = section.dataset.kind as AuthProviderState['kind']
    const action = button.dataset.action!
    const provider = latestProviders.find(item => item.id === sourceKey)

    if (action === 'edit') {
      editingKeys.add(sourceKey)
      render(latestProviders)
      const updated = list.querySelector<HTMLElement>(`section[data-source-key="${CSS.escape(sourceKey)}"]`)
      const targetInput = updated?.querySelector<HTMLInputElement>('input[data-field="password"]')
        ?? updated?.querySelector<HTMLInputElement>('input[data-field="account"]')
      targetInput?.focus()
      return
    }
    if (action === 'cancel-edit') {
      editingKeys.delete(sourceKey)
      drafts.discard(section)
      render(latestProviders)
      return
    }
    if (action === 'logout') {
      const confirmed = await confirmAction({
        title: kind === 'server-exchange-token' ? '清除本地凭据' : '退出登录',
        message: kind === 'server-exchange-token'
          ? `确认清除「${provider?.name ?? sourceKey}」已保存的凭据？`
          : `确认退出「${provider?.name ?? sourceKey}」的当前会话？`,
        detail: kind === 'server-exchange-token' ? '本地加密保存的账号密码与缓存凭证将被一并删除，需要重新输入后才能继续使用。' : undefined,
        confirmText: kind === 'server-exchange-token' ? '确认清除' : '确认退出',
        danger: true,
      })
      if (!confirmed) return
    }

    const buttons = [...section.querySelectorAll<HTMLButtonElement>('button[data-action]')]
    const fields = [...section.querySelectorAll<HTMLInputElement>('[data-field]')]
    buttons.forEach(item => { item.disabled = true })
    fields.forEach(field => { field.disabled = true })
    try {
      if (action === 'login') {
        if (kind === 'api-token' || kind === 'server-exchange-token') {
          const accountInput = section.querySelector<HTMLInputElement>('input[data-field="account"]')
          const passwordInput = section.querySelector<HTMLInputElement>('input[data-field="password"]')
          const account = accountInput?.value ?? ''
          const password = passwordInput?.value ?? ''
          if (!account.trim() || !password) throw new Error('请输入账号和密码')
          const saved = drafts.capture(section)
          const result = await call({ action, sourceKey, input: { account, password } }) as LoginResult
          show(result.state.subject ? `已生效：${result.state.subject.userId}` : '登录完成。', 'ok')
          saved()
          if (passwordInput) passwordInput.value = ''
          editingKeys.delete(sourceKey)
        } else {
          const result = await call({ action, sourceKey }) as { state: AuthProviderState; authorizeUrl: string; browserError?: string }
          authorizeLinks.set(sourceKey, result.authorizeUrl)
          show(result.browserError ? `浏览器未能自动打开（${result.browserError}），请使用列表中的授权链接。` : '已在浏览器打开授权页，完成后自动继续。')
          startPolling(sourceKey)
        }
      } else {
        const result = await call({ action, sourceKey }) as { state: AuthProviderState }
        if (action === 'logout') editingKeys.delete(sourceKey)
        const tone = action === 'diagnose'
          ? (result.state.status === 'authenticated' ? 'ok' : result.state.lastError ? 'error' : 'info')
          : 'ok'
        show(action === 'diagnose'
          ? `诊断完成：${statusLabel(result.state)}${result.state.lastError ? `（${result.state.lastError}）` : ''}。`
          : action === 'refresh'
            ? '凭证已刷新。'
            : kind === 'server-exchange-token' ? '已清除本地凭据。' : '已退出登录。', tone)
      }
      const { providers } = await call({ action: 'list' }) as { providers: AuthProviderState[] }
      render(providers)
    } catch (error) {
      show(failureMessage(error), 'error')
    } finally {
      buttons.forEach(item => { item.disabled = false })
      fields.forEach(field => { field.disabled = false })
    }
  }

  list.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
    if (!button) return
    void runAction(button)
  })

  list.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return
    const target = event.target
    if (!(target instanceof HTMLInputElement) || !target.matches('[data-field]')) return
    const section = target.closest<HTMLElement>('section[data-source-key]')
    const loginButton = section?.querySelector<HTMLButtonElement>('button[data-action="login"]')
    if (!loginButton || loginButton.disabled) return
    event.preventDefault()
    void runAction(loginButton)
  })

  void (async () => {
    try {
      const result = await call({ action: 'list' }) as { providers: AuthProviderState[]; sourcesUnavailable?: string }
      render(result.providers)
      const pending = result.providers.find(provider => provider.status === 'authorizing' || provider.status === 'awaiting-completion')
      if (result.sourcesUnavailable) show(`无法获取可用系统列表：${result.sourcesUnavailable}`, 'error')
      else if (pending) { show('存在进行中的授权流程，等待浏览器返回…'); startPolling(pending.id) }
      else show('')
    } catch (error) {
      show(failureMessage(error), 'error')
    }
  })()
  return () => { stopPolling(); container.replaceChildren() }
}

export default function authManagementUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}
