// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Metafile } from 'esbuild'
import { deliveryPolicy } from '../../security/delivery-dependencies.js'
import { bundleInputs } from './package-licenses.js'

const policy = deliveryPolicy(resolve(import.meta.dirname, '../../..'))

export async function checkDeliveryInputs(metafiles: Metafile[], workingDir = process.cwd(), workspace?: string) {
  const { packages } = bundleInputs(metafiles, workingDir)
  const direct = new Set<string>()
  if (workspace) {
    for (const { inputs, outputs } of metafiles) {
      for (const output of Object.values(outputs)) {
        for (const [file, input] of Object.entries(output.inputs)) {
          if (!input.bytesInOutput || file.split('/').includes('node_modules')) continue
          for (const dependency of inputs[file].imports) {
            if (output.inputs[dependency.path]?.bytesInOutput) direct.add(resolve(workingDir, dependency.path).replaceAll('\\', '/'))
          }
        }
      }
    }
  }
  for (const [dir, files] of packages) {
    if ([...files].every(file => /(?:\.d\.[cm]?ts|(?:^|\/)(?:licen[cs]e|notice)(?:\.(?:md|txt))?)$/i.test(file))) continue
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const declaredBy = workspace && [...direct].some(file => file.startsWith(dir + '/')) ? workspace : undefined
    policy.checkSource(dir, pkg, declaredBy)
  }
}
