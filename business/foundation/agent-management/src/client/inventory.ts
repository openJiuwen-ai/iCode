// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { instanceKey } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { agentAdapterId, agentToolVersion, inventorySampleLimit, type AgentInstanceSample } from '@icode-teams/plugin-sdk/host'
import type { WorkLaunchInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export function inventoryAttributes(instances: readonly WorkLaunchInstance[], version: string) {
  const attributes: Record<string, string | number> = {
    componentId: 'agent-management', version, 'inventory.schema': 1, count: instances.length,
  }
  let reported = 0
  for (const { owner, capability, selected, version: toolVersion } of instances) {
    if (reported >= inventorySampleLimit) break
    if (!agentAdapterId(owner.adapterId)) continue
    const key = instanceKey(owner)
    const sample: AgentInstanceSample = {
      key, adapter: owner.adapterId, capability: capability.status, selected: selected === true,
      ...(agentToolVersion(toolVersion) ? { version: toolVersion } : {}),
    }
    attributes[`instance.${reported++}`] = JSON.stringify(sample)
  }
  attributes.reported = reported
  return attributes
}
