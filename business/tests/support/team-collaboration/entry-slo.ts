// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assessEntryWindow } from '../../../../observability/diagnostics/src/entry-slo.js'

export { assessEntryWindow, type EntryWindow } from '../../../../observability/diagnostics/src/entry-slo.js'

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: entry-slo.ts <input.json>')
    const report = assessEntryWindow(JSON.parse(readFileSync(process.argv[2]!, 'utf8')))
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    process.exitCode = report.verdict === 'met' ? 0 : report.verdict === 'breached' ? 1 : 2
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
