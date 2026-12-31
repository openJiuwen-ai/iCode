// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { IncrementalPlan } from '../../../release/incremental-plan.js'
import { githubOidcTokenProvider } from '../../../release/npm-registry-config.js'
import { evidenceRepository } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { acceptanceRegistry, consecutiveSources, requireDisposableRunner } from './release-input.js'

export function checkIsolatedPublication(plan: Pick<IncrementalPlan, 'request' | 'sourceCommit'>, env: NodeJS.ProcessEnv) {
  requireDisposableRunner(env)
  if (env.GITHUB_REPOSITORY !== evidenceRepository || env.ICODE_ACTUAL_TEST_ENVIRONMENT !== 'false' || env.CANDIDATE_PUBLICATIONS) {
    throw new Error('Expected an isolated acceptance run in the evidence repository')
  }
  consecutiveSources(env.BASELINE_COMMIT!, env.TARGET_COMMIT!)
  if (plan.request.channel !== 'test' || plan.sourceCommit !== env.ICODE_GIT_COMMIT
    || (plan.sourceCommit !== env.BASELINE_COMMIT && plan.sourceCommit !== env.TARGET_COMMIT)) {
    throw new Error('Expected a pinned acceptance test plan')
  }
  if (env.ICODE_NPM_REGISTRY !== acceptanceRegistry || env.ICODE_NPM_REGISTRY_CONFIG || env.ICODE_NPM_TOKEN_FILE
    || !env.ICODE_NPM_CACHE || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/token$/.test(env.ACTIONS_ID_TOKEN_REQUEST_URL ?? '')
    || env.ACTIONS_ID_TOKEN_REQUEST_TOKEN !== 'fixture-actions-oidc-request') {
    throw new Error('Expected the isolated loopback registry and fixture OIDC issuer')
  }
  return { registry: acceptanceRegistry, cache: resolve(env.ICODE_NPM_CACHE), noProxy: '127.0.0.1', githubOidcToken: githubOidcTokenProvider(env)! }
}

async function publishIsolatedPlan(file: string) {
  const plan = JSON.parse(await readFile(file, 'utf8')) as IncrementalPlan
  const registry = checkIsolatedPublication(plan, process.env)
  const { publishNpmRelease }: typeof import('../../../release/npm-publication.js') =
    await import(pathToFileURL(resolve('engineering/release/npm-publication.ts')).href)
  const { publishApplicationVersions }: typeof import('../../../release/publish-products.js') =
    await import(pathToFileURL(resolve('engineering/release/publish-products.ts')).href)
  const { writePublicationMetadata }: typeof import('../../../release/execute-component-plan.js') =
    await import(pathToFileURL(resolve('engineering/release/execute-component-plan.ts')).href)
  const telemetry = setupTelemetry({ serviceName: 'isolated-acceptance-publication' })
  try {
    const config = { ...registry, observe: telemetry.observe }
    const result = await publishNpmRelease(config, ['--plan', file])
    if ('combinationId' in result && result.combinationId) {
      const applications = await publishApplicationVersions(config, plan, result.combinationId)
      await writePublicationMetadata(`${file}.products.json`, applications)
    }
  } finally {
    await telemetry.shutdown()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== process.env.ICODE_RELEASE_PLAN_FILE) throw new Error('Expected only the frozen acceptance plan')
  await publishIsolatedPlan(process.argv[2]!)
}
