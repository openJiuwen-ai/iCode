// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui, uiIconSvg, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { describeRecordsError, mountSessionRecords, type DataRecordBody, type RecordsCall } from '@icode-teams/internal-session-ui/session-records'
import { ProjectRequestError, isRecord, readRequestIdentity } from '@icode-teams/plugin-sdk/ui/workspace'
import { personalRecordsCall } from './session-management-call.js'
import {
  fetchPersonalSessionPresence,
  mountPersonalSessionContinue,
  type PersonalSessionContinueController,
} from './personal-session-continue-modal.js'

const isRecordsServiceUnavailable = (error: unknown): boolean =>
  error instanceof ProjectRequestError
  && (error.status === 404
    || error.status === 503
    || error.code === 'plugin-not-installed'
    || error.code === 'component-not-installed'
    || error.code === 'service-unavailable')

const describeError = (error: unknown) =>
  describeRecordsError(error, '会话记录服务', error instanceof ProjectRequestError ? error.status : undefined)

export function mountPersonalSessionRecords(container: HTMLElement, context: UiMountContext): () => void {
  const abort = new AbortController()
  const mountedSignal = AbortSignal.any([context.signal, abort.signal])

  let boundContext: UiMountContext | undefined = isRecord(context.regionInput) && context.regionInput.requestIdentity !== undefined
    ? context
    : undefined
  let identityPromise: Promise<UiMountContext> | undefined

  const continueModalHost = document.createElement('aside')
  continueModalHost.className = 'da-continue-modal-host'
  const continueController: PersonalSessionContinueController = mountPersonalSessionContinue(continueModalHost, boundContext ?? context)

  const ensureBoundContext = async (signal: AbortSignal): Promise<UiMountContext> => {
    if (boundContext) return boundContext
    if (!identityPromise) {
      identityPromise = readRequestIdentity(context, AbortSignal.any([mountedSignal, signal]))
        .then(identity => {
          const next: UiMountContext = {
            ...context,
            regionInput: { ...(isRecord(context.regionInput) ? context.regionInput : {}), requestIdentity: identity },
          }
          boundContext = next
          continueController.setContext(next)
          return next
        })
        .catch(cause => {
          identityPromise = undefined
          throw cause
        })
    }
    return identityPromise
  }

  const call: RecordsCall = async (action, payload, signal) => {
    const activeContext = await ensureBoundContext(signal)
    const scoped = action === 'products.list' || action === 'items.query' || action === 'stats.query'
    return personalRecordsCall(activeContext, action, scoped ? { ...payload, mine: true } : payload, signal)
  }

  const routeParts = () => {
    const query = new URLSearchParams(location.hash.split('?')[1])
    return ['tab=records', ...['team', 'project'].flatMap(key => query.has(key) ? [`${key}=${encodeURIComponent(query.get(key)!)}`] : [])]
  }

  const sessionLocations = new Map<string, 'local' | 'cloud'>()
  const derivationTimes = new Map<string, string>()
  const stagePills = new Map<string, HTMLSpanElement[]>()
  let lastPresenceKey = ''
  let presenceAbort: AbortController | undefined

  const externalSessionId = (recordKey: string): string =>
    (recordKey.startsWith('sess_dp_') ? recordKey.slice('sess_dp_'.length) : recordKey)

  const stageLabel = (reason: string): string => (reason === 'upstream_ingest' ? '已同步' : reason)

  const applyStagePill = (pill: HTMLSpanElement, recordKey: string, reason: string): void => {
    const sessionId = externalSessionId(recordKey)
    const location = sessionLocations.get(sessionId)
    const derivedAt = derivationTimes.get(sessionId)
    const row = pill.closest('tr')?.querySelector('.da-cell-sub-row')
    if (row) {
      row.querySelector('.da-cell-continued')?.remove()
      if (derivedAt) {
        const time = document.createElement('time')
        time.className = 'da-cell-continued'
        time.dateTime = derivedAt
        time.textContent = `接续于 ${new Date(derivedAt).toLocaleString('zh-CN', { hour12: false })}`
        row.prepend(time)
      }
    }
    if (location === 'local') {
      pill.className = 'da-cell-stage is-local'
      pill.textContent = '本机 · 已同步'
      pill.title = '本机存在原会话且已同步至云端，支持原地恢复'
      return
    }
    if (location === 'cloud') {
      pill.className = 'da-cell-stage is-cloud'
      pill.textContent = '仅云端'
      pill.title = '仅存在于云端（来自其他设备或本机已移除），可通过原生接续或带入历史对话继续'
      return
    }
    pill.className = 'da-cell-stage'
    pill.textContent = stageLabel(reason)
    pill.title = reason
  }

  const refreshPresence = (sessionIds: string[], force = false): void => {
    const uniqueIds = [...new Set(sessionIds.filter(Boolean))]
    if (!uniqueIds.length) return
    const key = uniqueIds.join('\0')
    if (!force && key === lastPresenceKey) return
    lastPresenceKey = key
    presenceAbort?.abort()
    const controller = new AbortController()
    presenceAbort = controller
    const signal = AbortSignal.any([mountedSignal, controller.signal])
    void (async () => {
      try {
        const activeContext = await ensureBoundContext(signal)
        const result = await fetchPersonalSessionPresence(activeContext, uniqueIds, signal)
        if (signal.aborted) return
        if (result && typeof result.locations === 'object' && result.locations !== null) {
          for (const [sid, loc] of Object.entries(result.locations)) {
            if (loc !== 'local' && loc !== 'cloud') continue
            sessionLocations.set(sid, loc)
            const derivedAt = result.derivedAt?.[sid]
            if (typeof derivedAt === 'string') derivationTimes.set(sid, derivedAt)
            else derivationTimes.delete(sid)
            const pills = stagePills.get(sid)
            if (pills) {
              for (const pill of pills) {
                applyStagePill(pill, pill.dataset.recordKey ?? sid, pill.dataset.checkpointReason ?? 'upstream_ingest')
              }
            }
          }
        }
      } catch (cause) {
        if (signal.aborted) return
        const message = describeError(cause)
        for (const sid of uniqueIds) {
          const pills = stagePills.get(sid)
          if (pills) {
            for (const pill of pills) pill.title = `${pill.dataset.checkpointReason ?? '已同步'}（本机状态暂不可查：${message}）`
          }
        }
      }
    })()
  }

  const openContinue = (record: DataRecordBody & { preview?: string }): void => {
    continueController.open({
      sessionId: externalSessionId(record.session_id),
      recordKey: record.session_id,
      title: record.preview,
      agentTool: record.agent_tool,
      sourceFormat: record.source_format,
      startedAt: record.started_at,
      objectSha256: record.object.sha256,
    })
  }

  const renderUnavailable = (list: HTMLElement, retry: () => void): void => {
    const section = document.createElement('section')
    section.className = ui.section
    const emptyBox = document.createElement('div')
    emptyBox.className = 'da-empty-state'
    const ico = document.createElement('div')
    ico.className = 'da-empty-ico'
    ico.setAttribute('aria-hidden', 'true')
    ico.innerHTML = uiIconSvg('clock', 22)
    const emptyTitle = Object.assign(document.createElement('p'), {
      className: 'da-empty-title',
      textContent: '会话记录服务暂未启用',
    })
    const emptyNote = Object.assign(document.createElement('p'), {
      className: ui.note,
      textContent: '当前环境未部署会话记录检索服务或服务暂不可用，可前往「同步管理」查看本机已采集会话。',
    })
    const retryBtn = document.createElement('button')
    retryBtn.type = 'button'
    retryBtn.className = ui.button
    retryBtn.textContent = '重新检查'
    retryBtn.addEventListener('click', retry)
    emptyBox.append(ico, emptyTitle, emptyNote, retryBtn)
    section.append(emptyBox)
    list.replaceChildren(section)
  }

  const dispose = mountSessionRecords(container, {
    id: 'session-records',
    scope: 'personal',
    hashPrefix: '#agent-sessions',
    signal: mountedSignal,
    call,
    describeError,
    continueModalHost,
    routeParts,
    openContinue,
    isUnavailable: isRecordsServiceUnavailable,
    renderUnavailable,
    showPresence(pills, force) {
      stagePills.clear()
      for (const [cpPill, record] of pills) {
        cpPill.dataset.recordKey = record.session_id
        cpPill.dataset.checkpointReason = record.checkpoint_reason
        applyStagePill(cpPill, record.session_id, record.checkpoint_reason)
        const sid = externalSessionId(record.session_id)
        const listForSession = stagePills.get(sid) ?? []
        listForSession.push(cpPill)
        stagePills.set(sid, listForSession)
      }
      refreshPresence([...stagePills.keys()], force)
    },
  })
  return () => {
    abort.abort()
    presenceAbort?.abort()
    continueController.dispose()
    dispose()
  }
}
