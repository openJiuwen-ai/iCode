// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from './configuration.js'

export interface ConfigDesired { scope: 'client' | 'server'; componentId: string; revision: number; values: RuntimeConfigValues }
export interface ConfigReport { componentId: string; desiredRevision: number; appliedRevision?: number; error?: string }
