// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { ReleaseGuidance, ReleaseControlTool } from '../../shared/releases/contract.js'
import { reject } from '../../shared/releases/validation.js'

declare const RELEASE_TRACKING_GUIDANCE_BUNDLE: ReleaseGuidance

export function checkedReleaseGuidance(value: unknown): ReleaseGuidance {
  const guide = value as Partial<ReleaseGuidance> | null
  if (!guide || guide.componentId !== 'skill-teams-collaboration' || guide.id !== 'teams-collaboration'
    || guide.delivery !== 'business-guidance' || ['text', 'version', 'sha256'].some(key => Object.hasOwn(guide, key))
    || guide.nativeSkill?.discovery !== 'unverified' || guide.nativeSkill.reading !== 'unverified' || guide.nativeSkill.adoption !== 'unverified') reject(503, 'release-guidance-invalid', 'release tracking guidance was not correctly packed')
  checkedReleaseControlTool(guide.controlTool)
  return guide as ReleaseGuidance
}
export const packedReleaseGuidance = (): ReleaseGuidance => checkedReleaseGuidance(RELEASE_TRACKING_GUIDANCE_BUNDLE)

export function checkedReleaseControlTool(value: unknown): ReleaseControlTool {
  const tool = value as Partial<ReleaseControlTool> | null
  if (!tool || tool.id !== 'release-control-upgrades' || tool.format !== 'node-esm' || typeof tool.version !== 'string' || !tool.version
    || typeof tool.source !== 'string' || !tool.source.trim() || Buffer.byteLength(tool.source) > 128 * 1024
    || typeof tool.sha256 !== 'string' || createHash('sha256').update(tool.source).digest('hex') !== tool.sha256
    || tool.preparer?.id !== 'icode-teams-control' || !/^[a-f0-9]{64}$/.test(tool.preparer.sha256)) reject(503, 'release-control-tool-invalid', 'Control tool was not correctly packed')
  return tool as ReleaseControlTool
}
