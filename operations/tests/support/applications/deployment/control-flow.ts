// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname, join } from 'node:path'
import type { TeamsServer } from '../../../../../console/src/server.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import type { Assertions, Flow } from '../../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { publishedOperation } from './published-operation.js'

type Expected = { status: number; observedStatus?: number; event?: string; attributes?: Record<string, string | number | boolean> }

export function controlFlow(flow: Flow, server: () => Pick<TeamsServer, 'url' | 'dataFile'>) {
  return {
    async request<T>(path: string, init: RequestInit, expected: Expected, verify: (assert: Assertions, response: Response) => Promise<T>): Promise<T> {
      const records: TelemetryRecord[] = []
      const app = server()
      const method = init.method ?? 'GET'
      const observedStatus = expected.observedStatus ?? expected.status
      const operation = bindObservedOperation(flow, () => records, {
        name: 'control.http.request', componentId: 'teams-server', terminal: observedStatus < 400 ? 'ok' : 'error',
        checkpoints: {
          response: { event: 'http.request.result', attributes: { 'url.path': new URL(path, app.url).pathname, 'http.request.method': method, 'http.response.status_code': observedStatus,
            outcome: observedStatus >= 400 ? 'rejected' : 'ok' } },
          result: { event: expected.event ?? 'http.request.result', attributes: expected.event ? expected.attributes : {
            'url.path': new URL(path, app.url).pathname, 'http.request.method': method, 'http.response.status_code': observedStatus,
            outcome: observedStatus >= 400 ? 'rejected' : 'ok', ...expected.attributes,
          } },
        },
      })
      const response = await operation.run(async () => {
        const headers = Object.fromEntries(new Headers(init.headers)); traceHeaders(headers)
        const response = await fetch(new URL(path, app.url), { ...init, headers })
        await operation.checkpoint('response', (assert: Assertions) => { assert.equal(response.status, expected.status) })
        records.push(...await publishedOperation(join(dirname(app.dataFile), 'logs/control-operations'), {
          traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server',
        }))
        return { response, headers }
      })
      try { return await operation.checkpoint('result', (assert: Assertions) => verify(assert, response.response)) }
      finally {
        if (!response.response.bodyUsed) await response.response.arrayBuffer()
      }
    },
  }
}

export async function controlInvocation<T>(flow: Flow, app: Pick<TeamsServer, 'url' | 'dataFile'>,
  path: string, method: string, expected: Expected,
  invoke: (assert: Assertions, headers: Record<string, string>) => Promise<T>): Promise<T> {
  const records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, {
    name: 'control.http.request', componentId: 'teams-server', terminal: expected.status < 400 ? 'ok' : 'error',
    checkpoints: { result: { event: expected.event ?? 'http.request.result', attributes: expected.event ? expected.attributes : {
      'url.path': new URL(path, app.url).pathname, 'http.request.method': method, 'http.response.status_code': expected.status,
      outcome: expected.status >= 400 ? 'rejected' : 'ok', ...expected.attributes,
    } } },
  })
  return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
    const headers: Record<string, string> = {}; traceHeaders(headers)
    try { return await invoke(assert, headers) }
    finally {
      records.push(...await publishedOperation(join(dirname(app.dataFile), 'logs/control-operations'), {
        traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server',
      }))
    }
  }))
}

export async function controlStartup<T>(flow: Flow, dataFile: string,
  expected: { terminal: 'ok' | 'error'; event: string; attributes?: Record<string, string | number | boolean> },
  invoke: (assert: Assertions) => Promise<T>): Promise<T> {
  const records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'control.start', componentId: 'teams-server', terminal: expected.terminal,
    checkpoints: { result: { event: expected.event, attributes: expected.attributes } },
  })
  return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
    const headers: Record<string, string> = {}; traceHeaders(headers)
    try { return await invoke(assert) }
    finally { records.push(...await publishedOperation(join(dirname(dataFile), 'logs/control-startup'), { traceId: headers.traceparent.split('-')[1], name: 'control.start', componentId: 'teams-server' })) }
  }))
}
