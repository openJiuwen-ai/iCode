// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProductInstallation } from '../../../../engineering/release/contracts/product-release.js'
import { checkedReleaseCombination } from '../../../../engineering/release/src/release-combination.js'

export function checkedProductInstallation(value: ProductInstallation): ProductInstallation {
  if (!value || Object.keys(value).sort().join() !== 'deploymentId,release' || !/^[a-f0-9]{64}$/.test(value.deploymentId)
    || checkedReleaseCombination(value.release).product?.role !== 'client') throw new Error('invalid installed product baseline')
  return value
}

export async function readProductInstallation(dataDir: string): Promise<ProductInstallation | undefined> {
  let bytes: string
  try { bytes = await readFile(join(dataDir, 'product-release.json'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  return checkedProductInstallation(JSON.parse(bytes))
}
