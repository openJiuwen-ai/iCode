// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, type ExecFileOptions } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function runPublicationCommand(file: string, args: string[], options: ExecFileOptions) {
  const execution = run(file, args, { ...options, encoding: 'utf8' })
  execution.child.stdout!.pipe(process.stdout, { end: false })
  execution.child.stderr!.pipe(process.stderr, { end: false })
  return execution
}
