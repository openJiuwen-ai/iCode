// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigDesired } from './operations.js'


export interface StoredConfigDesired extends ConfigDesired { updatedAt: string; updatedBy: string }
