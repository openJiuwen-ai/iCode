// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { safeTestingUrl } from './contracts/index.js'
import { pinnedVersion, publishPinned } from './pinned-report.js'

export function liveCommand(id: string, get: (name: string) => string) {
  if (id === 'standalone-env-lease-relay') {
    return ['python3', 'business/tests/e2e/runner/infra/lease-relay.py',
      '--project', get('TEAMS_PROJECT_ID'), '--definition', resolve(get('ICODE_RELAY_DEFINITION'))]
  }
  throw new Error('Unsupported live acceptance case')
}

async function main() {
  const { values } = parseArgs({ options: { case: { type: 'string' }, revision: { type: 'string' } } })
  const id = values.case, revision = values.revision
  if (!id || !revision) throw new Error('Expected --case and --revision')
  const get = (name: string) => {
    const value = process.env[name]?.trim()
    if (!value) throw new Error('Missing ' + name)
    return value
  }
  const [program, ...args] = liveCommand(id, get)
  const cwd = resolve(get('ICODE_RELEASE_ROOT'))
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const targetVersion = pinnedVersion(revision, git('-C', cwd, 'rev-parse', 'HEAD'), git('rev-parse', 'origin/main'), git)
  if (git('-C', cwd, 'status', '--porcelain')) throw new Error('Live test checkout must be clean')
  const sourceId = get('TEAMS_SOURCE_ID'), project = get('TEAMS_PROJECT_ID'), service = get('TEAMS_SERVICE_URL')
  const reportUrl = safeTestingUrl(get('ICODE_TEST_REPORT_URL')), repository = safeTestingUrl(get('ICODE_TEST_REPOSITORY'))
  const runId = randomUUID(), dir = join(resolve(get('ICODE_TEST_EVIDENCE_DIR')), runId)
  get('TEAMS_API_TOKEN')
  await mkdir(dir, { recursive: true })
  console.log('Live acceptance evidence:', dir)
  const childEnv = { ...process.env }
  delete childEnv.TEAMS_API_TOKEN
  const execution = spawnSync(program, args, { cwd, env: childEnv, stdio: 'inherit' })
  if (execution.error) throw execution.error
  if (execution.status === null) throw new Error('Interrupted live acceptance, no result submitted')
  const status = execution.status === 0 ? 'PASS' : 'FAIL'
  await publishPinned({ result: { id, status }, revision, targetVersion, sourceId, project, service, reportUrl,
    repository, runId, attempt: 1, dir, workflow: 'live-acceptance', runner: process.platform })
  process.exitCode = execution.status
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
