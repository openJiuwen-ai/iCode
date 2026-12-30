// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { NodeState } from '../../../../operations/devices/contracts/device.js'

export interface LocalState {
  productVersion?: import('../../../../engineering/release/contracts/product-release.js').ProductVersionState
  connected: boolean
  node?: NodeState
  components: ComponentState[]
}

export function normalizeLocalState(value: unknown): LocalState {
  if (!value || typeof value !== 'object') throw new Error('Core returned an invalid state')
  const state = value as Record<string, unknown>
  const node = state.node && typeof state.node === 'object' ? state.node as NodeState : undefined
  if (typeof state.connected !== 'boolean' || !Array.isArray(state.components)) throw new Error('Core returned an invalid state')
  return { connected: state.connected, node, components: state.components as ComponentState[], productVersion: state.productVersion as LocalState['productVersion'] }
}
