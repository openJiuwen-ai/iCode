// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { executeManagement } from '../../../client/installation/src/management/execute.js'
const [root, corePort, nodeId] = process.argv.slice(2)
const status = await executeManagement({ root, profile: 'test', ports: { core: Number(corePort), daemon: 31001, gateway: 31002 },
  binding: { schemaVersion: 1, root, profile: 'test', platform: 'darwin', scope: 'user', owner: '0', serviceDirectory: root, commandPath: root },
  telemetry: { credential: 'trace-server-local', nodeId },
}, 'status', {
  services: { async inspect() { return [{ name: 'daemon', state: 'running', detail: '' }, { name: 'gateway', state: 'running', detail: '' }] },
    async owns() { return true }, async stopped() { return false },
    async start() { throw new Error('unexpected mutation') }, async stop() { throw new Error('unexpected mutation') } },
  probe: { async health() { return { healthy: true, detail: '', pid: 123 } }, async listening() { return true } },
})
if (!('healthy' in status && status.healthy)) throw new Error('management status must be healthy')
