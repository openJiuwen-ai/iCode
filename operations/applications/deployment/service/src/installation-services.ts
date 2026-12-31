// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import type { ServerInstallationServices } from '../../../../../framework/service/business-host/src/contracts/installation.js'
import { checkedPluginSchema } from '../../../../../framework/shared/plugin-validation/database-schema.js'
import { checkedServerRelease } from './release-validation.js'
import { ServerInstallationInventory } from './server-inventory.js'
import { ServiceDeploymentExecutor } from './deployment-executor.js'
import { checkServiceOperation } from './operation-validation.js'
import { checkRestoration, sameComponentOperation, sameInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { checkedToolPayload, installToolBlob, installDeclaredTools, scanToolInventory } from '../../src/service-tools.js'

export function createServerInstallationServices(dataDir: string): ServerInstallationServices {
  return {
    dataDir,
    inventory: new ServerInstallationInventory(dataDir),
    validateRelease: (release, bytes) => checkedServerRelease(release, bytes, checkedPluginSchema),
    deployment: host => new ServiceDeploymentExecutor(join(dataDir, 'server-components', 'deployments'), host),
    operations: { check: checkServiceOperation, same: sameComponentOperation, restoration: checkRestoration, sameInstallation },
    tools: {
      checked: checkedToolPayload,
      installBlob: (tool, bytes) => installToolBlob(dataDir, tool, bytes),
      installDeclared: (directory, tools, component) => installDeclaredTools(dataDir, directory, tools, component),
      inventory: isActive => scanToolInventory(dataDir, isActive),
    },
  }
}
