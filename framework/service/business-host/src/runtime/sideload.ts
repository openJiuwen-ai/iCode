// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerBundleHost } from '../host/host.js'
import { assertSideloadAllowed, loadSideloadServerBundles } from '../../../../shared/plugin-sideload/sideload.js'

export async function applySideloadedServerBundles(
  bundles: ServerBundleHost,
  dirs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (!dirs.length) return []
  assertSideloadAllowed(env)
  const loaded = await loadSideloadServerBundles(dirs)
  const applied: string[] = []
  for (const entry of loaded) {
    await bundles.applySideload(entry.release, entry.bytes)
    applied.push(entry.release.componentId)
  }
  return applied
}
