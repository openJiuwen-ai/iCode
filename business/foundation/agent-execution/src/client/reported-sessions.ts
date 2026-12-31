// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { ReportedWorkSession, WorkSessionReport } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type ResumeResult = { status: 'unknown' | 'requested' | 'already-open' | 'resumed' | 'manual-required' | 'failed'; message?: string; instructions?: string }
interface State { schemaVersion: 1; sessions: ReportedWorkSession[]; operations: Record<string, { digest: string; associationId: string }>; resumes: Record<string, ResumeResult & { associationId: string }> }
export class ReportedSessions {
  constructor(private readonly root: string) {}
  private async access<T>(partition: string[], mutate: boolean, run: (state: State) => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const file = join(this.root, hash(partition) + '.json'), release = await acquireFileLock(file + '.lock')
    try {
      let state: State
      try {
        state = JSON.parse(await readFile(file, 'utf8')) as State
        if (state.schemaVersion !== 1 || !Array.isArray(state.sessions) || !state.operations || !state.resumes) throw new Error('Invalid reported session store')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        state = { schemaVersion: 1, sessions: [], operations: {}, resumes: {} }
      }
      const result = await run(state)
      if (mutate) {
        const temporary = file + '.' + randomUUID()
        try {
          const handle = await open(temporary, 'wx', 0o600)
          try { await handle.writeFile(JSON.stringify(state)); await handle.sync() } finally { await handle.close() }
          await rename(temporary, file)
        } finally { await rm(temporary, { force: true }) }
      }
      return result
    } finally { await release() }
  }
  list(partition: string[]) { return this.access(partition, false, async state => state.sessions) }
  report(partition: string[], command: WorkSessionReport, native: ReportedWorkSession['native']) {
    return this.access(partition, true, async state => {
      const operationKey = hash([command.business.componentId, command.operationId]), digest = hash(command)
      const previous = state.operations[operationKey]
      if (previous) {
        if (previous.digest !== digest) throw new Error('Session report operation conflicts with its original payload')
        const existing = state.sessions.find(item => item.associationId === previous.associationId)
        if (!existing) throw new Error('Reported session operation references a missing association')
        return existing
      }
      const launch = command.source.launch
      if (launch && state.sessions.some(item => item.source.launch?.requestId === launch.requestId && item.source.launch.componentId === launch.componentId && hash(item.native) !== hash(native))) throw new Error('Session report conflicts with the native identity already reported for this launch')
      const associationId = hash([command.business, native])
      const record: ReportedWorkSession = { associationId, projectId: command.projectId, business: command.business, native, source: command.source,
        subject: command.expectedAuthority.subject, reportedAt: new Date().toISOString(), operationId: command.operationId }
      const index = state.sessions.findIndex(item => item.associationId === associationId)
      if (index < 0) state.sessions.push(record); else state.sessions[index] = record
      state.operations[operationKey] = { digest, associationId }
      return record
    })
  }
  async resume(partition: string[], associationId: string, requestId: string, start: () => Promise<ResumeResult>) {
    let launch = false
    const original = await this.access(partition, true, async state => {
      const prior = state.resumes[requestId]
      if (prior) {
        if (prior.associationId !== associationId) throw new Error('Resume request belongs to another session')
        return prior
      }
      launch = true
      return state.resumes[requestId] = { associationId, status: 'unknown' }
    })
    if (!launch) return original
    let result: ResumeResult
    try { result = await start() }
    catch (error) { result = { status: 'failed', message: error instanceof Error ? error.message : String(error) } }
    return this.access(partition, true, async state => state.resumes[requestId] = { associationId, ...result })
  }
}
