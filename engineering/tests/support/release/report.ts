// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type AcceptanceStatus = 'passed' | 'failed' | 'not-run' | 'blocked'
export class AcceptanceReport {
  readonly steps: Array<{ name: string; status: AcceptanceStatus; reason?: string }> = []
  readonly secrets = new Set<string>()
  constructor(readonly directory: string, readonly identity: Record<string, unknown>, planned: string[] = []) {
    this.steps.push(...planned.map(name => ({ name, status: 'not-run' as const })))
  }
  redact(value: string): string {
    let result = value.replace(/https?:\/\/[^\s"'<>]+/g, raw => {
      try { const url = new URL(raw); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString() } catch { return '[invalid URL]' }
    })
    for (const secret of this.secrets) if (secret) result = result.split(secret).join('[redacted]')
    return result.replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gi, '$1[redacted]')
  }
  async save(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    await writeFile(join(this.directory, 'result.json'), JSON.stringify({ schema: 1, ...this.identity, steps: this.steps }, null, 2))
    await writeFile(join(this.directory, 'summary.md'), ['| Step | Result | Reason |', '| --- | --- | --- |',
      ...this.steps.map(step => `| ${step.name} | ${step.status} | ${(step.reason ?? '').replaceAll('|', '/').replaceAll('\n', ' ')} |`)].join('\n') + '\n')
  }
  async step<T>(name: string, work: () => Promise<T>): Promise<T> {
    const existing = this.steps.find(step => step.name === name)
    if (existing && existing.status !== 'not-run') throw new Error(`acceptance step already completed: ${name}`)
    const step: { name: string; status: AcceptanceStatus; reason?: string } = existing ?? { name, status: 'not-run' }
    if (!existing) this.steps.push(step)
    await this.save()
    try { const result = await work(); step.status = 'passed'; return result }
    catch (error) { step.status = 'failed'; step.reason = this.redact(error instanceof Error ? error.message : String(error)); throw error }
    finally { await this.save() }
  }
}
