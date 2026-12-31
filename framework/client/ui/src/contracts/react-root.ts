// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const sequenceKey = Symbol.for('icode-teams.react-root-sequence')

export function reactRootIdentifierPrefix(): string {
  const state = document as Document & { [sequenceKey]?: number }
  const sequence = (state[sequenceKey] ?? 0) + 1
  state[sequenceKey] = sequence
  return `teams-root-${sequence}-`
}

export function createReactMountHost(container: HTMLElement): { host: HTMLElement; remove(): void } {
  const host = container.ownerDocument.createElement('div')
  host.style.display = 'contents'
  container.append(host)
  return {
    host,
    remove() {
      host.remove()
    },
  }
}
