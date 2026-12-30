// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest } from '../../../../engineering/testing/flow-test.js'
import { windowsClientInstallScenario } from '../../support/client/windows-client-install-scenario.js'

flowTest('Windows installs isolated multi-instance clients with custom bindings, shortcuts and lifecycle commands', {
  category: 'business',
  timeout: 480_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows service and filesystem environment',
}, async (flow, t) => { await windowsClientInstallScenario(flow, t, 'multi-instance') })
