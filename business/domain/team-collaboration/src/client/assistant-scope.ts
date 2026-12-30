// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedWorkInvocationContext, checkWorkInvocationAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ContextPackagePlan, ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { BusinessCliCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { resolvedBusinessCliScope } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { taskKernelCliContributions } from './task-kernel-cli.js'
import { taskConfigurationCli } from './task-configuration-cli.js'
import { projectWorkCliContributions } from './project-work-cli.js'
import { taskMaterialCli } from './task-materials.js'
import { taskExtensionCli } from './task-extension-cli.js'
import type { ProjectSessionTextPage } from '@icode-teams/internal-session-ui/session-sharing'
import { withTaskConversation, withTaskSessionImportMapping } from './task-session-mapping.js'
import { hasDataPlatformPlugin, hasSessionManagementPlugin } from './task-session.js'

type ForkReceiptProjection = {
  requestId?: string
  native?: { sessionId: string; cwd: string }
  nativeImport?: { mapping?: Array<{ sourceRoot: string; targetRoot: string }> }
}

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)])) : value
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
export async function resolveTaskAssistantScope(reference: unknown, call: CallClientPlugin, config: Pick<ClientPluginConfig, 'businessUrl' | 'device' | 'components'>) {
  if (!reference || typeof reference !== 'object' || Object.keys(reference).join(',') !== 'invocation') throw new Error('Invalid assistant scope reference')
  const invocation = checkedWorkInvocationContext((reference as { invocation: unknown }).invocation)
  if (invocation.componentId !== 'team-collaboration' || !config.businessUrl || !config.device?.nodeId || config.device.pending) throw new Error('Original business scope is unavailable')
  const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
  checkWorkInvocationAuthority(invocation, current)
  const serviceBinding = new URL(config.businessUrl).href
  if (current.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Business scope service changed')
  const authority = { subject: current.subject, serviceBinding }
  const forward = (input: unknown) => call('account-access', { action: 'invoke-bound', expectedIdentity: current, componentId: 'team-collaboration-server', input, timeoutMs: 25_000 })
  let scope: BusinessCliCapability, revision: string
  if (invocation.workId) {
    const work = await forward({ action: 'project.work.get', projectId: invocation.scope.projectId, workId: invocation.workId }) as { work: { actorId: string; attempts: Array<{ requestId: string; requestDigest: string }> } }
    const receipt = await call('agent-management', { action: 'work.get', expectedAuthority: authority, requestId: invocation.locator.requestId }) as WorkLaunchReceipt
    if (receipt.contractVersion !== 1 || receipt.requestId !== invocation.locator.requestId || receipt.localReference.clientNodeId !== config.device.nodeId || receipt.authority.subject !== current.subject || receipt.authority.serviceBinding !== serviceBinding || receipt.intent.projectId !== invocation.scope.projectId || receipt.intent.business.componentId !== invocation.componentId || receipt.intent.business.purpose !== 'project-stage' || !receipt.intent.business.objects.some(object => object.type === 'project-work' && object.id === invocation.workId) || invocation.scope.taskId || work.work.actorId !== current.subject || !work.work.attempts.some(attempt => attempt.requestId === receipt.requestId && attempt.requestDigest === receipt.requestSha256) || receipt.launch !== 'confirmed' || !receipt.native || !same({ sessionId: receipt.native.sessionId, cwd: receipt.native.cwd }, { sessionId: invocation.source.sessionId, cwd: invocation.source.cwd }) || !same(receipt.intent.owner, invocation.source.owner)) throw new Error('Original project capability receipt differs from this native session')
    scope = receipt.context.cliCapability!; revision = receipt.requestSha256
  } else {
    const plan = await forward({ action: 'task.continuation.get', projectId: invocation.scope.projectId, requestId: invocation.locator.requestId }) as { plan: ContextPackagePlan }
    const receipt = await call('agent-management', { action: 'context.get', expectedAuthority: authority, requestId: invocation.locator.requestId }) as ContextPackageReceipt
    const inline = receipt.manifest.inlineContext.value
    const expectedScope = { projectId: inline.projectId, ...(inline.taskId ? { taskId: inline.taskId } : {}), ...(inline.nodeId ? { nodeId: inline.nodeId } : {}) }
    let expectedManifest: ContextPackageReceipt['manifest'] = plan.plan.manifest
    const pinned = expectedManifest.inlineContext.value
    if (pinned.historyTextVersion !== undefined) {
      if (!hasSessionManagementPlugin(config.components)) throw Object.assign(new Error('session-management plugin is not installed or unavailable'), { status: 503 })
      const page = await call('session-management', {
        action: 'project-session.text.read', projectId: invocation.scope.projectId, sessionId: pinned.historySessionId,
        view: 'qa', version: pinned.historyTextVersion, lastTurns: 16, maxBytes: 12288, expectedIdentity: current,
      }) as ProjectSessionTextPage
      expectedManifest = withTaskConversation(plan.plan, page).manifest
    }
    let verifiedFork = false
    if (!same(expectedManifest, receipt.manifest) && inline && typeof inline === 'object' && 'sessionImport' in inline && hasSessionManagementPlugin(config.components)) {
      const fork = await call('session-management', { action: 'project-session.fork.get', projectId: invocation.scope.projectId, requestId: invocation.locator.requestId, expectedIdentity: current }) as ForkReceiptProjection | undefined
      if (fork?.requestId === invocation.locator.requestId && fork.native && same(fork.native, { sessionId: invocation.source.sessionId, cwd: invocation.source.cwd }) && Array.isArray(fork.nativeImport?.mapping) && fork.nativeImport.mapping.length > 0) {
        expectedManifest = withTaskSessionImportMapping(plan.plan, fork.nativeImport.mapping).manifest
        verifiedFork = same(expectedManifest, receipt.manifest)
      }
    }
    const validContext = receipt.context === 'loaded' || (receipt.context === 'inherited' && verifiedFork)
    if (receipt.contractVersion !== 1 || receipt.requestId !== invocation.locator.requestId || receipt.authority.subject !== current.subject || receipt.authority.serviceBinding !== serviceBinding || receipt.authority.deviceId !== config.device.nodeId || receipt.start !== 'started' || !validContext || !receipt.native || !same(expectedScope, invocation.scope) || !same(receipt.native, { sessionId: invocation.source.sessionId, cwd: invocation.source.cwd }) || !same(receipt.owner, invocation.source.owner) || !same(expectedManifest, receipt.manifest)) throw new Error('Original task capability receipt differs from this native session')
    scope = receipt.manifest.cliCapability!; revision = receipt.manifestSha256
  }
  if (!scope) throw new Error('This original session has no bound assistant capability; it cannot be rebound from the current page')
  checkWorkInvocationAuthority(invocation, await call('account-access', { action: 'request-identity' }))
  const sessionManagementActive = hasSessionManagementPlugin(config.components)
  const dataPlatformActive = hasDataPlatformPlugin(config.components)
  const activeScope: BusinessCliCapability = sessionManagementActive && dataPlatformActive
    ? scope
    : {
        ...scope,
        commands: scope.commands.filter(grant =>
          (grant.componentId !== 'session-management' || sessionManagementActive)
          && (grant.componentId !== 'data-platform' || dataPlatformActive),
        ),
      }
  return resolvedBusinessCliScope(activeScope, revision, invocation, [...taskKernelCliContributions, ...taskConfigurationCli, ...projectWorkCliContributions, ...taskMaterialCli, ...taskExtensionCli].map(command => ({ ...command, componentId: 'team-collaboration' })))
}
