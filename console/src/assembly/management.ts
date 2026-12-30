// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { authenticateManagementAccount } from '../../../business/foundation/account-access/src/management/management-identity-client.js'
import { createRolloutRoutes } from '../../../operations/applications/deployment/src/routes/rollout.js'
import { createOperationBatchService } from '../../../operations/applications/src/admin/operation-batches.js'
import { disableServerFeature } from '../../../operations/applications/src/admin/server-feature-lifecycle.js'
import { createConfigRoutes } from '../../../operations/applications/src/routes/config.js'
import { createOperationBatchRoutes } from '../../../operations/applications/src/routes/operation-batches.js'
import { createOperationsRoutes } from '../../../operations/applications/src/routes/operations.js'
import { createPluginMarketRoutes } from '../../../operations/applications/src/routes/plugin-market.js'
import { createDeviceLifecycleRoutes } from '../../../operations/devices/src/routes/lifecycle.js'
import { createClientLogTicketRoutes } from '../routes/client-log-tickets.js'
import { auditActor, createAuditedRoute, createAuditedStoreRoute } from '../security/audit-log.js'
import type { ControlContext } from './context.js'

export function createControlManagement(runtime: ControlContext) {
  const {
    options, state, withStore, readStore, save, saveCurrent, requestTelemetry, serverBundles, now, authorizeAdmin, securityAudit, clientLogStorage,
    nodeForCredential, managementGroupTargets,
    applyServerConfig, publicRollout, locked
  } = runtime
  const assertCollectLogsConfigured = () => clientLogStorage.assertConfigured()
  const operationBatches = createOperationBatchService({ state, save: (changed) => save(changed, undefined, 'current'), managementGroups: managementGroupTargets, requestTelemetry, assertCollectLogsConfigured })
  const routes = {
    pluginMarket: createPluginMarketRoutes({ withStore, readStore, state, save, managementGroups: managementGroupTargets, nodeForCredential, marketRegistry: options.pluginMarketRegistry?.registry ?? options.npmRegistry?.registry, limits: options.pluginPackageLimits,
      authenticate: accessToken => authenticateManagementAccount(options.businessUrl, accessToken) }),
    operationBatch: createAuditedRoute(
      'operation',
      securityAudit,
      request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'operations:write'] : 'operations:write', allowGroupScoped: true }),
      sessionForAdmin => createOperationBatchRoutes({
        batches: operationBatches,
        sessionForAdmin,
      }),
    ),
    config: locked(createAuditedStoreRoute(
      'config',
      securityAudit,
      request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'config:write'] : 'config:write' }),
      sessionForAdmin => createConfigRoutes({
        sessionForAdmin,
        state, applyServerConfig, save: saveCurrent,
        disableServerFeature: componentId => disableServerFeature(serverBundles, componentId),
      }),
    )),
    rollout: locked(createRolloutRoutes({
      sessionForAdmin: request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'deployments:write'] : 'deployments:write' }),
      state, publicRollout,
    })),
    deviceLifecycle: locked(createAuditedStoreRoute(
      'operation',
      securityAudit,
      request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'operations:write'] : 'operations:write' }),
      sessionForAdmin => createDeviceLifecycleRoutes({
        sessionForAdmin,
        state, requestTelemetry, save: saveCurrent, nodeForCredential,
      }),
    )),
    clientLogTickets: createClientLogTicketRoutes({
      clientLogStorage,
      state,
      readStore,
      nodeForCredential,
      readDownload: (request, select) => runtime.readDiagnostic(() => authorizeAdmin(request, { permission: 'diagnostics:export' }), select),
      onDownloadIssued: async event => {
        await securityAudit.append({
          actor: auditActor(event.actor),
          category: 'diagnostics-export',
          action: 'POST /api/operations/log-download-url',
          method: 'POST',
          path: event.path,
          outcome: 'allowed',
          target: { nodeId: event.nodeId, operationId: event.operationId, ...(event.endpointId ? { endpointId: event.endpointId } : {}) },
        })
      },
      requestTelemetry,
    }),
    operations: locked(createAuditedStoreRoute(
      'operation',
      securityAudit,
      request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'operations:write'] : 'operations:write' }),
      sessionForAdmin => createOperationsRoutes({
        sessionForAdmin,
        state, requestTelemetry, save: (changed) => save(changed, undefined, 'current'), nodeForCredential, assertCollectLogsConfigured,
      }),
    ))
  }
  return { routes }
}
