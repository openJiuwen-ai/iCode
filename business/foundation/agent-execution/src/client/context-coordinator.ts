// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OriginalInvocationSource, InvocationRebuildTarget } from './invocation-rebuild.js'
import { prepareBuiltinSkills, type PreparedBuiltinSkill } from './builtin-skills.js'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkWorkflowPreparationPlan, contextPackageLimits, type ContextPackageCommand, type ContextPackageEntry, type ContextPackagePlan, type ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { preparationReader } from './preparation-reader.js'
import { ContextPackages, allOriginalContextRecords, originalContextRecords, type NativeContextCallbacks, type NativeContextPreparationBasis } from './context-package.js'
import { packagePreparationContext, packagePreparationPrompt } from './preparation-prompt.js'
import type { ContextLoadObservation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import { builtinSkillBasis, requiredGuidance, verifyBuiltinSkillBasis, type BuiltinSkillBasis } from './builtin-skill-basis.js'
import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { businessCliBinding, checkedBusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { ambiguousExternalError, bootstrapStageOutcome, type AgentPhaseRunner } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { AgentExecutionPhase } from '@icode-teams/plugin-sdk/host'

export class ContextPackageCoordinator {
  private readonly capabilitiesCache = new Map<string, { contextPackage: boolean; mechanism?: 'business-cli'; reason?: string; nativePreparation?: boolean }>()
  constructor(private readonly config: ClientPluginConfig, private readonly registry: AgentAdapterRegistry, private readonly phases?: AgentPhaseRunner) {}
  private async observedNative<T>(action: string, work: () => Promise<T>): Promise<T> {
    if (!this.phases) return work()
    const phase: AgentExecutionPhase | undefined = action === 'work.bootstrap.send' ? 'send_task'
      : ['work.bootstrap.create', 'work.bootstrap.inspect', 'work.bootstrap.open', 'work.bootstrap.direct-open', 'work.bootstrap.review', 'work.bootstrap.reconcile', 'work.session.resume'].includes(action) ? 'session_open' : undefined
    if (!phase) return work()
    return this.phases(phase, work, { errorOutcome: ambiguousExternalError, resultOutcome: value => bootstrapStageOutcome(action, value) })
  }
  private async authority(call: CallClientPlugin): Promise<ContextPackageReceipt['authority']> {
    if (!this.config.dispatch || !this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) throw new Error('Context package requires a bound service, account and device')
    const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const serviceBinding = new URL(this.config.businessUrl).href
    if (current.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Context account service binding changed')
    return { subject: current.subject, serviceBinding, deviceId: this.config.device.nodeId }
  }
  async invocationSources(targets: InvocationRebuildTarget[], call: CallClientPlugin): Promise<OriginalInvocationSource[]> {
    const authority = await this.authority(call), result: OriginalInvocationSource[] = []
    if (!this.config.launcher) throw new Error('Exact Teams CLI launcher is unavailable')
    for (const saved of await allOriginalContextRecords(this.config.dataDir, authority, new Set(targets.map(item => item.sessionId)))) {
      const componentId = saved.businessComponentId
      const r = saved.receipt, plan = saved.plan, native = r.native!, inline = plan.manifest.inlineContext.value
      if (typeof plan.projectId !== 'string') continue
      if (inline.projectId !== undefined && inline.projectId !== plan.projectId) throw new Error('Original context project differs from its fixed plan')
      const context = checkedWorkInvocationContext({ contractVersion: 1, componentId, scope: { projectId: plan.projectId, ...(typeof inline.taskId === 'string' ? { taskId: inline.taskId } : {}), ...(typeof inline.nodeId === 'string' ? { nodeId: inline.nodeId } : {}) }, authority: { subject: authority.subject, serviceBindingId: 'sha256:' + createHash('sha256').update(authority.serviceBinding).digest('hex') }, source: { ...native, owner: plan.owner }, locator: { requestId: r.requestId, componentId } })
      result.push({ context, cliCommand: this.config.launcher.commandPath, locatorKind: 'ICODE_TEAMS_CONTEXT_PACKAGE', ...(plan.manifest.cliCapability ? { capabilityBound: true as const } : {}), initial: !saved.resume, ...(saved.resume ? { continues: saved.resume } : {}), reauthorize: async () => {
        if (JSON.stringify(await this.authority(call)) !== JSON.stringify(authority)) throw new Error('Original context account or service changed')
        const latest = (await originalContextRecords(this.config.dataDir, componentId, authority, new Set([native.sessionId]))).find(item => item.receipt.requestId === r.requestId)
        if (!latest || latest.requestSha256 !== saved.requestSha256 || latest.receipt.manifestSha256 !== r.manifestSha256 || JSON.stringify(latest.receipt.native) !== JSON.stringify(native) || !!latest.resume !== !!saved.resume) throw new Error('Original context receipt changed during invocation reconstruction')
        const authorized = await this.config.dispatch!.call(componentId, { action: 'context.authorize', projectId: plan.projectId, requestId: r.requestId, ...(componentId === 'team-collaboration' ? { expectedIdentity: { contractVersion: 1, ...context.authority } } : {}) }) as { subject: string; serviceBinding: string }
        if (authorized.subject !== authority.subject || authorized.serviceBinding !== authority.serviceBinding) throw new Error('Original context business access changed')
        const directory = await this.config.dispatch!.call('project-management', { action: 'launch.directory-verify', projectId: plan.projectId, bindingId: plan.directory.bindingId, revision: plan.directory.expectedRevision, root: native.cwd, expectedIdentity: { contractVersion: 1, ...context.authority } }) as { valid: boolean; root: string; subject: string }
        if (!directory.valid || directory.root !== native.cwd || directory.subject !== authority.subject) throw new Error('Original context directory changed')
      } })
    }
    return result
  }
  private packages(businessComponentId: string, requestId: string, authority: ContextPackageReceipt['authority'], instances: SessionInstance[], call: CallClientPlugin) {
    if (!/^[a-z][a-z0-9-]*$/.test(businessComponentId)) throw new Error('Invalid context business owner')
    const expectedIdentity = { contractVersion: 1, subject: authority.subject, serviceBindingId: 'sha256:' + createHash('sha256').update(authority.serviceBinding).digest('hex') }
    const adapter = async (plan: ContextPackagePlan, command: Record<string, unknown>) => {
      const instance = instances.find(i => i.owner.adapterId === plan.owner.adapterId && i.owner.instanceId === plan.owner.instanceId && i.owner.environment === plan.owner.environment)
      if (!instance || instance.disabledReason) throw new Error('Context package native instance is unavailable')
      return this.registry.invoke(call, instance.owner.adapterId, command, instance.installation)
    }
    const authorize = async (resourceId: string, _componentId?: string, plan?: ContextPackagePlan) => {
      const delegatesIdentityCheck = businessComponentId === 'team-collaboration' || businessComponentId === 'collaboration-workflow'
      const current = delegatesIdentityCheck ? authority : await this.authority(call)
      const authorized = await this.config.dispatch!.call(businessComponentId, {
        action: 'context.authorize',
        ...(plan?.businessContextId
          ? { businessContextId: resourceId }
          : plan?.sessionShareId
            ? { sessionShareId: resourceId }
            : { projectId: resourceId }),
        requestId,
        ...((businessComponentId === 'team-collaboration' || businessComponentId === 'session-management') && !plan?.businessContextId ? { expectedIdentity } : {}),
      }) as { subject: string; serviceBinding: string }
      if (authorized.subject !== current.subject || authorized.serviceBinding !== current.serviceBinding || JSON.stringify(current) !== JSON.stringify(authority)) throw new Error('Context business permission changed')
      return current
    }
    const directory = async (plan: ContextPackagePlan, snapshotRoot?: string) => {
      if (plan.sessionShareId) {
        const selected = instances.filter(instance => instance.selected)
        if (selected.length !== 1 || selected[0].disabledReason || selected[0].owner.adapterId !== plan.owner.adapterId || selected[0].owner.instanceId !== plan.owner.instanceId || selected[0].owner.environment !== plan.owner.environment) throw new Error('Personal context selected iCode instance changed')
      }
      const result = await this.config.dispatch!.call(plan.businessContextId ? businessComponentId : plan.sessionShareId ? 'session-management' : 'project-management', plan.businessContextId
        ? { action: 'context.directory.resolve', businessContextId: plan.businessContextId, bindingId: plan.directory.bindingId, expectedRevision: plan.directory.expectedRevision, expectedIdentity }
        : plan.sessionShareId
        ? { action: 'context.directory.resolve', bindingId: plan.directory.bindingId, expectedRevision: plan.directory.expectedRevision, expectedIdentity }
        : snapshotRoot
          ? { action: 'launch.directory-verify', projectId: plan.projectId, bindingId: plan.directory.bindingId, revision: plan.directory.expectedRevision, root: snapshotRoot, expectedIdentity }
          : { action: 'launch.directory-resolve', projectId: plan.projectId, ...plan.directory, expectedIdentity }) as { contractVersion: number; subject: string; valid: boolean; root: string; binding?: { bindingId: string; revision: number } }
      if (result.contractVersion !== 1 || result.subject !== authority.subject || !result.valid || result.binding?.bindingId !== plan.directory.bindingId || result.binding.revision !== plan.directory.expectedRevision) throw new Error('Recipient project directory binding changed')
      return result.root
    }
    const freezeBasisWithSources = async (plan: ContextPackagePlan) => {
      const basis = await builtinSkillBasis(this.config, businessComponentId)
      const acquired = await this.config.dispatch!.call('agent-resources', { action: 'builtin.obtain', consumerId: businessComponentId }) as PreparedBuiltinSkill[]
      const identity = (values: Array<{ componentId: string; version: string; name: string; sha256: string }>) => values.map(({ componentId, version, name, sha256 }) => ({ componentId, version, name, sha256 })).sort((a, b) => a.componentId.localeCompare(b.componentId))
      if (!Array.isArray(acquired) || JSON.stringify(identity(acquired)) !== JSON.stringify(identity(basis))) throw new Error('Official Skill acquisition differs from the installed selection')
      const guide = plan.manifest.inlineContext.value.guidance as { componentId?: unknown } | undefined
      if (guide) {
        if (typeof guide.componentId !== 'string') throw new Error('Task context has no official guidance identity')
        requiredGuidance(basis, { componentId: guide.componentId })
      }
      const selectedBasis = guide ? basis.filter(item => item.componentId === guide.componentId) : basis
      const selectedIds = new Set(selectedBasis.map(item => item.componentId))
      const selectedSources = acquired.filter(item => selectedIds.has(item.componentId))
      return { basis: selectedBasis, sources: selectedSources }
    }
    const freezeBasis = async (plan: ContextPackagePlan) => (await freezeBasisWithSources(plan)).basis
    const usesBuiltinSkills = (plan: ContextPackagePlan) =>
      businessComponentId === 'team-collaboration' || Boolean(plan.businessContextId)
    const usesNativePreparation = (plan: ContextPackagePlan) =>
      usesBuiltinSkills(plan) || (businessComponentId === 'session-management' && Boolean(plan.projectId) && plan.owner.adapterId === 'chrys')
    const pinContext = async (plan: ContextPackagePlan, cwd: string, basis: BuiltinSkillBasis[], apply: boolean) => {
      if (!this.config.launcher || !plan.configuration.role || !plan.configuration.model) throw new Error('Native context preparation requires the selected role, model and Teams CLI')
      let builtinSkills: Awaited<ReturnType<typeof prepareBuiltinSkills>> = []
      if (usesBuiltinSkills(plan)) {
        const frozen = await freezeBasisWithSources(plan)
        if (JSON.stringify(frozen.basis) !== JSON.stringify(basis)) throw Object.assign(new Error('Official Skill selection changed after the context request was prepared'), { code: 'basis-changed' })
        const instance = instances.find(item => item.owner.adapterId === plan.owner.adapterId && item.owner.instanceId === plan.owner.instanceId && item.owner.environment === plan.owner.environment)
        if (!instance) throw new Error('Official Skill instance is unavailable')
        builtinSkills = await prepareBuiltinSkills(this.config, businessComponentId, this.registry, instance, call, apply, basis, frozen.sources)
        verifyBuiltinSkillBasis(basis, builtinSkills)
      } else if (basis.length > 0) {
        throw Object.assign(new Error('Official Skill selection changed after the context request was prepared'), { code: 'basis-changed' })
      }
      const locator = JSON.stringify({ requestId, componentId: businessComponentId })
      const preflight = await adapter(plan, { action: 'work.preflight', plan: { ...(builtinSkills.length ? { builtinSkills } : {}), contractVersion: 1, cwd, mode: 'new', configuration: plan.configuration, invocationContext: locator, cliCommand: this.config.launcher.commandPath, bootstrap: true } }) as { status: string; error?: string; requestSha256?: string; configurationProof?: { roleFingerprint: string; modelFingerprint: string }; builtinSkills?: Array<{ componentId: string; version: string; sha256: string; contentSha256: string; discovery: string; reading: string }> }
      if (preflight.status !== 'ready' || !preflight.configurationProof || !preflight.requestSha256 || builtinSkills.length && (!Array.isArray(preflight.builtinSkills) || preflight.builtinSkills.length !== builtinSkills.length || builtinSkills.some(pin => !preflight.builtinSkills!.some(item => item.componentId === pin.componentId && item.version === pin.version && item.sha256 === pin.sha256 && item.contentSha256 === pin.contentSha256 && item.discovery === 'verified' && item.reading === 'unverified')))) throw new Error(preflight.error ?? 'Native context configuration or official Skill discovery cannot be pinned')
      return { builtinSkills, preflight: { requestSha256: preflight.requestSha256, configurationProof: preflight.configurationProof }, locator }
    }
    const prepareNative = async (input: { requestId: string; manifestSha256: string; plan: ContextPackagePlan; cwd: string; builtinBasis?: BuiltinSkillBasis[]; nativePreparationBasis?: NativeContextPreparationBasis; callbacks?: NativeContextCallbacks; resume?: { sessionId: string; cwd: string }; directOpen?: true }, mode: 'create' | 'reconcile' | 'review'): Promise<ContextLoadObservation> => {
      const { plan, cwd, manifestSha256 } = input, role = plan.configuration.role, model = plan.configuration.model
      if (!this.config.launcher || !role || !model || !input.builtinBasis) throw new Error('Native context preparation requires the fixed configuration and official Skill selection')
      const locator = JSON.stringify({ requestId, componentId: businessComponentId })
      const pinned = input.nativePreparationBasis
        ? { builtinSkills: input.nativePreparationBasis.builtinSkills, preflight: { requestSha256: input.nativePreparationBasis.preflightRequestSha256, configurationProof: input.nativePreparationBasis.configurationProof } }
        : await pinContext(plan, cwd, input.builtinBasis, false)
      const { builtinSkills, preflight } = pinned
      const reference = plan.manifest.inlineContext.value.guidance as { componentId?: unknown } | undefined
      const guidance = reference && builtinSkills.find(pin => pin.componentId === reference.componentId)
      if (reference && !guidance) throw new Error('固定的官方指导版本未应用到所选 iCode。')
      const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
      checkWorkflowPreparationPlan(plan, businessComponentId)
      const preparation = { ...(plan.manifest.preparationPresentation ? { presentation: plan.manifest.preparationPresentation } : {}), key: hash([authority.serviceBinding, authority.subject, authority.deviceId, businessComponentId, requestId]), digest: hash([manifestSha256, cwd, plan.owner, plan.configuration, preflight.requestSha256, ...(input.resume ? [input.resume] : [])]), cwd, role, model, ...(input.resume ? { sessionId: input.resume.sessionId } : {}), proof: preflight.configurationProof, ...(builtinSkills.length ? { skills: builtinSkills } : {}), ...(guidance ? { guidance } : {}) }
      const verifyDirectory = async () => { if (await directory(plan, cwd) !== cwd) throw new Error('Context work directory changed') }
      const recheck = async () => { await Promise.all([authorize(plan.projectId ?? plan.sessionShareId ?? plan.businessContextId!, businessComponentId, plan), verifyDirectory()]) }
      const invoke = async (action: string, extra: Record<string, unknown> = {}) => await this.observedNative(action,
        () => adapter(plan, { action, preparation, ...extra }) as Promise<{ stage: 'not-created'; diagnostic?: string } | { stage: NonNullable<ContextPackageReceipt['nativePreparation']>['stage']; sessionId?: string; diagnostic?: string; review?: string; handoff?: { kind?: 'terminal-requested' | 'manual-required'; message?: string; instructions?: string } } | undefined>)
      const boundContext = (sessionId: string) => {
        const inline = plan.manifest.inlineContext.value
        return checkedBusinessInvocationContext({ contractVersion: 1, componentId: businessComponentId,
          scope: plan.businessContextId ? { kind: 'configuration', configurationId: plan.businessContextId } : { projectId: plan.projectId, ...(typeof inline.taskId === 'string' ? { taskId: inline.taskId } : {}), ...(typeof inline.nodeId === 'string' ? { nodeId: inline.nodeId } : {}) },
          authority: { subject: authority.subject, serviceBindingId: expectedIdentity.serviceBindingId }, source: { sessionId, cwd, owner: plan.owner }, locator: JSON.parse(locator) })
      }
      const invocation = (sessionId: string) => ({ ICODE_TEAMS_CLI: this.config.launcher!.commandPath, ICODE_TEAMS_CONTEXT_PACKAGE: locator, ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(boundContext(sessionId)), ...(plan.manifest.cliCapability ? businessCliBinding(boundContext(sessionId)) : {}) })
      if (!input.callbacks) throw new Error('Native context callbacks are unavailable')
      if ((mode === 'create' || mode === 'reconcile') && input.directOpen) {
        if (!input.resume) throw new Error('directOpen requires an exact resumed native session')
        if (mode === 'reconcile') await recheck()
        const result = await invoke('work.bootstrap.direct-open', { invocation: invocation(input.resume.sessionId) })
        if (!result || result.stage === 'not-created') {
          throw new Error(result?.diagnostic ?? 'Native direct-open terminal result is missing')
        }
        if (result.sessionId !== input.resume.sessionId) {
          throw new Error('Native context session identity changed during direct-open')
        }
        if (
          result.stage !== 'opened'
          && result.stage !== 'open-unknown'
          && !(result.stage === 'prepared' && result.handoff?.kind === 'manual-required')
        ) {
          throw new Error(result.diagnostic ?? `Unexpected direct-open stage: ${result.stage}`)
        }
        const manualHandoff = result.handoff?.kind === 'manual-required'
          ? { kind: 'manual-required' as const, message: result.handoff.message ?? '请在终端手动启动会话。', ...(result.handoff.instructions ? { instructions: result.handoff.instructions } : {}) }
          : undefined
        if (result.stage !== 'opened' || manualHandoff) {
          await verifyDirectory()
        }
        return {
          requestId,
          manifestSha256,
          context: 'inherited',
          start: result.stage === 'opened' && !manualHandoff ? 'started' : 'unknown',
          native: { sessionId: input.resume.sessionId, cwd },
          nativePreparation: { stage: result.stage, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) },
          ...(manualHandoff
            ? { handoff: manualHandoff }
            : result.stage === 'opened'
              ? { handoff: { message: '已继承原会话上下文，已在终端直接打开恢复的协作会话。' } }
              : {}),
        }
      }
      let boundSessionId: string | undefined
      let readerBound = false
      let readerInline: boolean | undefined
      let readerRequiredIds: string[] | undefined
      let readerConfirmed = false
      let confirmedReply: { context: ContextPackageReceipt['context']; loadingEvidence?: ContextPackageReceipt['loadingEvidence'] } | undefined
      const INLINE_TOTAL_LIMIT_BYTES = 65_536
      const INLINE_SINGLE_MATERIAL_LIMIT_BYTES = 32_768
      const INLINE_NEXT_STEP = '全部必读材料已通过上述 pages 一次性交付；严禁再调用 read 或重复调用 bind。若返回中包含 taskMaterials，其 materials 与 links 即为当前任务已发布的全部最新材料清单与关联关系（task-context-basis 中的 materialQuery/olderProgress/resultQuery 仅是后续轮次的 CLI 查询模板，绝非空查询结果）。请阅读全部正文后立即调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 完成确认，然后直接输出简短简体中文最终回复。'
      const CONFIRMED_NEXT_STEP = '本轮固定上下文已确认完成，请立即停止调用任何工具，直接输出面向用户的简短简体中文最终回复。'
      const taskIdForMaterials = businessComponentId === 'team-collaboration'
        && typeof plan.projectId === 'string' && plan.projectId
        && typeof plan.manifest.inlineContext.value.taskId === 'string' && plan.manifest.inlineContext.value.taskId
        && plan.manifest.materials.some(item => item.id === 'task-context-basis')
        ? plan.manifest.inlineContext.value.taskId
        : undefined
      const loadPublishedTaskMaterials = async () => {
        if (!taskIdForMaterials) return undefined
        return this.config.dispatch!.call('team-collaboration', {
          action: 'task.context.materials',
          projectId: plan.projectId,
          taskId: taskIdForMaterials,
          expectedIdentity,
        })
      }
      const shouldInlineMaterials = (inventory: Array<{ bytes: number; mediaType: string; required: boolean }>) => {
        const required = inventory.filter(item => item.required)
        const inlineBytes = required.reduce((sum, item) => sum + item.bytes + 1024, Buffer.byteLength(JSON.stringify(inventory)))
        return required.every(item => ['application/json', 'application/x-ndjson', 'text/plain', 'text/markdown'].includes(item.mediaType) && item.bytes <= INLINE_SINGLE_MATERIAL_LIMIT_BYTES) && inlineBytes <= INLINE_TOTAL_LIMIT_BYTES
      }
      const reader = mode === 'create' ? await preparationReader(async operation => {
        if (!boundSessionId) throw new Error('Native preparation identity has not been saved')
        if (readerConfirmed && confirmedReply) {
          return { ...confirmedReply, alreadyConfirmed: true, nextStep: CONFIRMED_NEXT_STEP }
        }
        const entry = { componentId: businessComponentId, requestId, source: { sessionId: boundSessionId, cwd, owner: plan.owner } }
        if (operation.operation === 'confirm') {
          if (!readerBound) {
            throw new Error('Bind the exact native session before reading context: call read_fixed_context({"operation":"bind"}) first, then confirm with the returned acknowledge tokens.')
          }
          let receipt: ContextPackageReceipt
          if (input.callbacks!.confirmBatch) {
            receipt = await input.callbacks!.confirmBatch(entry, operation.acknowledgements)
          } else {
            for (const [materialId, acknowledgedToken] of Object.entries(operation.acknowledgements ?? {})) {
              const page = await input.callbacks!.read({ ...entry, operation: 'read', materialId, acknowledgedToken }) as { complete?: boolean }
              if (page.complete !== true) throw new Error('Read and acknowledge the remaining pages before confirming this material')
            }
            receipt = await input.callbacks!.read({ ...entry, operation: 'confirm' }) as ContextPackageReceipt
          }
          if (receipt.context === 'loaded') {
            readerConfirmed = true
            confirmedReply = { context: receipt.context, loadingEvidence: receipt.loadingEvidence }
          }
          return { context: receipt.context, loadingEvidence: receipt.loadingEvidence, ...(receipt.context === 'loaded' ? { nextStep: CONFIRMED_NEXT_STEP } : {}) }
        }
        if (operation.operation === 'bind' && input.callbacks!.bindInline) {
          const [bound, taskMaterials] = await Promise.all([
            input.callbacks!.bindInline(entry, shouldInlineMaterials, { skipAuthorize: true }),
            loadPublishedTaskMaterials(),
          ])
          readerBound = true
          readerInline = bound.inline
          readerRequiredIds = bound.materials.filter(item => item.required).map(item => item.id)
          return {
            mode: bound.inline ? 'inline' : 'paged',
            materials: bound.materials,
            ...(bound.inline ? { pages: bound.pages, allRequiredMaterialsDelivered: true, nextStep: INLINE_NEXT_STEP } : {}),
            ...(taskMaterials !== undefined ? { taskMaterials } : {}),
            preparationContext: packagePreparationContext({ requestId, componentId: businessComponentId, cliCommand: this.config.launcher!.commandPath, cwd, sessionId: boundSessionId, plan, invocation: boundContext(boundSessionId), nativeOnly: true }),
          }
        }
        const [receipt, taskMaterials] = operation.operation === 'bind'
          ? await Promise.all([input.callbacks!.read({ ...operation, ...entry }), loadPublishedTaskMaterials()])
          : [await input.callbacks!.read({ ...operation, ...entry }), undefined]
        if (operation.operation !== 'bind') return receipt
        const inventory = receipt as { materials: Array<{ id: string; bytes: number; mediaType: string; required: boolean }> }
        if (!Array.isArray(inventory.materials)) throw new Error('Invalid fixed material inventory')
        const required = inventory.materials.filter(item => item.required)
        const inline = shouldInlineMaterials(inventory.materials)
        const pages = []
        if (inline) for (const item of required) pages.push(await input.callbacks!.read({ ...entry, operation: 'read', materialId: item.id }))
        readerBound = true
        readerInline = inline
        readerRequiredIds = required.map(item => item.id)
        return {
          mode: inline ? 'inline' : 'paged',
          materials: inventory.materials,
          ...(inline ? { pages, allRequiredMaterialsDelivered: true, nextStep: INLINE_NEXT_STEP } : {}),
          ...(taskMaterials !== undefined ? { taskMaterials } : {}),
          preparationContext: packagePreparationContext({ requestId, componentId: businessComponentId, cliCommand: this.config.launcher!.commandPath, cwd, sessionId: boundSessionId, plan, invocation: boundContext(boundSessionId), nativeOnly: true }),
        }
      }, { status: () => ({ requiresConfirmation: true, confirmed: readerConfirmed, bound: readerBound, ...(readerInline !== undefined ? { inline: readerInline } : {}), ...(readerRequiredIds ? { requiredMaterialIds: readerRequiredIds } : {}) }) }) : undefined
      let readerClosed = false
      const closeReader = async () => {
        if (!reader || readerClosed) return
        readerClosed = true
        await reader.close()
      }
      try {
      let result = await invoke(mode === 'create' ? 'work.bootstrap.create' : 'work.bootstrap.inspect', reader ? { reader: reader.endpoint } : {})
      if (!result) return { requestId, manifestSha256, context: 'unknown', start: 'unknown', diagnostic: '原生创建结果未知；没有再次创建会话。' }
      if (result.stage === 'not-created') {
        if (mode === 'review') throw new Error('没有可查看的未完成原生会话。')
        const basisChanged = usesBuiltinSkills(plan) && JSON.stringify(await freezeBasis(plan)) !== JSON.stringify(input.builtinBasis)
        if (basisChanged) {
          return {
            requestId,
            manifestSha256,
            context: 'failed',
            start: 'failed',
            diagnostic: result.diagnostic
              ? `官方 Skill 版本已更新，原请求尚未创建会话并已结束（${result.diagnostic}）；请重新新建会话。`
              : '官方 Skill 版本已更新，原请求尚未创建会话并已结束；请重新新建会话。',
          }
        }
        return {
          requestId,
          manifestSha256,
          context: 'not-loaded',
          start: 'not-started',
          diagnostic: result.diagnostic
            ? `启动前检查失败，尚未创建或打开会话：${result.diagnostic}`
            : '核对确认原请求尚未创建原生会话，可重试启动或结束原请求。',
        }
      }
      const originalSessionId = result.sessionId
      const checkpoint = async (current: { stage: NonNullable<ContextPackageReceipt['nativePreparation']>['stage']; sessionId?: string }, skipAuthorize = false) =>
        input.callbacks!.checkpoint({ requestId, manifestSha256, context: 'unknown', start: 'unknown', ...(current.sessionId ? { native: { sessionId: current.sessionId, cwd } } : {}), nativePreparation: { stage: current.stage } }, skipAuthorize ? { skipAuthorize: true } : undefined)
      if (result.sessionId) { await checkpoint(result, mode === 'create'); boundSessionId = result.sessionId }
      if (mode === 'review') {
        if (result.stage === 'opened' && result.sessionId) {
          await recheck()
          const restored = await adapter(plan, { action: 'work.session.resume', native: { sessionId: result.sessionId, cwd, ...plan.owner } }) as { status: string; message?: string; instructions?: string }
          if (!['resumed', 'already-open', 'manual-required'].includes(restored.status)) throw new Error('原配置会话尚未确认恢复。')
          await verifyDirectory()
          const manual = restored.status === 'manual-required'
          return {
            requestId,
            manifestSha256,
            context: 'unknown',
            start: manual ? 'unknown' : 'started',
            native: { sessionId: result.sessionId, cwd },
            nativePreparation: { stage: 'opened' },
            ...(manual
              ? { handoff: { kind: 'manual-required' as const, message: restored.message ?? '请在终端手动恢复会话。', ...(restored.instructions ? { instructions: restored.instructions } : {}) } }
              : { nativeReview: { status: 'opened' as const } }),
          }
        }
        if (!result.sessionId || !['send-unknown', 'attention', 'prepared'].includes(result.stage)) throw new Error('没有可查看的未完成原生会话。')
        await recheck(); result = await invoke('work.bootstrap.review', { invocation: invocation(result.sessionId) })
        const isManualReview = Boolean(result && result.stage !== 'not-created' && (result.review === 'manual-required' || result.handoff?.kind === 'manual-required'))
        if (!result || result.stage === 'not-created' || (result.review !== 'opened' && !isManualReview) || result.sessionId !== originalSessionId) throw new Error('未能确认打开原有未完成会话。')
        await verifyDirectory()
        return {
          requestId,
          manifestSha256,
          context: 'unknown',
          start: 'unknown',
          native: { sessionId: result.sessionId!, cwd },
          nativePreparation: { stage: result.stage, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) },
          ...(isManualReview
            ? { handoff: { kind: 'manual-required' as const, message: result.handoff?.message ?? '当前环境无法自动打开终端，请手动执行以下命令查看未完成会话。', ...(result.handoff?.instructions ? { instructions: result.handoff.instructions } : {}) } }
            : { nativeReview: { status: 'opened' as const } }),
          ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
        }
      }
      if (result.stage === 'created' && result.sessionId) {
        try {
          const prompt = packagePreparationPrompt({ requestId, componentId: businessComponentId, cliCommand: this.config.launcher.commandPath, cwd, sessionId: result.sessionId, plan })
          result = await invoke('work.bootstrap.send', { prompt })
        } catch (error) { await invoke('work.bootstrap.abort'); throw error }
        if (!result || result.stage === 'not-created') throw new Error('Native context preparation result is missing')
      }
      let directoryVerifiedPreOpen = false
      if (result.stage === 'prepared') {
        const [confirmed] = await Promise.all([
          checkpoint(result, readerConfirmed),
          verifyDirectory(),
          closeReader(),
        ])
        directoryVerifiedPreOpen = true
        if (confirmed.context !== 'loaded') return { requestId, manifestSha256, context: 'unknown', start: 'unknown', native: { sessionId: result.sessionId!, cwd }, nativePreparation: { stage: result.stage, diagnostic: 'context-not-confirmed: read_fixed_context confirm not completed' }, diagnostic: '模型在首轮准备中尚未完成必读上下文确认，未交接终端；请重试或放弃后新建会话。' }
        result = await invoke('work.bootstrap.open', { invocation: invocation(result.sessionId!) })
        if (!result || result.stage === 'not-created') throw new Error('Native context terminal result is missing')
      } else if (result.stage === 'open-unknown' && mode === 'reconcile') {
        await recheck(); result = await invoke('work.bootstrap.reconcile'); if (!result || result.stage === 'not-created') throw new Error('Native context terminal observation is missing')
      }
      if (originalSessionId && result.sessionId !== originalSessionId) throw new Error('Native context session identity changed during preparation')
      const manualHandoff = result.handoff?.kind === 'manual-required'
        ? { kind: 'manual-required' as const, message: result.handoff.message ?? '请在终端手动启动会话。', ...(result.handoff.instructions ? { instructions: result.handoff.instructions } : {}) }
        : undefined
      if (!(mode === 'create' && directoryVerifiedPreOpen && result.stage === 'opened' && !manualHandoff)) {
        await verifyDirectory()
      }
      const native = result.sessionId ? { sessionId: result.sessionId, cwd } : undefined
      return { requestId, manifestSha256, context: input.directOpen && result.stage === 'opened' && native ? 'inherited' : 'unknown', start: result.stage === 'opened' && native && !manualHandoff ? 'started' : 'unknown', ...(native ? { native } : {}),
        nativePreparation: { stage: result.stage, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) },
        ...(result.stage === 'attention' ? { diagnostic: result.diagnostic ?? '原生准备需要用户处理。' } : {}),
        ...(manualHandoff
          ? { handoff: manualHandoff }
          : result.stage === 'opened'
            ? { handoff: { message: input.directOpen ? '已继承原会话上下文，已在终端直接打开恢复的协作会话。' : '固定上下文已读取确认，已在终端加载同一协作会话。' } }
            : {}) }
      } catch (error) {
        if (reader) { try { await invoke('work.bootstrap.abort') } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native preparation failed and its connection could not be released') } }
        throw error
      } finally { await closeReader() }
    }
    return new ContextPackages(this.config.dataDir, {
      authorize, directory,
      builtinBasis: async plan => usesBuiltinSkills(plan) ? freezeBasis(plan) : [],
      preflight: async input => {
        if (usesNativePreparation(input.plan)) {
          const { builtinSkills, preflight } = await pinContext(input.plan, input.cwd, input.builtinBasis, true)
          return { preflightRequestSha256: preflight.requestSha256, configurationProof: preflight.configurationProof, builtinSkills }
        }
      },
      content: async (reference, pinned) => {
        if (reference.kind === 'configuration-workflow-overview') {
          if (businessComponentId !== 'collaboration-workflow' || reference.requestId !== requestId || typeof reference.businessContextId !== 'string'
            || Object.keys(reference).sort().join(',') !== 'businessContextId,kind,requestId,templateId') throw new Error('Invalid fixed workflow material reference')
          return { bytes: pinned.bytes, sha256: pinned.sha256, body: (async function* (config: ClientPluginConfig) {
            let offset = 0
            while (offset < pinned.bytes) {
              const limit = Math.min(contextPackageLimits.maxChunkBytes, pinned.bytes - offset)
              const chunk = await config.dispatch!.call(businessComponentId, { action: 'context.material.read', businessContextId: reference.businessContextId, requestId, materialId: 'workflow-overview', offset, limit, expectedIdentity }) as { sha256: string; bytes: number; offset: number; nextOffset: number; content: string }
              if (chunk.sha256 !== pinned.sha256 || chunk.bytes !== pinned.bytes || chunk.offset !== offset || chunk.nextOffset !== offset + limit || typeof chunk.content !== 'string') throw new Error('Fixed workflow material chunk changed')
              const bytes = Buffer.from(chunk.content, 'base64')
              if (bytes.length !== limit || bytes.toString('base64') !== chunk.content) throw new Error('Invalid workflow material chunk encoding')
              offset = chunk.nextOffset; yield bytes
            }
          })(this.config) }
        }
        const download = await call('account-access', { action: 'content.download', componentId: businessComponentId === 'session-management' ? 'data-platform-server' : 'team-collaboration-server', reference, sha256: pinned.sha256, sizeBytes: pinned.bytes, expectedIdentity }) as { downloadId: string; path: string; sizeBytes: number; sha256: string }
        const release = () => call('account-access', { action: 'content.release', downloadId: download.downloadId, expectedIdentity })
        if (typeof download.downloadId !== 'string' || typeof download.path !== 'string' || download.sha256 !== pinned.sha256 || download.sizeBytes !== pinned.bytes) { if (typeof download.downloadId === 'string') await release(); throw new Error('Invalid private context download receipt') }
        return { bytes: download.sizeBytes, sha256: download.sha256, body: (async function* () {
          try {
            const handle = await open(download.path, constants.O_RDONLY | constants.O_NOFOLLOW)
            try {
              const info = await handle.stat()
              if (!info.isFile() || info.size !== download.sizeBytes) throw new Error('Private downloaded content changed')
              let offset = 0
              while (offset < info.size) {
                const bytes = Buffer.alloc(Math.min(262144, info.size - offset)), read = await handle.read(bytes, 0, bytes.length, offset)
                if (read.bytesRead !== bytes.length) throw new Error('Private downloaded content ended early')
                offset += bytes.length; yield bytes
              }
            } finally { await handle.close() }
          } finally { await release() }
        })() }
      },
      capabilities: async plan => {
        const instance = instances.find(item => item.owner.adapterId === plan.owner.adapterId && item.owner.instanceId === plan.owner.instanceId && item.owner.environment === plan.owner.environment)
        const cacheKey = instance?.installation?.version
          ? JSON.stringify([businessComponentId, instance.owner, instance.installation.version, instance.installation.runtimeBindingDigest ?? ''])
          : undefined
        if (cacheKey) {
          const cached = this.capabilitiesCache.get(cacheKey)
          if (cached) return { ...cached }
        }
        const value = await adapter(plan, { action: 'context.capabilities' }) as { contextPackage: boolean; mechanism?: 'business-cli'; reason?: string; nativePreparation?: boolean }
        const resolved = !usesNativePreparation(plan)
          ? { contextPackage: value.contextPackage, mechanism: value.mechanism, reason: value.reason }
          : value.nativePreparation
            ? { ...value, nativePreparation: true }
            : plan.owner.adapterId !== 'chrys' && value.contextPackage === true && value.mechanism === 'business-cli'
              ? { contextPackage: true, mechanism: 'business-cli' as const, nativePreparation: false }
              : { contextPackage: false, reason: value.reason ?? '当前 iCode 版本尚未验证受限首轮准备能力。' }
        if (cacheKey && resolved.contextPackage) {
          if (this.capabilitiesCache.size >= 32) this.capabilitiesCache.clear()
          this.capabilitiesCache.set(cacheKey, resolved)
        }
        return resolved
      },
      load: async input => {
        const caps = await adapter(input.plan, { action: 'context.capabilities' }) as { nativePreparation?: boolean }
        if (usesNativePreparation(input.plan) && (caps.nativePreparation === true || input.plan.owner.adapterId === 'chrys')) {
          return prepareNative(input, 'create')
        }
        if (input.directOpen && input.resume) {
          const resume = input.resume
          if (!this.config.launcher) throw new Error('Bound context CLI launcher is unavailable')
          const locator = JSON.stringify({ requestId, componentId: businessComponentId })
          const inline = input.plan.manifest.inlineContext.value
          const bound = checkedBusinessInvocationContext({
            contractVersion: 1,
            componentId: businessComponentId,
            scope: input.plan.businessContextId
              ? { kind: 'configuration', configurationId: input.plan.businessContextId }
              : {
                  projectId: input.plan.projectId,
                  ...(typeof inline.taskId === 'string' ? { taskId: inline.taskId } : {}),
                  ...(typeof inline.nodeId === 'string' ? { nodeId: inline.nodeId } : {}),
                },
            authority: { subject: authority.subject, serviceBindingId: expectedIdentity.serviceBindingId },
            source: { sessionId: input.resume.sessionId, cwd: input.cwd, owner: input.plan.owner },
            locator: JSON.parse(locator),
          })
          const invocation = {
            ICODE_TEAMS_CLI: this.config.launcher.commandPath,
            ICODE_TEAMS_CONTEXT_PACKAGE: locator,
            ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(bound),
            ...(input.plan.manifest.cliCapability ? businessCliBinding(bound) : {}),
          }
          await adapter(input.plan, {
            action: 'work.invocation.adopt',
            native: { sessionId: input.resume.sessionId, cwd: input.cwd },
            invocation,
          })
          const restored = await this.observedNative('work.session.resume',
            () => adapter(input.plan, { action: 'work.session.resume', native: { ...input.plan.owner, sessionId: resume.sessionId, cwd: input.cwd } })) as { status: string; message?: string; instructions?: string }
          if (!['resumed', 'already-open', 'manual-required'].includes(restored.status)) {
            throw new Error(restored.message ?? 'The resumed native context session could not be opened')
          }
          const manual = restored.status === 'manual-required'
          return {
            requestId,
            manifestSha256: input.manifestSha256,
            context: 'inherited',
            start: manual ? 'unknown' : 'started',
            native: { sessionId: input.resume.sessionId, cwd: input.cwd },
            ...(manual
              ? { handoff: { kind: 'manual-required' as const, message: restored.message ?? '请在终端手动恢复会话。', ...(restored.instructions ? { instructions: restored.instructions } : {}) } }
              : { handoff: { message: restored.message ?? '已继承原会话上下文，已在终端直接打开恢复的会话。' } }),
          }
        }
        if (!this.config.launcher) throw new Error('Bound context CLI launcher is unavailable')
        const instance = instances.find(item => item.owner.instanceId === input.plan.owner.instanceId && item.owner.adapterId === input.plan.owner.adapterId && item.owner.environment === input.plan.owner.environment)
        if (!instance) throw new Error('Official Skill instance is unavailable')
        const builtinSkills = await prepareBuiltinSkills(this.config, businessComponentId, this.registry, instance, call)
        const result = await adapter(input.plan, { action: 'context.start', plan: { builtinSkills, contractVersion: 1, cwd: input.cwd, mode: 'new', configuration: input.plan.configuration, invocationContext: JSON.stringify({ requestId, componentId: businessComponentId }), cliCommand: this.config.launcher.commandPath, contextPackage: true as const } }) as {
          status: string
          message?: string
          instructions?: string
          handoff?: { kind?: 'terminal-requested' | 'manual-required'; message?: string; instructions?: string }
          native?: { sessionId?: string; cwd?: string }
        }
        if (result.status !== 'requested') return { requestId, manifestSha256: input.manifestSha256, context: 'failed', start: 'failed' }
        const message = result.handoff?.message ?? result.message
        const instructions = result.handoff?.instructions ?? result.instructions
        const native = result.native && typeof result.native.sessionId === 'string' && result.native.sessionId && typeof result.native.cwd === 'string' && result.native.cwd
          ? { sessionId: result.native.sessionId, cwd: result.native.cwd }
          : undefined
        const handoffKind = result.handoff?.kind
        return { requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'unknown', ...(native ? { native } : {}), ...(message ? { handoff: { ...(handoffKind ? { kind: handoffKind } : {}), message, ...(instructions ? { instructions } : {}) } } : {}) }
      },
      get: async input => {
        const caps = await adapter(input.plan, { action: 'context.capabilities' }) as { nativePreparation?: boolean }
        if (usesNativePreparation(input.plan) && (caps.nativePreparation === true || input.plan.owner.adapterId === 'chrys')) {
          return prepareNative(input, 'reconcile')
        }
        throw new Error('Context result requires explicit CLI binding and read confirmation')
      },
      review: async input => {
        if (input.confirmedNative) {
          const { plan, cwd, confirmedNative: native } = input
          const recheck = async () => { await authorize(plan.projectId ?? plan.sessionShareId ?? plan.businessContextId!, businessComponentId, plan); if (native.cwd !== cwd || await directory(plan, cwd) !== cwd) throw new Error('Original context directory changed') }
          await recheck()
          const persisted = await adapter(plan, { action: 'work.session.directory', sessionId: native.sessionId }) as { sessionId: string; cwd: string }
          if (persisted.sessionId !== native.sessionId || persisted.cwd !== cwd) throw new Error('The confirmed original native context session is unavailable')
          const restored = await this.observedNative('work.session.resume',
            () => adapter(plan, { action: 'work.session.resume', native: { ...native, ...plan.owner } })) as { status: string; message?: string; instructions?: string }
          if (!['resumed', 'already-open', 'manual-required'].includes(restored.status)) throw new Error('The original native context session could not be restored')
          await recheck()
          const manual = restored.status === 'manual-required'
          return {
            requestId: input.requestId,
            manifestSha256: input.manifestSha256,
            context: 'unknown',
            start: 'started',
            native,
            ...(manual
              ? { handoff: { kind: 'manual-required' as const, message: restored.message ?? '请在终端手动恢复会话。', ...(restored.instructions ? { instructions: restored.instructions } : {}) } }
              : { nativeReview: { status: 'opened' as const } }),
          }
        }
        if (usesNativePreparation(input.plan)) return prepareNative(input, 'review')
        throw new Error('Context review requires its owning business')
      },
      verifyNative: async (plan, native, preparation) => { const result = await adapter(plan, { action: preparation ? 'context.verify-preparation-session' : 'context.verify-session', native }) as { verified: boolean }; if (result.verified !== true) throw new Error('Exact native context session is not verified') }
    })
  }
  async call(businessComponentId: string, command: ContextPackageCommand, instances: SessionInstance[], call: CallClientPlugin) {
    let authority: ContextPackageReceipt['authority']
    if ((businessComponentId === 'team-collaboration' || businessComponentId === 'collaboration-workflow')
      && this.config.dispatch && this.config.businessUrl && this.config.device?.nodeId && !this.config.device.pending
      && typeof command?.expectedAuthority?.subject === 'string' && command.expectedAuthority.subject
      && command.expectedAuthority.serviceBinding === new URL(this.config.businessUrl).href) {
      authority = { subject: command.expectedAuthority.subject, serviceBinding: command.expectedAuthority.serviceBinding, deviceId: this.config.device.nodeId }
    } else {
      authority = await this.authority(call)
    }
    return this.packages(businessComponentId, command.requestId, authority, instances, call).call(businessComponentId, command, authority)
  }
  async entry(input: ContextPackageEntry, instances: SessionInstance[], call: CallClientPlugin) {
    const authority = await this.authority(call)
    return this.packages(input.componentId, input.requestId, authority, instances, call).entry(input, authority)
  }
}
