// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'
import { canonicalInstallationRoot, readBoundInstallation } from '../../../application/src/bound-installation.js'
export { assertInstallationOwner, canonicalInstallationRoot, checkBinding, parseClientEnvironment } from '../../../application/src/bound-installation.js'
export type { InstallationBinding, ManagedInstallation } from '../../../application/src/bound-installation.js'

export async function loadInstallation(root: string, profile: string) {
  const canonicalRoot = await canonicalInstallationRoot(root, profile)
  return observeLocal(canonicalRoot, 'client.installation.load', { profile }, async operation => {
    const installation = await readBoundInstallation(root, profile)
    const { binding, ports } = installation
    operation.event('client.installation.loaded', { profile: binding.profile, platform: binding.platform, scope: binding.scope, daemonPort: ports.daemon, gatewayPort: ports.gateway, corePort: ports.core })
    return installation
  })
}
