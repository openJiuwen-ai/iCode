// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import type { SessionItem } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import { SessionJson } from './session-json.js'

export async function savedPreparationHistory(path: string, sessionId: string, cwd: string, prompt: string): Promise<SessionItem[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size > 536870912) throw new Error('Unsafe native preparation state')
    const source = await lstat(path)
    if (source.isSymbolicLink() || await realpath(path) !== path || source.dev !== before.dev || source.ino !== before.ino || source.size !== before.size || source.mtimeMs !== before.mtimeMs || source.ctimeMs !== before.ctimeMs) throw new Error('Unsafe native preparation state')
    await assertOwnedPathPermissions(path, 'standard')
    const parser = new SessionJson(false, 2_500_000), buffer = Buffer.alloc(262144)
    let offset = 0, decoder = new TextDecoder('utf-8', { fatal: true })
    for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, offset); if (!bytesRead) break; offset += bytesRead; parser.write(decoder.decode(buffer.subarray(0, bytesRead), { stream: true })) }
    parser.write(decoder.decode()); parser.finish(sessionId)
    if (parser.values.get('meta.primary_cwd') !== cwd) throw new Error('Native preparation workspace changed')
    const ranges = parser.messageTail, parts: string[][] = ranges.map(() => [])
    let position = 0, index = 0
    offset = 0; decoder = new TextDecoder('utf-8', { fatal: true })
    const consume = (text: string) => {
      while (index < ranges.length && ranges[index].start < position + text.length) {
        const range = ranges[index], start = Math.max(0, range.start - position), end = Math.min(text.length, range.end - position)
        if (end > start) parts[index].push(text.slice(start, end))
        if (range.end <= position + text.length) index++
        else break
      }
      position += text.length
    }
    for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, offset); if (!bytesRead) break; offset += bytesRead; consume(decoder.decode(buffer.subarray(0, bytesRead), { stream: true })) }
    consume(decoder.decode())
    const after = await file.stat()
    if (index !== ranges.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Native preparation state changed while reading')
    const messages = parts.map(chunks => JSON.parse(chunks.join('')) as Record<string, any>)
      .filter(message => message && typeof message === 'object' && !message.additional_properties?._chrys_kind && !message.additional_properties?._group?._summary_of_group_ids)
    const text = (message: Record<string, any>) => Array.isArray(message.contents) ? message.contents.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('') : ''
    const user = messages.findLastIndex(message => message.role === 'user')
    const assistant = messages.findLastIndex((message, index) => index > user && message.role === 'assistant' && text(message).trim())
    if (user < 0 || text(messages[user]) !== prompt || assistant <= user) throw new Error('The current native preparation prompt and reply are not durably saved within the observation budget')
    return [{ id: 'preparation-user', kind: 'user', text: text(messages[user]) }, { id: 'preparation-assistant', kind: 'assistant', text: text(messages[assistant]) }]
  } finally { await file.close() }
}
