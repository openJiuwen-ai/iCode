// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'

export interface CommandOutput { stdout: string; stderr: string; code: number }
export type RunCommand = (file: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>

export const runCommand: RunCommand = (file, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs ?? 15_000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
    if (error && (typeof error.code !== 'number' || error.killed || error.signal)) { reject(error); return }
    resolve({ stdout, stderr, code: error ? error.code as number : 0 })
  })
})

export async function successful(run: RunCommand, file: string, args: string[], timeoutMs?: number): Promise<string> {
  const result = await run(file, args, timeoutMs)
  if (result.code !== 0) throw new Error(`${file} ${args.join(' ')} failed (${result.code}): ${result.stderr || result.stdout}`)
  return result.stdout
}
