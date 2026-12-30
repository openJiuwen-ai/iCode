// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function daemonShutdown(close: (options: { preserveCore: boolean }) => Promise<void>, stopRetainedCore: () => Promise<void>) {
  let task: Promise<void> | undefined
  let explicitStop = false
  return (preserveCore: boolean): Promise<void> => {
    if (!preserveCore) explicitStop = true
    if (!task) task = close({ preserveCore }).then(async () => {
      if (preserveCore && explicitStop) await stopRetainedCore()
    })
    return task
  }
}
