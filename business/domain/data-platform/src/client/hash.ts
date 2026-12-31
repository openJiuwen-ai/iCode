// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

export const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
