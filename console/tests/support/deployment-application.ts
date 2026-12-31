// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createControlApplication } from '../../src/assembly/application.js'
import { createControlAccess } from '../../src/assembly/access.js'
import { createControlDeployment } from '../../src/assembly/deployment.js'
import { createControlObservability } from '../../src/assembly/observability.js'
import type { TeamsServerOptions } from '../../src/types.js'

export function createDeploymentApplication(options: TeamsServerOptions & Required<Pick<TeamsServerOptions, 'environmentPlugins'>>) {
  return createControlApplication(options, runtime => {
    const deployment = createControlDeployment(runtime)
    const access = createControlAccess(runtime), observability = createControlObservability(runtime)
    return { modules: [access, deployment, observability],
      routes: [...Object.values(deployment.routes), ...Object.values(observability.routes), ...Object.values(access.routes)],
      assertMainAccepted: candidate => deployment.mainAdmission.assertAccepted(candidate) }
  })
}
