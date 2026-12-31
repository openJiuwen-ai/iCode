// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'request body must be an object')
  return value as Record<string, unknown>
}
export const string = (value: unknown, name: string, max = 255): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, `invalid ${name}`)
  return value
}
