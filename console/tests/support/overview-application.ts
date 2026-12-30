// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createControlApplication } from '../../src/assembly/application.js'
import { createControlAccess } from '../../src/assembly/access.js'
import { createControlOverview } from '../../src/assembly/overview.js'
import type { TeamsServerOptions } from '../../src/types.js'

export function createOverviewApplication(options: TeamsServerOptions) {
  return createControlApplication(options, runtime => {
    const access = createControlAccess(runtime), overview = createControlOverview(runtime)
    return { modules: [access, overview], routes: [...Object.values(overview.routes), ...Object.values(access.routes)] }
  })
}
