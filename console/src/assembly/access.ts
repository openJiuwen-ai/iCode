// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { verifiedDeviceClaim } from '../../../business/foundation/account-access/src/management/device-claim-access.js'
import { avatarRuntimeCapable, createAvatarRoutes } from '../routes/avatar.js'
import { createAccountDeviceRoutes } from '../routes/account-devices.js'
import { createGroupDeviceRoutes } from '../routes/group-devices.js'
import { groupDeviceSnapshot } from '../group-device-projection.js'
import { createFleetRoutes } from '../../../operations/devices/src/routes/fleet.js'
import { createDeviceRegistrationRoutes } from '../../../operations/devices/src/routes/registration.js'
import { hash } from '../identity/credential-hash.js'
import { createIdentityRoutes } from '../routes/identity.js'
import { createSecurityAuditRoutes } from '../routes/security-audit.js'
import { createAuditedStoreRoute } from '../security/audit-log.js'
import type { ControlContext } from './context.js'

export function createControlAccess(runtime: ControlContext) {
  const { options, state, readStore, save, saveCurrent, requestTelemetry, now, sessionForAdmin, authorizeAdmin, securityAudit, authorizeAgentRead, issueSession, publicNodes, offlineAfterMs, managementAccounts, managementGroups, locked, serverBundles } = runtime

  const avatars: Record<string, ReturnType<typeof createAvatarRoutes>> = {}
  if (avatarRuntimeCapable(serverBundles)) avatars.avatar = createAvatarRoutes({ requestTelemetry, business: serverBundles })
  const routes = {
    identity: locked(createIdentityRoutes({
      requestTelemetry, state, sessionForAdmin, issueSession, save: () => save(false, undefined, 'identity'), now, securityAudit,
    })),
    securityAudit: createSecurityAuditRoutes({ readStore, authorizeAdmin, securityAudit }),
    ...avatars,
    deviceRegistration: locked(createAuditedStoreRoute(
      'operation',
      securityAudit,
      request => authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'operations:write'] : 'operations:write' }),
      sessionForAdmin => createDeviceRegistrationRoutes({
        requestTelemetry, state, sessionForAdmin,
        save: saveCurrent, now, options, hash,
        owner: () => state.current.users.find(user => user.role === 'admin'),
        managementUserCount: () => state.current.users.length,
      }),
    )),
    accountDevice: locked(createAccountDeviceRoutes({
      state, save: saveCurrent, now, managementAccounts,
      verifyDeviceClaim: verifiedDeviceClaim,
      owner: () => state.current.users.find(user => user.role === 'admin'),
    })),
    groupDevice: createGroupDeviceRoutes({
      readStore, managementGroups,
      sessionForAdmin: request => authorizeAdmin(request, { permission: 'fleet:read' }),
      snapshot: () => groupDeviceSnapshot(state.current.nodes, now(), offlineAfterMs),
    }),
    fleet: createFleetRoutes({
      readFleet: request => readStore(async () => {
        authorizeAdmin(request, { permission: 'fleet:read' })
        return publicNodes()
      }),
      readAgentNodes: request => runtime.readDiagnostic(() => authorizeAgentRead(request),
        (_, nodeIds) => publicNodes().filter(node => !nodeIds || nodeIds.has(node.id))),
      requestTelemetry, now,
    }),
  }
  return { routes }
}
