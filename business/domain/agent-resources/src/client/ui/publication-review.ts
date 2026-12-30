// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type { PublishPreparation, PublishReviewPackage } from '../../shared/local-resource-contract.js'
import { publishPreviewChunkBytes } from '../../shared/local-resource-contract.js'

type Content = Extract<PublishPreparation, { state: 'content' }>
type File = PublishReviewPackage['files'][number]
type FileView = Extract<PublishPreparation, { state: 'file' }>

export type PublicationFileReader = (content: Content, side: 'current' | 'previous', file: File, offset: number) => Promise<FileView>

export function mountPublicationFiles(panel: HTMLElement, content: Content, read: PublicationFileReader, signal: AbortSignal, onBlocked: (blocked: boolean) => void) {
  const doc = panel.ownerDocument
  const files = doc.createElement('div'), navigation = doc.createElement('div'); navigation.className = ui.actions
  const notice = doc.createElement('p'); notice.className = ui.note
  let pending = 0, tail: Promise<void> = Promise.resolve(), page = 0
  const failed = new Set<string>(), oldFiles = new Map(content.comparison.previous?.files.map(file => [file.path, file]) ?? [])
  const currentPaths = new Set(content.review.files.map(file => file.path))
  const rows = [...content.review.files.map(file => ({ file, old: oldFiles.get(file.path), removed: false })), ...[...oldFiles.values()].filter(file => !currentPaths.has(file.path)).map(file => ({ file, old: file, removed: true }))]
  const sync = () => { if (signal.aborted) return; onBlocked(pending > 0 || failed.size > 0); notice.textContent = failed.size ? '文件读取未完成，请重试或返回修改。' : '' }
  const preview = (side: 'current' | 'previous', file: File, parent: HTMLElement) => {
    const container = doc.createElement('section'), label = doc.createElement('p'), text = doc.createElement('pre'), controls = doc.createElement('div')
    controls.className = ui.actions; text.style.whiteSpace = 'pre-wrap'; text.style.overflowWrap = 'anywhere'
    const previous = doc.createElement('button'), next = doc.createElement('button'), retry = doc.createElement('button')
    for (const button of [previous, next, retry]) { button.type = 'button'; button.className = ui.button }
    previous.textContent = '上一段'; next.textContent = '下一段'; retry.textContent = '重新读取'; retry.style.display = 'none'
    let offset = 0, length = 0, busy = false, requested = 0
    const key = side + ':' + file.path
    const load = (start: number) => {
      if (busy) return
      requested = start; busy = true; pending++; sync(); previous.disabled = true; next.disabled = true; retry.disabled = true
      const work = async () => {
        try {
          if (signal.aborted || !container.isConnected) return
          const value = await read(content, side, file, start)
          if (signal.aborted || !container.isConnected) return
          if (value.side !== side || value.path !== file.path || value.sha256 !== file.sha256 || value.offset !== start || value.totalBytes !== file.bytes || value.packageSha256 !== content.packageSha256) throw new Error('文件预览与已核对的版本不一致')
          let binary: string
          try { binary = atob(value.content) }
          catch (error) { throw new Error(`附件「${file.path}」编码无效，请重新读取后核对`, { cause: error }) }
          if (btoa(binary) !== value.content || binary.length !== Math.min(publishPreviewChunkBytes, file.bytes - start)) throw new Error(`附件「${file.path}」编码无效，请重新读取后核对`)
          const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
          offset = start; length = bytes.length
          label.textContent = `${side === 'previous' ? '旧版' : '当前'} · 字节 ${offset}–${offset + length} / ${file.bytes}`
          let leading = 0
          if (offset) while (leading < Math.min(3, bytes.length) && (bytes[leading]! & 0xc0) === 0x80) leading++
          try { text.textContent = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(leading), { stream: offset + length < file.bytes }) }
          catch { text.textContent = '此附件不是 UTF-8 文本，无法在此预览；请在原文件中核对后再发布。' }
          failed.delete(key); retry.style.display = 'none'
          previous.disabled = offset === 0; next.disabled = offset + length >= file.bytes
        } catch (error) {
          failed.add(key); label.textContent = `${side === 'previous' ? '旧版' : '当前'} · ${file.path}`
          text.textContent = failureMessage(error); retry.style.display = ''
        } finally { busy = false; pending--; retry.disabled = false; sync() }
      }
      tail = tail.then(work)
    }
    previous.addEventListener('click', () => load(Math.max(0, offset - (publishPreviewChunkBytes - 3))))
    next.addEventListener('click', () => load(offset + Math.max(1, length - 3)))
    retry.addEventListener('click', () => load(requested))
    container.append(label, text, controls); controls.append(previous, next, retry); parent.append(container); load(0)
  }
  const draw = () => {
    files.replaceChildren(); navigation.replaceChildren()
    for (const row of rows.slice(page * 100, (page + 1) * 100)) {
      const details = doc.createElement('details'), title = doc.createElement('summary')
      title.textContent = `${row.removed ? '移除' : row.old?.sha256 === row.file.sha256 && !!row.old.executable === !!row.file.executable ? '未变' : row.old ? '修改' : '新增'} · ${row.file.path} · ${row.file.executable ? '可执行' : '普通文件'} · ${row.file.bytes} 字节 · sha256 ${row.file.sha256.slice(0, 12)}`
      details.append(title); files.append(details)
      let loaded = false
      details.addEventListener('toggle', () => {
        if (!details.open || loaded) return
        loaded = true
        if (row.old && (row.removed || row.old.sha256 !== row.file.sha256)) preview('previous', row.old, details)
        if (!row.removed) preview('current', row.file, details)
      })
    }
    if (rows.length > 100) {
      const previous = doc.createElement('button'), next = doc.createElement('button'), number = doc.createElement('span')
      for (const button of [previous, next]) { button.type = 'button'; button.className = ui.button }
      previous.textContent = '上一页文件'; next.textContent = '下一页文件'; previous.disabled = page === 0; next.disabled = (page + 1) * 100 >= rows.length
      number.textContent = `${page + 1} / ${Math.ceil(rows.length / 100)}`
      previous.addEventListener('click', () => { page--; draw() }); next.addEventListener('click', () => { page++; draw() }); navigation.append(previous, number, next)
    }
  }
  panel.replaceChildren(files, navigation, notice)
  draw()
}
