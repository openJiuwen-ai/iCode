// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readDeploymentPageRecords } from './deployment-record-query.js'
import type { DeploymentList, DeploymentStatus } from '../../../../applications/deployment/contracts/deployment-history.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Flow, Assertions } from '../../../../../engineering/testing/flow-test.js'
import type { coordinatedFixture } from './coordinated-fixture.js'
import { controlCliProcess } from './control-cli-process.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'


const execute = promisify(execFile)
type Fixture = Awaited<ReturnType<typeof coordinatedFixture>>
type Scope = 'client' | 'server' | 'all'

export async function upgradeMatrixCli(fixture: Fixture, context: string) {
  const entry = fileURLToPath(new URL('../../../../../console/src/cli/index.ts', import.meta.url))
  const config = join(fixture.root, `${context}-cli.json`)
  const cli = <T>(args: string[]) => controlCliProcess<T>(entry, config, args, { nodeArgs: ['--import', 'tsx'] })
  await cli(['contexts', 'set', context, '--server', fixture.control.url, '--environment', 'test'])
  await controlCliProcess(entry, config, ['auth', 'login', '--context', context, '--username', 'owner'],
    { nodeArgs: ['--import', 'tsx'], password: 'owner-password' })
  const preview = (targets: ReleaseManifest[], scope: Scope, options: { autoConfirmCore?: true } = {}) => cli<StoredDeploymentPreview>([
    'deployments', 'preview', '--context', context, '--scope', scope,
    ...(scope === 'server' ? [] : ['--clients', fixture.node.nodeId]),
    ...(options.autoConfirmCore ? ['--auto-confirm-core'] : []),
    '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','),
  ])
  const start = (plan: StoredDeploymentPreview) => cli<StoredDeploymentPreview>(['deployments', 'start', '--context', context, '--id', plan.id])
  const show = (id: string) => cli<{ preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }>(['deployments', 'show', '--context', context, '--id', id])
  const list = async () => readDeploymentPageRecords(await cli<DeploymentList>(['deployments', 'list', '--context', context]), show)
  const terminal = async (plan: StoredDeploymentPreview) => {
    const participating = new Set(plan.plan?.hosts.filter(host => host.components.some(item => item.change)).map(host => host.nodeId) ?? [])
    if (!participating.size) throw new Error(`deployment has no participating target: ${plan.id}`)
    const deadline = Date.now() + 30_000
    for (;;) {
      const execution = (await cli<DeploymentStatus>(['deployments', 'status', '--context', context, '--id', plan.id])).execution
      if (execution && [...participating].every(nodeId => execution.hosts.some(host => host.nodeId === nodeId
        && ['completed', 'rolled-back', 'failed'].includes(host.phase)))) { const full = (await show(plan.id)).execution; if (!full) throw new Error('terminal execution has no full record'); return full }
      if (Date.now() >= deadline) throw new Error(`participating deployment hosts did not settle: ${plan.id}: ${JSON.stringify(execution?.hosts)}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  const wait = async (plan: StoredDeploymentPreview) => {
    const args = ['--import', 'tsx', entry, 'deployments', 'wait', '--context', context, '--id', plan.id, '--timeout', '30', '--json']
    let stdout: string
    let exitCode = 0
    try {
      const result = await execute(process.execPath, args, { env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: config },
        timeout: 35_000, maxBuffer: 16 * 1024 * 1024 })
      stdout = result.stdout
    } catch (error) {
      const failed = error as Error & { stdout?: string; code?: number }
      if (typeof failed.code !== 'number' || !failed.stdout) throw error
      stdout = failed.stdout
      exitCode = failed.code
    }
    const result = JSON.parse(stdout) as StoredDeploymentExecution
    return { result, exitCode }
  }
  const completed = async (plan: StoredDeploymentPreview) => {
    const { result, exitCode } = await wait(plan)
    if (exitCode !== 0 || !result.hosts.every(host => host.phase === 'completed')) {
      throw new Error(`deployment did not complete: ${plan.id}: exit=${exitCode} result=${JSON.stringify(result)}`)
    }
    return result
  }
  return { cli, preview, start, wait, completed, list, terminal, context }
}

export async function withStartedDeployment<T>(flow: Flow, fixture: Fixture, preview: StoredDeploymentPreview,
  body: (assert: Assertions) => Promise<T>) {
  const committed = () => fixture.controlRecords.find(record => record.kind === 'event'
    && record.name === 'control.deployment.started' && record.attributes?.planId === preview.id)
  const rollout = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok',
    operationId: () => committed()?.operationId,
    read: () => { const traceId = committed()?.traceId; return traceId ? fixture.controlRecords.filter(record => record.traceId === traceId) : fixture.controlRecords },
    checkpoints: { committed: { event: 'control.deployment.started' } },
  })
  return rollout.checkpoint('committed', body)
}
