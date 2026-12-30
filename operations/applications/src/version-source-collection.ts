// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { VersionSourceCollectionState } from '../../../engineering/release/contracts/version-comparison.js'
import { checkedSourceComparison, checkedVersionComparisonOptions, latestComparisonReleases, sourceComparisonFile, validComparisonBranch, type VersionComparisonCapabilities } from './version-comparison.js'

async function readBoundedErrorDetail(response: Response): Promise<string | undefined> {
  if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    return undefined
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    const remaining = 2_048 - size
    if (remaining <= 0) {
      await response.body.cancel()
      break
    }
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
    chunks.push(slice)
    size += slice.length
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return undefined
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const body = parsed as { detail?: unknown; error?: unknown }
  const raw = typeof body.detail === 'string' && body.detail.trim() ? body.detail.trim()
    : typeof body.error === 'string' && body.error.trim() ? body.error.trim() : undefined
  return raw ? raw.replace(/[\r\n\t]+/g, ' ').slice(0, 200) : undefined
}

export function createVersionSourceCollection(capabilities: VersionComparisonCapabilities) {
  const options = checkedVersionComparisonOptions(capabilities.options), collector = options.collector
  if (collector && !capabilities.runCollection) throw new Error('source collection requires an independent operation lifetime')
  let state: VersionSourceCollectionState = collector
    ? { status: 'idle', automaticBranch: collector.branch, intervalMs: collector.intervalMs }
    : { status: 'unconfigured', message: '尚未配置源码采集服务' }
  let pending: Promise<void> | undefined, timer: ReturnType<typeof setInterval> | undefined, controller: AbortController | undefined, closed = false
  const now = () => new Date(capabilities.now()).toISOString()
  const status = () => ({ ...state })
  const start = (branch: string) => {
    if (closed) throw new HttpError(503, '源码采集已停止')
    if (!collector) throw new HttpError(503, '尚未配置源码采集服务')
    if (!validComparisonBranch(branch)) throw new HttpError(400, 'invalid source collection branch')
    if (pending) {
      if (state.branch !== branch) throw new HttpError(409, '其他分支正在采集，请等待完成')
      return status()
    }
    state = { status: 'running', automaticBranch: collector.branch, intervalMs: collector.intervalMs, branch, startedAt: now() }
    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)])
    let completedState: VersionSourceCollectionState | undefined
    pending = capabilities.runCollection!(() => capabilities.observe.run('control.version-comparison.collect', { branch }, async operation => {
      const token = (await readFile(collector.tokenFile, 'utf8')).trim()
      if (!token || /[\r\n]/.test(token)) throw new Error('source collector token file is empty or invalid')
      const response = await fetch(new URL('/internal/version-source/collect', collector.url), {
        method: 'POST', headers: { ...capabilities.observe.headers(), authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ branch }), redirect: 'error', signal,
      })
      if (!response.ok) {
        const detail = await readBoundedErrorDetail(response)
        throw new Error(`源码采集服务请求失败（HTTP ${response.status}${detail ? `：${detail}` : ''}）`)
      }
      let size = 0
      const chunks: Uint8Array[] = []
      if (!response.body) throw new Error('source collector returned an empty response')
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 4 * 1024 * 1024) throw new Error('source comparison snapshot exceeds size limit')
        chunks.push(chunk)
      }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const catalog = await capabilities.catalog()
      if (!catalog) throw new Error('发布目录不可用，无法核验采集结果')
      const latest = latestComparisonReleases(catalog, 'test')
      const snapshot = checkedSourceComparison(value, branch, catalog, latest)
      if (snapshot.catalogRevision !== catalog.revision) throw new Error('采集结果缺少当前发布目录身份')
      if ([...latest.keys()].some(id => !snapshot.components.some(item => item.componentId === id))) throw new Error('采集结果缺少平台组件比较')
      signal.throwIfAborted()
      const target = sourceComparisonFile(options, branch), temporary = `${target}.${randomUUID()}.tmp`
      await mkdir(dirname(target), { recursive: true })
      try {
        const file = await open(temporary, 'wx', 0o600)
        try { await file.writeFile(JSON.stringify(snapshot) + '\n'); await file.sync() } finally { await file.close() }
        signal.throwIfAborted()
        await rename(temporary, target)
      } finally { await rm(temporary, { force: true }) }
      operation.event('control.version-comparison.collected', { branch, commit: snapshot.commit, catalogRevision: catalog.revision })
      completedState = { ...state, status: 'succeeded', finishedAt: now() }
    })).then(() => {
      pending = undefined
      controller = undefined
      if (completedState) state = completedState
    }, error => {
      pending = undefined
      controller = undefined
      const failureMessage = error instanceof Error ? error.message : String(error)
      state = { ...state, status: 'failed', finishedAt: now(), message: failureMessage }
      capabilities.logError?.(branch, failureMessage)
    })
    return status()
  }
  return { status, start,
    startAutomatic() {
      if (!collector || timer || closed) return
      start(collector.branch)
      timer = setInterval(() => { if (!pending) start(collector.branch) }, collector.intervalMs)
      timer.unref()
    },
    async close() { closed = true; if (timer) clearInterval(timer); controller?.abort(); await pending },
  }
}
