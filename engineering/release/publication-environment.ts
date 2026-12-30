// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { checkedPublicationTestExecutor, type PublicationTestExecutor } from './registry/plugins/verdaccio-teams-publish-guard/publication-test-executor.cjs'
import { execFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import { parseReleaseRequest, type ReleaseRequest } from './src/release-request.js'
export function assertTrustedPublicationEnvironment(environment: NodeJS.ProcessEnv = process.env): void {
  if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_OS !== 'Linux' || environment.RUNNER_ARCH !== 'X64'
    || !publicationEnabled || environment.GITHUB_REPOSITORY !== publicationRepository) throw new Error('shared artifact publication is restricted to the qualified GitHub Actions release workflow')
}

export async function assertPinnedPublicationSource(request: ReleaseRequest): Promise<string> {
  const checked = parseReleaseRequest(['--ref', request.ref, '--channel', request.channel, '--scope', request.scope, ...(request.testIteration === undefined ? [] : ['--test-iteration', request.testIteration])])
  if (!isDeepStrictEqual(request, checked)) throw new Error('publication request does not match parsed selection')
  const run = promisify(execFile)
  const source = (await run('git', ['rev-parse', 'HEAD'])).stdout.trim()
  if (source !== process.env.ICODE_GIT_COMMIT) throw new Error('publication requires the pinned checkout commit')
  if (request.channel === 'prod') {
    try { await run('git', ['merge-base', '--is-ancestor', source, 'refs/remotes/origin/main']) }
    catch (error) { if ((error as { code?: number }).code === 1) throw new Error('Prod source commit is not on main', { cause: error }); throw error }
  }
  return source
}

export function publicationTestExecutor(environment: NodeJS.ProcessEnv = process.env): PublicationTestExecutor | undefined {
  return environment.ICODE_PUBLICATION_TEST_EXECUTOR === undefined || environment.ICODE_PUBLICATION_TEST_EXECUTOR === '' ? undefined : checkedPublicationTestExecutor(JSON.parse(environment.ICODE_PUBLICATION_TEST_EXECUTOR))
}
