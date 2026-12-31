// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest } from '../../../../engineering/testing/flow-test.js'
import { windowsClientInstallScenario } from '../../support/client/windows-client-install-scenario.js'

flowTest('Windows installs isolated multi-instance clients with custom bindings, shortcuts and lifecycle commands', {
  category: 'business',
  caseId: 'dlv-win-native-multi-instance',
  quality: {
    title: 'Windows 原生多实例隔离安装与快捷方式验收',
    summary: '在真实 Windows 主机验证多实例自定义端口绑定、独立快捷方式与互不干扰的生命周期管理。',
    domainKey: 'plat-client',
    relatedDomainKeys: ['mod-framework-client', 'ops-deployment-devices'],
    flowRefs: [{ flowKey: 'product-release-delivery', stepKey: 'install-deploy' }],
    actors: ['user', 'system'],
    steps: [
      '在同一 Windows 主机并行安装带独立端口与绑定目录的多个隔离客户端实例',
      '校验各实例快捷方式、配置绑定与运行状态完全隔离互不覆盖',
      '依次执行单实例启停与清理命令，确认不影响同机其他实例',
    ],
  },
  timeout: 480_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows service and filesystem environment',
}, async (flow, t) => { await windowsClientInstallScenario(flow, t, 'multi-instance') })
