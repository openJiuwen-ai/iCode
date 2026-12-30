// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function fail(status: number, message: string, code?: string): never {
  throw Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}
