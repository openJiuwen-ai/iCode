// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'

export class ControlCommandReader {
  constructor(private readonly input: { controlCli: string; controlConfig: string; context: string }) {
    if (!isAbsolute(input.controlCli) || !isAbsolute(input.controlConfig) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(input.context)) throw new Error('exact published Control CLI, private config and context required')
  }
  async command<T>(args: string[]): Promise<{ exitCode: 0 | 4; value: T }> {
    const preparesPackages = args[0] === 'deployments' && (['preview', 'start', 'client-update-preview', 'client-rollout-preview', 'main-rollout-preview'].includes(args[1]!)
      || ['client-update', 'client-rollout', 'main-rollout'].includes(args[1]!) && args.includes('--start'))
    try {
      const result = await promisify(execFile)(process.execPath, [this.input.controlCli, ...args, '--context', this.input.context, '--json'], {
        env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: this.input.controlConfig }, timeout: preparesPackages ? 240_000 : args[0] === 'deployments' && args[1] === 'wait' ? 70_000 : 30_000, maxBuffer: 16 * 1024 * 1024,
      })
      return { exitCode: 0, value: JSON.parse(result.stdout) as T }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string }
      if (args[0] !== 'deployments' || args[1] !== 'wait' || failure.code !== 4 || typeof failure.stdout !== 'string') throw error
      return { exitCode: 4, value: JSON.parse(failure.stdout) as T }
    }
  }
  async request<T>(path: string): Promise<T> {
    let args: string[]
    if (path === '/api/instance') args = ['server', 'identity']
    else if (path === '/api/deployments/plugin-policy') args = ['plugins', 'policy']
    else if (path === '/api/deployments/main-admission') args = ['deployments', 'main-admission']
    else if (path === '/api/nodes') args = ['clients', 'list']
    else if (path === '/api/server-overview?view=current') args = ['server', 'overview', '--view', 'current']
    else if (/^\/api\/deployments\/[a-f0-9]{64}\/record$/.test(path)) args = ['deployments', 'show', '--id', path.split('/')[3]!]
    else if (path.startsWith('/api/telemetry?nodeId=')) {
      const query = new URL(path, 'http://local').searchParams
      if (!query.get('since') || !query.get('until')) throw new Error('explicit validation telemetry window required')
      const result = await this.command<{ records: T }>(['telemetry', 'list', '--node-id', query.get('nodeId')!,
        '--since', query.get('since')!, '--until', query.get('until')!])
      return result.value.records
    }
    else throw new Error('unsupported Control inspection query')
    return (await this.command<T>(args)).value
  }
}
