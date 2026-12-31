// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
