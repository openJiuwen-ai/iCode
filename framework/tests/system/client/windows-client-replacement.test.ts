// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest } from '../../../../engineering/testing/flow-test.js'
import { windowsClientInstallScenario } from '../../support/client/windows-client-install-scenario.js'

flowTest('Windows restores a failed full client replacement and preserves state across uninstall and reinstall', {
  category: 'business',
  caseId: 'dlv-win-native-replacement',
  quality: {
    title: 'Windows 原生覆盖替换失败自动还原与卸载重装保状态验收',
    summary: '验证 Windows 客户端覆盖替换失败时自动恢复既有版本，并在非 purge 卸载重装后完整保留业务与配置状态。',
    domainKey: 'plat-client',
    relatedDomainKeys: ['mod-framework-client', 'ops-deployment-devices'],
    flowRefs: [
      { flowKey: 'product-release-delivery', stepKey: 'recovery-rollback' },
      { flowKey: 'product-release-delivery', stepKey: 'install-deploy' },
    ],
    actors: ['user', 'system'],
    steps: [
      '在已安装 Windows 客户端上触发包含激活故障的覆盖替换',
      '核验替换失败后自动还原至原可用版本且服务恢复健康',
      '执行卸载与重新安装流程，确认本地业务与状态数据无损保留',
    ],
  },
  timeout: 600_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows service and filesystem environment',
}, async (flow, t) => { await windowsClientInstallScenario(flow, t, 'replacement') })
