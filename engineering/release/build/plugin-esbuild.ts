// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build as bundle, type BuildOptions } from 'esbuild'
import { checkDeliveryInputs } from './delivery-check.js'

export async function build(options: BuildOptions) {
  const result = await bundle({ ...options, metafile: true })
  await checkDeliveryInputs([result.metafile], options.absWorkingDir)
  return result
}
