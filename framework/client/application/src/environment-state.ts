// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { controlEnvironmentState } from '../../integrations/control/src/environment-state.js'
import { updateEnvironmentState } from '../../updates/src/environment-state.js'
import type { ClientEnvironmentStateOwner } from '../contracts/environment-state.js'

export const clientEnvironmentStateOwners: readonly ClientEnvironmentStateOwner[] = [updateEnvironmentState, controlEnvironmentState]
