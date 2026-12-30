// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export async function writeStartupProbe(directory: string) {
  const outfile = join(directory, 'bootstrap.mjs')
  await build({ entryPoints: [fileURLToPath(new URL('./startup-probe.ts', import.meta.url))], outfile,
    bundle: true, platform: 'node', format: 'esm', target: 'node24' })
  return outfile
}
