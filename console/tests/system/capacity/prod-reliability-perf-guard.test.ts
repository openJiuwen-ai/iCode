// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { resolveLinuxServer } from '../../support/capacity/prod-profile-temp-env.js'

const execFileAsync = promisify(execFile)
void resolveLinuxServer

caseTest('prod-profile Control capacity, catalog cache, OTLP backpressure, heartbeat traffic and server.json write guard', {
  category: 'harness',
  timeout: 300_000,
  reason: 'Exercises real prod-profile Control (productionArchive confirmation.json, Verdaccio npm catalog, 40-component manifest, prepared pending-restart heartbeat, real CoreManagement steady-state upstream, and business-1 RPC OTLP flood) against strict reliability and performance red lines.',
}, async () => {
  const envProfile = process.env.ICODE_E2E_ENV_PROFILE
  const sshConfig = process.env.ICODE_E2E_SSH_CONFIG
  const args = envProfile && sshConfig
    ? ['--import', 'tsx', 'console/tests/support/capacity/prod-profile-temp-env.ts', '--env-profile', envProfile, '--ssh-config', sshConfig]
    : ['--import', 'tsx', 'console/tests/integration/capacity/control-capacity.ts', '--prod-profile']

  let stdout = ''
  let stderr = ''
  let exitCode = 0
  try {
    const result = await execFileAsync(process.execPath, args, {
      timeout: 270_000,
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    })
    stdout = result.stdout
    stderr = result.stderr
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number; message?: string }
    stdout = failed.stdout ?? ''
    stderr = failed.stderr ?? failed.message ?? String(error)
    exitCode = typeof failed.code === 'number' ? failed.code : 1
  }

  const trimmed = stdout.trim()
  const jsonStart = trimmed.indexOf('{')
  const parsed = jsonStart >= 0 ? JSON.parse(trimmed.slice(jsonStart)) as { passed?: boolean; violations?: string[]; metrics?: Record<string, unknown> } : undefined
  if (parsed) {
    console.info('[PROD_PROFILE_GUARD_METRICS]', JSON.stringify(parsed.metrics ?? parsed, null, 2))
  }
  assert.equal(exitCode, 0, `prod-profile guard failed (exit=${exitCode}):\n${parsed?.violations?.length ? parsed.violations.join('\n') : stderr || stdout}`)
  assert.ok(parsed?.passed === true, `prod-profile report did not pass: ${JSON.stringify(parsed?.violations ?? parsed)}`)
})
