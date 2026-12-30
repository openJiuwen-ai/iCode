// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const sequenceKey = Symbol.for('icode-teams.react-root-sequence')

export function reactRootIdentifierPrefix(): string {
  const state = document as Document & { [sequenceKey]?: number }
  const sequence = (state[sequenceKey] ?? 0) + 1
  state[sequenceKey] = sequence
  return `teams-root-${sequence}-`
}
