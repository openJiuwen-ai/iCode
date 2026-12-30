// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const configurationSavedHint = '如未看到最新修改，请重新打开会话或重启 Agent。'

export function createFeedback(render: (message: string) => void, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  const cancel = () => {
    ++revision
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  signal.addEventListener('abort', cancel, { once: true })
  return (message: string, mode?: 'transient') => {
    cancel()
    if (signal.aborted) return
    render(message)
    if (!message || mode !== 'transient') return
    const current = revision
    timer = setTimeout(() => {
      if (signal.aborted || current !== revision) return
      timer = undefined
      render('')
    }, 5_000)
  }
}
