// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export async function within<T>(work: PromiseLike<T> | T, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${message} timed out after ${timeoutMs}ms`)), timeoutMs) }),
    ])
  } finally { clearTimeout(timer) }
}
