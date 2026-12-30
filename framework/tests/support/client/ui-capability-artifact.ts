// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { packPlatformFixture } from '../../fixtures/client/platform-plugin/pack.js'

export async function uiCapabilityArtifact(root: string) {
  const artifact = await packPlatformFixture('2.0.0', join(root, 'ui-capability-plugin.json'))
  artifact.manifest.uiApi = '6'
  artifact.manifest.contributions = []
  artifact.files['ui.js'] = "export const uiApi = '6'; export const version = '2.0.0'; export function mount() { throw new Error('fixture declares no UI contributions') }"
  return artifact
}
