// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { serverReleaseSelectionId } from '../../../engineering/release/src/server-release-selection.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import { originalMainDeployment, resultDigest, type OriginalMainDeployment } from './src/main-recovery-evidence.js'
import { validateEnvironment } from './environment-validation.js'

export function assertRecoveryInputs(original: OriginalMainDeployment, server: unknown, releases: Parameters<typeof serverReleaseSelectionId>[0], selection: { previewId: string }) {
  if (resultDigest(server) !== original.serverResultSha256 || serverReleaseSelectionId(releases) !== original.selectionId
    || selection.previewId !== original.deploymentId) throw new Error('local original server receipt, selection or deployment differs from successful GitHub job')
}

export async function recoverMainValidation(runId: number, attempt: number, configFile: string) {
  const original = originalMainDeployment(runId, attempt)
  const directory = join(homedir(), '.local/state/icode-teams-main', original.selectionId, String(runId))
  const journal = await mainTaskJournal(directory), unlock = await acquireFileLock(join(directory, '.recovery.lock'))
  try {
    const read = async (file: string) => JSON.parse(await readFile(join(directory, file), 'utf8'))
    const server = await read('verify/result.json')
    const selection = await read('apply/selection.json')
    assertRecoveryInputs(original, server, await read('releases.json'), selection)
    assertRecoveryInputs(original, server, await read('environment.yaml.releases.json'), selection)
    const releases = join(directory, 'environment.yaml.releases.json')
    await validateEnvironment('client', releases, configFile, selection.previewId, join(directory, 'client-validation'))
    await validateEnvironment('business', releases, configFile, selection.previewId, join(directory, 'business-validation'))
    await journal.save('validation-recovery', original)
    return directory
  } finally { await unlock() }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [run, attempt, config, ...extra] = process.argv.slice(2)
  if (!run || !attempt || !config || extra.length) throw new Error('usage: recover-main-validation.ts ORIGINAL_RUN ORIGINAL_ATTEMPT PRIVATE_VALIDATION_CONFIG')
  console.log(await recoverMainValidation(Number(run), Number(attempt), config))
}
