// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import { decodeTeamsOtlp, readOtlpJsonBody } from '../../observability/telemetry/src/otlp.js'

export async function telemetryReceiver() {
  const records: TelemetryRecord[] = []
  const server = createServer(async (request, response) => {
    const signal = request.url === '/api/internal/business/otlp/v1/traces' ? 'traces' : request.url === '/api/internal/business/otlp/v1/logs' ? 'logs' : undefined
    if (request.method !== 'POST' || !signal) { response.writeHead(404); response.end(); return }
    try {
      records.push(...decodeTeamsOtlp(await readOtlpJsonBody(request, 1_048_576), signal, 'server'))
      response.writeHead(200); response.end('{}')
    } catch { response.writeHead(400); response.end() }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return { records, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
}
