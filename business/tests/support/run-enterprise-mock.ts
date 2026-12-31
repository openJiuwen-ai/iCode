// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { startEnterpriseMock } from './enterprise-upstream.js'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

export const enterpriseMockEntrypoint = fileURLToPath(import.meta.url)
export async function runEnterpriseMock() {
  const port = Number(process.env.ICODE_ENTERPRISE_MOCK_PORT ?? 55850)
  if (!Number.isSafeInteger(port) || port !== 0 && port < 1024 || port > 65535) throw new Error('invalid enterprise mock port')
  const mock = await startEnterpriseMock({ port })
  console.log(JSON.stringify({ service: 'enterprise-api-mock', origin: mock.origin, fixture: 'business/tests/fixtures/enterprise-upstream.json' }))
  for (const signal of ['SIGINT','SIGTERM'] as const) process.once(signal, () => { void mock.close().then(() => process.exit(0)) })
}
if (process.argv[1] && resolve(process.argv[1]) === enterpriseMockEntrypoint) await runEnterpriseMock()
