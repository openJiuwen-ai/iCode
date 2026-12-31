// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createControlApplication } from './assembly/application.js'
import { createControlDeployment } from './assembly/deployment.js'
import { createControlOverview } from './assembly/overview.js'
import { createControlManagement } from './assembly/management.js'
import { createControlAccess } from './assembly/access.js'
import { createControlObservability } from './assembly/observability.js'
import type { TeamsServerOptions, TeamsServer } from './types.js'
export type { TeamsServerOptions, TeamsServer } from './types.js'

export async function createTeamsServer(options: TeamsServerOptions = {}): Promise<TeamsServer> {
  return createControlApplication(options, runtime => {
    const deployment = createControlDeployment(runtime)
    const overview = createControlOverview(runtime)
    const access = createControlAccess(runtime)
    const management = createControlManagement(runtime)
    const observability = createControlObservability(runtime)
    return {
      modules: [access, management, deployment, observability, overview],
      routes: [
        management.routes.pluginMarket, management.routes.operationBatch, management.routes.clientLogTickets,
        deployment.routes.deployment, observability.routes.metrics, observability.routes.telemetry, observability.routes.serverLogs,
        deployment.routes.heartbeat, deployment.routes.remoteRuntimeManifest, deployment.routes.delivery,
        overview.routes.dependencyGraph, overview.routes.versionComparison, overview.routes.overview,
        deployment.routes.publication, deployment.routes.catalog,
        ...Object.values(access.routes),
        management.routes.config, management.routes.rollout, management.routes.deviceLifecycle, management.routes.operations,
        observability.routes.agentInventory, observability.routes.diagnosticQuery,
        observability.routes.featureHistory, observability.routes.observationHealth,
        observability.routes.observabilityInsights, observability.routes.releaseEvidence,
      ],
      isStaticAsset: pathname => options.controlAssets?.get(pathname) !== undefined,
      assertMainAccepted: candidate => deployment.mainAdmission.assertAccepted(candidate),
    }
  })
}
