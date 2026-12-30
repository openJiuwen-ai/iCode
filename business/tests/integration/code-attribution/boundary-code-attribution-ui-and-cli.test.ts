// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { CodeAttributionService } from '../../../domain/code-attribution/src/client/index.js'

import { BUNDLE_VERSION_TEST, BUSINESS_URL, TEST_IDENTITY, LOCAL_SESSION_UUID } from '../../support/data-platform/boundary-ui.js'

caseTest('real codeAttributionClient dispatches CLI envelopes across status, config, git-ai, adoptions, and attribution commands with operation-id idempotency and structured validation rejections', {
  category: 'unit',
  reason: 'Exercises the real code-attribution client public entrypoint exclusively through outer CLI envelopes across status, config, git-ai, adoptions, and attribution commands.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'ca-boundary-cli-'))
  const dataDir = join(root, 'data')
  const sessionsRoot = join(root, 'sessions')
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(sessionsRoot, { recursive: true })])

  const observed = observedTestContext('ca-boundary-cli')
  const globalRef = globalThis as { BUNDLE_VERSION?: string }
  const previousBundleVersion = globalRef.BUNDLE_VERSION
  globalRef.BUNDLE_VERSION = BUNDLE_VERSION_TEST
  test.after(async () => {
    if (previousBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
    else globalRef.BUNDLE_VERSION = previousBundleVersion
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })

  const { default: codeAttributionClient } = await import('../../../domain/code-attribution/src/client/index.js')
  await codeAttributionClient(observed.context as unknown as Parameters<typeof codeAttributionClient>[0], {
    dataDir,
    businessUrl: BUSINESS_URL,
    lifecycle: 'installation-validation',
  })

  const service = observed.context.get('code-attribution') as CodeAttributionService
  checkpoint.ok(service)

  const peerCalls: Array<{ pluginId: string; input: Record<string, unknown> }> = []
  const fakeCallPlugin = async (pluginId: string, rawInput: unknown): Promise<unknown> => {
    const input = rawInput as Record<string, unknown>
    peerCalls.push({ pluginId, input })
    if (pluginId === 'data-platform') {
      if (input.action === 'collection.context.get') {
        return { consentEnabled: true, sessionsRoot, repositories: [] }
      }
      throw Object.assign(new Error(`Unexpected data-platform action ${String(input.action)}`), { status: 400 })
    }
    if (pluginId === 'hook-management') {
      if (input.action === 'hook.targets.list') return { targets: [] }
      if (input.action === 'hooks.list' || input.action === 'hooks.check') return { registrations: [] }
      if (input.action === 'hooks.bindings') return { bindings: [] }
      if (input.action === 'hooks.executions') {
        return {
          executions: [{
            id: 'exec-post-commit-1',
            registrationId: 'teams.code-attribution.git-0123456789abcdef-post-commit',
            event: 'post-commit',
            state: 'completed',
            startedAt: '2026-12-28T01:00:00.000Z',
            endedAt: '2026-12-28T01:00:01.000Z',
          }],
        }
      }
      if (input.action === 'hook.targets.declare') return { repositories: [] }
      return { ok: true }
    }
    if (pluginId === 'account-access') {
      if (input.action === 'status') return { account: { userId: 'alice', username: 'alice' } }
      if (input.action === 'request-identity') return TEST_IDENTITY
      if (input.action === 'invoke' || input.action === 'invoke-bound') {
        checkpoint.equal(input.componentId, 'code-attribution-server')
        const inner = input.input as Record<string, unknown>
        switch (inner.action) {
          case 'status': return { l1: 'ready' }
          case 'gitAi.installer':
            return { outcome: 'ok', profile: 'external', available: true, scriptUrl: 'https://usegitai.com/install.sh' }
          case 'adoptions.list':
            return {
              items: [{
                repositoryIdentity: 'a'.repeat(64),
                commitSha: '1'.repeat(40),
                path: 'src/index.ts',
                sessionId: LOCAL_SESSION_UUID,
                match: 'file_exact',
                evidenceQuality: 'exact',
                adoptedLines: 12,
                observedAt: '2026-11-20T09:00:00.000Z',
              }],
            }
          case 'attribution.list':
            return {
              items: [{
                repositoryKey: 'github.com/acme/repo',
                number: 42,
                verdict: 'caused',
                attributedAddedLines: 18,
                totalAddedLines: 20,
                bySource: { commit: 18, local_session: 0 },
                sourceOfTruth: 'commit',
                lineCompleteness: 'complete',
                coverageState: 'complete',
                reasons: [],
                sessionCount: 1,
                attributedFiles: 1,
                totalFiles: 1,
                excludedFiles: 0,
                hasCommitClaim: true,
              }],
              repositoryAuthority: ['github.com/acme/repo'],
            }
          case 'attribution.locate':
            return { repositoryKey: 'github.com/acme/repo', number: 42 }
          case 'attribution.get':
            return {
              pullRequest: { repositoryKey: 'github.com/acme/repo', number: 42, title: '外边界归因 PR', diffState: 'ready' },
              run: {
                verdict: 'caused',
                attributedAddedLines: 18,
                totalAddedLines: 20,
                bySource: { commit: 18, local_session: 0 },
                sourceOfTruth: 'commit',
                lineCompleteness: 'complete',
                coverageState: 'complete',
                actorState: 'matched',
                reasons: [],
              },
              files: [],
              sessions: { mine: [], others: { declarations: 0, lines: 0 } },
              similarityPolicy: { state: 'calibrated', algorithmVersion: 1 },
              precondition: { hasCommitClaim: true, verdict: 'caused', coverageState: 'complete', eligible: false },
              candidateLocalIdentities: [],
            }
          case 'attribution.diff':
            return {
              path: 'src/index.ts',
              changeKind: 'modify',
              mode: 'added',
              hunks: [],
              claims: [],
              eof: true,
            }
          default:
            throw Object.assign(new Error(`Unexpected server action ${String(inner.action)}`), { status: 400 })
        }
      }
    }
    throw Object.assign(new Error(`Unexpected peer call ${pluginId}:${String(input.action)}`), { status: 400 })
  }

  type CliEnvelopeResult = { status: 'ok'; value: Record<string, unknown> } | { status: 'rejected' | 'unknown'; error: { code: string; message: string } }

  const statusRes = await service.call({ action: 'status', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(statusRes.status, 'ok')
  if (statusRes.status === 'ok') {
    checkpoint.equal(statusRes.value.auth, 'ready')
    checkpoint.equal(statusRes.value.attributionMode, 'teams')
    checkpoint.equal(statusRes.value.server, 'unchecked')
    checkpoint.equal(statusRes.value.serverCheckedAt, undefined)
  }
  const probe = await service.call({ action: 'status', values: { refresh: true } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(probe.status, 'ok')
  if (probe.status === 'ok') {
    checkpoint.equal(probe.value.server, 'ready')
    checkpoint.ok(Number.isFinite(Date.parse(String(probe.value.serverCheckedAt))))
  }

  const configGetRes = await service.call({ action: 'config.get', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(configGetRes.status, 'ok')
  if (configGetRes.status === 'ok') {
    checkpoint.equal(configGetRes.value.attributionMode, 'teams')
  }

  const configSetRes = await service.call({
    action: 'config.set',
    values: { 'author-note': 'github', 'operation-id': 'ca-cfg-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(configSetRes.status, 'ok')
  if (configSetRes.status === 'ok') {
    const cfg = configSetRes.value.config as { authorNote?: string; attributionMode: string }
    checkpoint.equal(cfg.authorNote, 'github')
    checkpoint.equal(cfg.attributionMode, 'teams')
  }

  const callsAfterConfigSet = peerCalls.length
  const configSetReplay = await service.call({
    action: 'config.set',
    values: { 'author-note': 'github', 'operation-id': 'ca-cfg-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.deepEqual(configSetReplay, configSetRes)
  checkpoint.equal(peerCalls.length, callsAfterConfigSet)

  const configSetConflict = await service.call({
    action: 'config.set',
    values: { 'author-note': 'codehub', 'operation-id': 'ca-cfg-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(configSetConflict.status, 'rejected')
  checkpoint.equal(configSetConflict.error.code, 'revision-conflict')

  const gitAiRes = await service.call({ action: 'git-ai.inspect', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(gitAiRes.status, 'ok')
  if (gitAiRes.status === 'ok') {
    const hooks = gitAiRes.value.hooks as { state: string }
    checkpoint.equal(hooks.state, 'unconfigured')
  }

  const hooksInspectRes = await service.call({ action: 'hooks.inspect', values: {} }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(hooksInspectRes.status, 'ok')
  if (hooksInspectRes.status === 'ok') {
    checkpoint.equal(hooksInspectRes.value.state, 'healthy')
    checkpoint.deepEqual(hooksInspectRes.value.entries, [])
    checkpoint.deepEqual(hooksInspectRes.value.repositories, [])
  }

  const hooksInstallRes = await service.call({ action: 'hooks.install', values: { 'operation-id': 'ca-hooks-install-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(hooksInstallRes.status, 'ok')
  if (hooksInstallRes.status === 'ok') {
    checkpoint.deepEqual(hooksInstallRes.value, { repositories: 0, installed: 0, mode: 'teams' })
  }

  const hooksExecRes = await service.call({ action: 'hooks.executions', values: { limit: 5 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(hooksExecRes.status, 'ok')
  if (hooksExecRes.status === 'ok') {
    checkpoint.equal(hooksExecRes.value.total, 1)
    checkpoint.equal((hooksExecRes.value.executions as Array<{ id: string }>)[0]?.id, 'exec-post-commit-1')
  }

  const hooksRemoveRes = await service.call({ action: 'hooks.remove', values: { 'operation-id': 'ca-hooks-remove-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(hooksRemoveRes.status, 'ok')
  if (hooksRemoveRes.status === 'ok') {
    checkpoint.deepEqual(hooksRemoveRes.value, { removed: 0 })
  }

  const adoptionsRes = await service.call({ action: 'report.adoptions', values: { limit: 10 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(adoptionsRes.status, 'ok')
  if (adoptionsRes.status === 'ok') checkpoint.equal((adoptionsRes.value.items as unknown[]).length, 1)

  const attrListRes = await service.call({ action: 'attribution.list', values: { limit: 10 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(attrListRes.status, 'ok')
  if (attrListRes.status === 'ok') checkpoint.equal((attrListRes.value.items as Array<{ number: number }>)[0]?.number, 42)

  const attrGetRes = await service.call({
    action: 'attribution.get',
    values: { 'repository-key': 'github.com/acme/repo', number: 42 },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(attrGetRes.status, 'ok')
  if (attrGetRes.status === 'ok') checkpoint.equal((attrGetRes.value.run as { verdict: string }).verdict, 'caused')

  const attrLocateRes = await service.call({
    action: 'attribution.locate',
    values: { url: 'https://github.com/acme/repo/pull/42' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(attrLocateRes.status, 'ok')
  if (attrLocateRes.status === 'ok') {
    checkpoint.equal(attrLocateRes.value.repositoryKey, 'github.com/acme/repo')
    checkpoint.equal(attrLocateRes.value.number, 42)
  }

  const attrDiffRes = await service.call({
    action: 'attribution.diff',
    values: { 'repository-key': 'github.com/acme/repo', number: 42, path: 'src/index.ts', mode: 'added' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(attrDiffRes.status, 'ok')
  if (attrDiffRes.status === 'ok') checkpoint.equal(attrDiffRes.value.eof, true)

  const peerCallsBeforeInvalid = peerCalls.length
  for (const invalidEnvelope of [
    { action: 'status', values: { bogus: true } },
    { action: 'config.set', values: { 'author-note': 'github' } },
    { action: 'config.set', values: { 'author-note': 'github', 'operation-id': 'bad id' } },
    { action: 'attribution.locate', values: {} },
    { action: 'attribution.diff', values: { 'repository-key': 'github.com/acme/repo', number: 42, path: 'src/index.ts', mode: 'bad' } },
  ]) {
    const rejected = await service.call(invalidEnvelope, fakeCallPlugin) as CliEnvelopeResult
    checkpoint.equal(rejected.status, 'rejected')
    checkpoint.equal(rejected.error.code, 'invalid-input')
  }
  checkpoint.equal(peerCalls.length, peerCallsBeforeInvalid)

  await checkpoint.rejects(
    () => service.call({ action: 'unknown.ca.action', values: {} }, fakeCallPlugin),
    /unknown action unknown\.ca\.action/,
  )
})
