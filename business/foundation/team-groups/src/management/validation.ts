// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)
export const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
