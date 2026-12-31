// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadComponentTiers } from './impact.js'
import { writeTestingJson } from './io.js'
import { testingProducerCli } from './cli.js'
import { pinnedCases } from './pinned-cases.js'

export function pinnedOutcome(workflow: string, inputs: Record<string, string | undefined>, outcome: string, job: string) {
  const selected = pinnedCases.find(item => item.workflow === workflow && (item.workflow === 'main-upgrade-lab.yml'
    ? inputs.cases === 'all' : item.file === inputs.test_file && item.runner === inputs.runner))
  if (!selected || inputs.pr_number || inputs.test_name || (inputs.repeat && inputs.repeat !== '1')) throw new Error('expected a complete supported release test')
  if (outcome === 'success' && job === 'success') return { id: selected.id, status: 'PASS' }
  if (outcome === 'failure' && job === 'failure') return { id: selected.id, status: 'FAIL' }
  throw new Error('incomplete test or cleanup, no release result submitted')
}

export function pinnedVersion(requested: string, checkedOut: string, main: string, git: (...args: string[]) => string) {
  if (!/^[a-f0-9]{40}$/.test(requested) || checkedOut !== requested || !/^[a-f0-9]{40}$/.test(main) || git('rev-parse', 'HEAD') !== main) {
    throw new Error('requested revision, tested checkout or main reporter mismatch')
  }
  if (!git('rev-list', '--first-parent', main, '^' + requested + '^1').split('\n').includes(requested)) {
    throw new Error('test revision is not on main first-parent history')
  }
  const version = (revision: string) => JSON.parse(git('show', revision + ':engineering/release/versions.json')).deliveryVersion
  const value = version(requested)
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value) || value === version(requested + '^1')) {
    throw new Error('test revision must introduce a formal delivery version')
  }
  return value
}

async function report(env: NodeJS.ProcessEnv) {
  const get = (name: string) => {
    const value = env[name]
    if (!value) throw new Error('Missing ' + name)
    return value
  }
  if (get('GITHUB_EVENT_NAME') !== 'workflow_dispatch' || get('GITHUB_REF') !== 'refs/heads/main') throw new Error('expected main workflow dispatch')
  const { inputs } = JSON.parse(await readFile(get('GITHUB_EVENT_PATH'), 'utf8'))
  if (inputs.pinned_report !== 'true') throw new Error('expected explicit pinned reporting')
  const repo = get('GITHUB_REPOSITORY')
  const workflow = pinnedCases.find(item => get('GITHUB_WORKFLOW_REF') === `${repo}/.github/workflows/${item.workflow}@refs/heads/main`)?.workflow
  if (!workflow) throw new Error('unexpected reporting workflow')
  const result = pinnedOutcome(workflow, inputs, get('TEST_OUTCOME'), get('JOB_RESULT'))
  const revision: string = inputs.ref
  const targetVersion = pinnedVersion(revision, get('TEST_SHA'), get('GITHUB_SHA'),
    (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim())
  const sourceId = get('TEAMS_SOURCE_ID'), runId = get('GITHUB_RUN_ID'), attempt = Number(get('GITHUB_RUN_ATTEMPT'))
  const repository = get('GITHUB_SERVER_URL') + '/' + repo
  const reportUrl = `${repository}/actions/runs/${runId}/attempts/${attempt}`
  await publishPinned({ result, revision, targetVersion, sourceId, runId, attempt, repository, reportUrl, workflow,
    runner: inputs.runner ?? 'icode-linux', dir: get('RUNNER_TEMP'), project: get('TEAMS_PROJECT_ID'), service: get('TEAMS_SERVICE_URL') })
}

export async function publishPinned(data: {
  result: { id: string; status: string }; revision: string; targetVersion: string; sourceId: string; runId: string
  attempt: number; repository: string; reportUrl: string; workflow: string; runner: string; dir: string; project: string; service: string
}) {
  const { result, revision, targetVersion, sourceId, runId, attempt, repository, reportUrl, workflow, runner, dir } = data
  const item = (await loadComponentTiers()).standaloneE2e.find(item => item.id === result.id)
  if (!item) throw new Error('missing registered acceptance case: ' + result.id)
  const summary = join(dir, 'pinned-report.json'), context = join(dir, 'pinned-context.json')
  await writeTestingJson(summary, { schema: 1, runId, attempt, jobId: item.id, finishedAt: new Date().toISOString(),
    reportUrl, cases: [{ ...result, title: item.title }] })
  await writeTestingJson(context, { sourceId, profile: 'platform-acceptance', targetVersion, reportUrl,
    target: { kind: 'source', identity: 'git:' + revision, label: targetVersion + ' · ' + item.id, repository, revision },
    environment: { name: workflow, dimensions: { runner, testFile: item.path } } })
  await testingProducerCli(['platform-report', '--report', summary, '--context', context, '--output', join(dir, 'pinned-bundle.json'),
    '--project', data.project, '--service-url', data.service, '--repository', repository,
    '--to', revision, '--target-version', targetVersion, '--auto-baseline', '--publish'])
  console.log(`Reported ${item.id} ${result.status} for ${revision} (${targetVersion}) at ${reportUrl}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await report(process.env)
