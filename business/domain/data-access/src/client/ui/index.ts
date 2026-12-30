// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_STRUCTURE_API_VERSION, ui, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { describeRecordsError, mountSessionRecords, type RecordActions } from '@icode-teams/internal-session-ui/session-records'
import type { DataAccessResponse, AccessListResponse, OptionsListResponse } from '../../contract.js'

export { csvEscape } from '@icode-teams/internal-session-ui/session-records'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION
export const uiApi = UI_STRUCTURE_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'data-access-page', slot: 'page', title: '数据开放', groupId: 'shared', navigation: 'hidden' },
  { id: 'data-access-settings', slot: 'settings', title: '数据开放设置' },
]

class CallError extends Error {
  readonly status: number
  readonly code?: string
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const describeError = (error: unknown) =>
  describeRecordsError(error, '数据服务', error instanceof CallError ? error.status : undefined)

const bindCall = (context: UiMountContext) => async (input: unknown, signal: AbortSignal): Promise<DataAccessResponse> => {
  if (!context.observation) throw new Error('客户端观测能力不可用')
  let response: Response
  try {
    response = await context.observation.tracedFetch('data.access.call', '/api/bundles/data-access/call', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw withDiagnosticId(new CallError('网络连接失败：无法访问数据服务，请检查网络后重试。', 0, 'business-transport-unreachable'), error)
  }
  const body = await response.json() as { result?: DataAccessResponse; error?: string; status?: unknown; code?: unknown }
  if (!response.ok) {
    const raw = body.error ?? `请求失败 (${response.status})`
    const status = typeof body.status === 'number' && Number.isSafeInteger(body.status) && body.status >= 400 && body.status < 600 ? body.status : response.status
    const code = typeof body.code === 'string' && body.code ? body.code : undefined
    const friendly = status === 401 ? '登录已过期或未登录，请重新登录后再试。'
      : status === 403 ? '当前账号没有执行此操作的权限，请联系管理员。'
      : status === 404 ? '请求的数据不存在，可能已被删除或尚未同步。'
      : status === 429 ? '请求过于频繁，已被限流，请稍后重试。'
      : status >= 500 ? `数据服务暂时不可用（${status}），请稍后重试。`
      : raw
    throw withDiagnosticId(new CallError(friendly === raw ? raw : `${friendly}（${raw}）`, status, code), response)
  }
  if (!body.result) throw withDiagnosticId(new Error('数据开放响应缺少结果'), response)
  return body.result
}

const ACCESS_SCOPE_PAGE_SIZE = 20

function mountAccessScope(container: HTMLElement, signal: AbortSignal, call: ReturnType<typeof bindCall>): void {
  const panel = document.createElement('section')
  panel.className = 'da-access-scope'
  const title = document.createElement('h3')
  title.textContent = '互读范围'
  const body = document.createElement('div')
  body.className = ui.section
  const help = Object.assign(document.createElement('span'), {
    textContent: 'ⓘ', tabIndex: 0, className: ui.note,
    title: '开启后，群内成员可互读彼此已上报的数据。退出群组即失去权限。只有群主和管理员可以更改。',
  })
  help.setAttribute('role', 'img')
  help.setAttribute('aria-label', help.title)
  const heading = Object.assign(document.createElement('div'), { className: ui.actions })
  heading.append(title, help)
  panel.append(heading, body)
  const candidateNames = new Map<string, string>()
  let candidatesLoaded = false
  let searchQuery = ''
  let currentPage = 1
  let reloadSeq = 0
  const reload = async () => {
    const seq = ++reloadSeq
    body.textContent = '加载互读范围中…'
    try {
      if (!candidatesLoaded) {
        try {
          const candidates = await call({ action: 'options.list' }, signal) as OptionsListResponse
          if (signal.aborted || seq !== reloadSeq) return
          for (const user of candidates.users) candidateNames.set(user.id, user.username)
          candidatesLoaded = true
        } catch {
          if (signal.aborted || seq !== reloadSeq) return
        }
      }
      const result = await call({ action: 'access.list' }, signal) as AccessListResponse
      if (signal.aborted || seq !== reloadSeq) return
      if (!Number.isSafeInteger(result.revision) || !Array.isArray(result.groups)) throw new Error('互读范围响应无效')
      const memberNames = new Map(candidateNames)
      for (const [id, name] of Object.entries(result.usernames ?? {})) memberNames.set(id, name)
      body.replaceChildren()
      if (!result.groups.length) {
        body.append(Object.assign(document.createElement('p'), { className: ui.empty,
          textContent: '尚未加入任何群组：当前只有本人可读自己的数据。' }))
        return
      }
      const toolbar = document.createElement('div')
      toolbar.className = ui.actions
      toolbar.style.margin = 'var(--ui-space-2) 0'
      const searchInput = document.createElement('input')
      searchInput.type = 'search'
      searchInput.className = ui.searchInput
      searchInput.placeholder = '搜索群组名、成员或 ID'
      searchInput.setAttribute('aria-label', '搜索群组')
      searchInput.value = searchQuery
      searchInput.style.width = 'min(100%, 32rem)'
      searchInput.style.minWidth = '0'
      const clear = Object.assign(document.createElement('button'), { type: 'button', className: ui.button, textContent: '清空搜索', hidden: !searchQuery })
      clear.addEventListener('click', () => {
        searchInput.value = ''
        searchInput.dispatchEvent(new Event('input'))
        searchInput.focus()
      })
      toolbar.append(searchInput, clear)
      const listHost = document.createElement('div')
      body.append(toolbar, listHost)

      const matchesGroup = (group: AccessListResponse['groups'][number], needle: string): boolean => {
        if (!needle) return true
        if (group.name.toLowerCase().includes(needle) || group.id.toLowerCase().includes(needle)) return true
        if (group.ownerUserId.toLowerCase().includes(needle)) return true
        if ((memberNames.get(group.ownerUserId) ?? '').toLowerCase().includes(needle)) return true
        return group.userIds.some(id => id.toLowerCase().includes(needle) || (memberNames.get(id) ?? '').toLowerCase().includes(needle))
      }

      const renderGroups = (): void => {
        const needle = searchQuery.trim().toLowerCase()
        const filtered = needle ? result.groups.filter(group => matchesGroup(group, needle)) : result.groups
        if (!filtered.length) {
          listHost.replaceChildren(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '没有匹配的群组' }))
          return
        }
        const totalPages = Math.max(1, Math.ceil(filtered.length / ACCESS_SCOPE_PAGE_SIZE))
        currentPage = Math.min(Math.max(1, currentPage), totalPages)
        const start = (currentPage - 1) * ACCESS_SCOPE_PAGE_SIZE
        const visibleGroups = filtered.slice(start, start + ACCESS_SCOPE_PAGE_SIZE)

        const table = document.createElement('table')
        table.className = ui.table
        const head = table.createTHead().insertRow()
        for (const label of ['群组名', '群主', '成员数', '成员', '数据共享']) {
          const cell = document.createElement('th')
          cell.textContent = label
          head.append(cell)
        }
        const rows = table.createTBody()
        for (const group of visibleGroups) {
          const row = rows.insertRow()
          row.insertCell().textContent = group.name
          const ownerName = memberNames.get(group.ownerUserId)
          const owner = row.insertCell()
          owner.textContent = ownerName ? `${ownerName}（${group.ownerUserId.slice(0, 8)}…）` : group.ownerUserId
          owner.title = group.ownerUserId
          row.insertCell().textContent = String(group.userIds.length)
          const members = row.insertCell()
          members.textContent = group.userIds.map(id => memberNames.get(id) ?? id).join('、')
          members.title = group.userIds.join('、')
          const sharingCell = row.insertCell()
          const sharingStatus = Object.assign(document.createElement('span'), { textContent: group.sharing ? '已开启' : '已关闭' })
          const sharingActions = document.createElement('div')
          sharingActions.className = ui.actions
          sharingActions.append(sharingStatus)
          sharingCell.append(sharingActions)
          if (group.manageable) {
            const toggle = Object.assign(document.createElement('button'), { type: 'button', className: ui.buttonSecondary, textContent: group.sharing ? '关闭数据共享' : '开启数据共享' })
            toggle.setAttribute('aria-pressed', String(group.sharing))
            toggle.addEventListener('click', () => {
              void (async () => {
                toggle.disabled = true
                try {
                  await call({ action: 'sharing.set', group_id: group.id, enabled: !group.sharing }, signal)
                  await reload()
                } catch (error) {
                  if (signal.aborted) return
                  toggle.disabled = false
                  sharingStatus.textContent = describeError(error)
                  sharingStatus.setAttribute('role', 'alert')
                }
              })()
            })
            sharingActions.append(toggle)
          }
        }

        if (totalPages > 1) {
          const pager = document.createElement('div')
          pager.className = ui.actions
          pager.style.marginTop = 'var(--ui-space-2)'
          const summary = Object.assign(document.createElement('span'), {
            className: ui.note,
            textContent: `第 ${currentPage} / ${totalPages} 页 · 共 ${filtered.length} 个群组`,
          })
          summary.style.marginRight = 'auto'
          const prev = Object.assign(document.createElement('button'), {
            type: 'button', className: ui.buttonSecondary, textContent: '上一页', disabled: currentPage <= 1,
          })
          prev.addEventListener('click', () => {
            if (currentPage <= 1) return
            currentPage -= 1
            renderGroups()
          })
          const next = Object.assign(document.createElement('button'), {
            type: 'button', className: ui.buttonSecondary, textContent: '下一页', disabled: currentPage >= totalPages,
          })
          next.addEventListener('click', () => {
            if (currentPage >= totalPages) return
            currentPage += 1
            renderGroups()
          })
          pager.append(summary, prev, next)
          listHost.replaceChildren(table, pager)
        } else {
          listHost.replaceChildren(table)
        }
      }

      searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value
        clear.hidden = !searchQuery
        currentPage = 1
        renderGroups()
      })
      renderGroups()
    } catch (error) {
      if (signal.aborted || seq !== reloadSeq) return
      body.textContent = describeError(error)
      const retry = Object.assign(document.createElement('button'), { type: 'button', className: ui.buttonSecondary, textContent: '重新读取' })
      retry.addEventListener('click', () => { void reload() })
      body.append(retry)
    }
  }
  container.append(panel)
  void reload()
}

function mountDataAccessSettings(container: HTMLElement, call: ReturnType<typeof bindCall>): () => void {
  container.classList.add('da-page')
  const root = document.createElement('div')
  root.className = ui.section
  const title = document.createElement('h2')
  title.textContent = '数据开放'
  const versionInfo = document.createElement('details')
  versionInfo.className = ui.section
  versionInfo.append(Object.assign(document.createElement('summary'), { textContent: '版本信息' }))
  const meta = document.createElement('dl')
  for (const [label, value] of [['插件版本', version], ['UI 接口版本', String(uiApi)]] as const) {
    const dt = document.createElement('dt')
    dt.textContent = label
    const dd = document.createElement('dd')
    dd.textContent = value
    meta.append(dt, dd)
  }
  const abort = new AbortController()
  const scope = document.createElement('div')
  mountAccessScope(scope, abort.signal, call)
  versionInfo.append(meta)
  root.append(title, scope, versionInfo)
  container.replaceChildren(root)
  return () => { abort.abort(); container.replaceChildren() }
}

export function mount(container: HTMLElement, context: UiMountContext) {
  const call = bindCall(context)
  if (context?.contributionId === 'data-access-settings') return mountDataAccessSettings(container, call)
  return mountSessionRecords(container, {
    id: 'data-access',
    scope: 'shared',
    hashPrefix: '#extension/data-access/data-access-page',
    signal: context.signal,
    describeError,
    call: async <A extends keyof RecordActions>(action: A, payload: Record<string, unknown>, signal: AbortSignal) =>
      await call({ action, ...payload }, signal) as RecordActions[A],
    async loadOptions(signal) {
      const options = await call({ action: 'options.list' }, signal)
      if (!('teams' in options) || !Array.isArray(options.teams) || !Array.isArray(options.users)) throw new Error('数据开放响应缺少候选选项')
      return { teams: options.teams, users: options.users }
    },
    async loadGroups(signal) {
      const access = await call({ action: 'access.list' }, signal)
      if (!('groups' in access) || !Array.isArray(access.groups)) throw new Error('数据开放响应缺少群组事实')
      return access.groups
    },
  })
}

export default function dataAccessUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}
