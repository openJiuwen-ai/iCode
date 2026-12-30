// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, type FileHandle } from 'node:fs/promises'
import { checkedControlToolInput } from '../../shared/releases/control-input.js'
import { prepareReleaseControl } from './control-preparer.js'
import { collectControlUpgrades } from './control.js'
import type { ReleaseControlToolResult } from '../../shared/releases/contract.js'

const cancellation = new AbortController()
const stop = () => cancellation.abort()
process.once('SIGINT', stop); process.once('SIGTERM', stop)
let stage: 'input' | 'prepare' | 'query' = 'input'
let output: FileHandle | undefined
let report: unknown
try {
  const args = process.argv.slice(2)
  if (args.length !== 6 || args[4] !== '--output' || !args[5]) throw new Error('an explicit private output file is required')
  output = await open(args[5], 'wx', 0o600)
  if (args[0] !== '--registry' || !args[1] || args[2] !== '--input' || !args[3]) throw new Error('usage: node collector.mjs --registry <private-registry> --input <bound-input.json> --output <private-result.json>')
  const file = await open(args[3], 'r')
  let value: unknown
  try {
    const bytes = Buffer.alloc(48 * 1024 + 1)
    const result = await file.read(bytes, 0, bytes.length, 0)
    if (result.bytesRead > 48 * 1024) throw new Error('input-exceeds-limit')
    value = JSON.parse(bytes.subarray(0, result.bytesRead).toString('utf8'))
  } finally { await file.close() }
  const input = checkedControlToolInput(value)
  stage = 'prepare'
  const prepared = await prepareReleaseControl(args[1], AbortSignal.any([cancellation.signal, AbortSignal.timeout(150_000)]))
  stage = 'query'
  let observation
  try { observation = await collectControlUpgrades(prepared.prepared, input.query, cancellation.signal) }
  finally { await prepared.close() }
  const result: ReleaseControlToolResult = { ...input, verification: 'client-reported', observation }
  report = result
  process.exitCode = cancellation.signal.aborted ? 130 : observation.state === 'failed' ? 1 : 0
} catch {
  report = { status: 'failed', stage, code: `release-control-${stage}-failed` }
  process.exitCode = cancellation.signal.aborted ? 130 : 1
} finally {
  try { if (output) await output.writeFile(JSON.stringify(report) + '\n') }
  catch { process.exitCode = 1 }
  finally { await output?.close(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop) }
}
