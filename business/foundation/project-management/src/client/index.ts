// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { accountServiceCall, checkedAccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import type {
  DirectoryBindingMatch,
  DirectoryBindingMatchResult,
  DirectoryResolution,
  MemberBindingList,
  ProjectRead,
} from '../contract.js'
import {
  canonicalJson,
  command,
  fail,
  projectLaunchInput,
  type ProjectManagementClientCommand,
  type ProjectManagementServiceCommand,
} from '../shared/validation.js'
import { projectCliInput, projectCliPathResolveInput, projectCliResult, projectCliError, projectCliRejectedInput, projectCliInvocation } from './cli.js'
import { resolveLocalProjectAttribution } from './blueprint-local.js'
import { discoverWorkspace, inspectDirectory } from './repository.js'
import { bindingStore } from './bindings.js'
import { readProjectAiGuide } from './ai-guide.js'
import { checkWorkInvocationAuthority, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default function projectManagement(ctx: Context, config: ClientPluginConfig) {
  const dispatch = async (value: unknown, callPlugin?: CallClientPlugin, preparation = false, invocation?: WorkInvocationContext): Promise<unknown> => {
    if (!callPlugin) throw new Error('client plugin call contract is required')
    const input = command(value), service = accountServiceCall<ProjectManagementServiceCommand>(callPlugin, 'project-management-server')
    return ctx.observe.run(`projects.${input.action}`, { componentId: 'project-management', version, 'business.scope': 'project-management' }, async operation => {
      if (preparation && input.action === 'project.authority') {
        const identity = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
        return { contractVersion: 1, subject: identity.subject }
      }
      if (input.action.startsWith('project.')) {
        if (invocation) {
          const current = await callPlugin('account-access', { action: 'request-identity' })
          const identity = checkWorkInvocationAuthority(invocation, current)
          return callPlugin('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'project-management-server', input })
        }
        if (preparation && input.action === 'project.get') {
          const identity = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
          return callPlugin('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'project-management-server', input: { action: 'project.launch-view', projectId: input.projectId } })
        }
        return service(input as ProjectManagementServiceCommand)
      }
      const local = input as Exclude<ProjectManagementClientCommand, ProjectManagementServiceCommand>
      const verifyLifecycle = (local.action === 'binding.resolve' || local.action === 'binding.verify-snapshot') && local.expectedLifecycleId !== undefined
      const immediateInvokeBound = local.action !== 'binding.match'
        && local.action !== 'binding.member-list'
        && !verifyLifecycle
        && local.action !== 'binding.inventory'
        && local.action !== 'domain.resolve-attribution'
      const identity = local.expectedIdentity && immediateInvokeBound
        ? checkedAccountRequestIdentity(local.expectedIdentity)
        : checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
      const checkIdentity = async () => {
        const current = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
        if (current.subject !== identity.subject || current.serviceBindingId !== identity.serviceBindingId) return fail(409, 'account-request-identity-changed', 'Project directory request identity changed')
      }
      if (local.expectedIdentity && !immediateInvokeBound && (local.expectedIdentity.subject !== identity.subject || local.expectedIdentity.serviceBindingId !== identity.serviceBindingId)) return fail(409, 'account-request-identity-changed', 'Project directory request identity changed')
      if (local.action === 'domain.resolve-attribution') {
        if (invocation) checkWorkInvocationAuthority(invocation, identity)
        const invoke = (request: ProjectManagementServiceCommand) => callPlugin('account-access', {
          action: 'invoke-bound',
          expectedIdentity: identity,
          componentId: 'project-management-server',
          input: request,
        })
        const result = await resolveLocalProjectAttribution({
          cwd: local.cwd,
          ...(local.explicitProjectId ? { explicitProjectId: local.explicitProjectId } : {}),
          ...(local.explicitDomainKey ? { explicitDomainKey: local.explicitDomainKey } : {}),
          matchBindings: async targetCwd => {
            if (!config.businessUrl || !config.dataDir) {
              return {
                contractVersion: 1 as const,
                subject: identity.subject,
                businessUrl: '',
                serviceBindingId: identity.serviceBindingId,
                cwd: targetCwd,
                resolution: 'none' as const,
                matches: [],
              }
            }
            const matched = await dispatch(
              { action: 'binding.match', cwd: targetCwd, expectedIdentity: identity },
              callPlugin,
            ) as DirectoryBindingMatchResult | { valid: false; reason?: string; diagnostic?: string }
            if (!matched) {
              throw new Error('Invalid binding.match response')
            }
            if ('valid' in matched) {
              if (matched.reason === 'directory-missing') {
                return {
                  contractVersion: 1 as const,
                  subject: identity.subject,
                  businessUrl: new URL(config.businessUrl).href,
                  serviceBindingId: identity.serviceBindingId,
                  cwd: targetCwd,
                  resolution: 'none' as const,
                  matches: [],
                }
              }
              return fail(
                422,
                matched.reason ?? 'invalid-directory',
                matched.diagnostic ?? '工作目录不可访问或不是有效目录',
              )
            }
            return matched
          },
          listProjects: async () => {
            const listed = await invoke({ action: 'project.list' }) as { contractVersion?: unknown; projects?: unknown }
            if (listed?.contractVersion !== 1 || !Array.isArray(listed.projects)) {
              throw new Error('Invalid project list response')
            }
            return listed.projects as ProjectRead[]
          },
        })
        await checkIdentity()
        operation.event('project.domain.attribution', {
          matched: result.matched,
          source: result.attributionSource,
        })
        return result
      }
      if (local.action === 'workspace.inspect' || local.action === 'workspace.create' || local.action === 'workspace.reconcile') {
        const invoke = (request: ProjectManagementServiceCommand) => callPlugin('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'project-management-server', input: request })
        const writeId = local.action !== 'workspace.inspect' ? createHash('sha256').update(canonicalJson({ ...local, action: 'workspace.create' })).digest('hex') : undefined
        const scope = await invoke({ action: 'project.creation-check', teamId: local.teamId, ...(writeId ? { operationId: writeId } : {}) }) as { subject: string; teamId: string; committed: boolean }
        if (scope?.subject !== identity.subject || scope.teamId !== local.teamId || typeof scope.committed !== 'boolean') throw new Error('Invalid creation authority')
        const inspect = async () => {
          const scan = await discoverWorkspace(local.root)
          const fingerprint = createHash('sha256').update(canonicalJson([identity, local.teamId, scan.fingerprint])).digest('hex')
          return { ...scan, fingerprint }
        }
        if (local.action === 'workspace.inspect') {
          const scan = await inspect()
          await checkIdentity()
          return scan
        }
        if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', '本机目录存储不可用')
        if (local.action === 'workspace.reconcile') {
          if (!scope.committed) return fail(409, 'workspace-unconfirmed', '未查到原创建回执，请显式重试原写入')
          const current = await dispatch({ action: 'binding.resolve', projectId: local.operationId, expectedIdentity: identity }, callPlugin) as { valid?: boolean; subject?: string; root?: string }
          if (current?.valid !== true || current.subject !== identity.subject || !current.root) return fail(409, 'binding-unconfirmed', '原项目尚无可用的默认目录，请先进入项目设置本机目录')
          return { state: 'succeeded', projectId: local.operationId, root: current.root }
        }
        if (!scope.committed) {
          let scan
          try { scan = await inspect() }
          catch (cause) { return { state: 'workspace-review-required', diagnostic: cause instanceof Error ? cause.message : '目录识别失败，请重新识别' } }
          if (scan.root !== local.canonicalRoot || scan.fingerprint !== local.fingerprint || (local.definition.repositories ?? []).some(r => !scan.repositories.some(candidate => r.repositoryId === candidate.repositoryId && r.identity === candidate.identity && r.remoteUrl === candidate.remoteUrl && !r.external))) return { state: 'workspace-review-required', diagnostic: '目录或仓库已变化，请重新识别并确认' }
        }
        const projectId = local.operationId
        const created = await invoke({ action: 'project.create', projectId, operationId: writeId!, teamId: local.teamId, definition: local.definition }) as ProjectRead
        if (created?.contractVersion !== 1 || created.subject !== identity.subject || created.project?.projectId !== projectId || created.project.teamId !== local.teamId) throw new Error('项目创建结果未知，请核对原操作')
        try {
          const result = await dispatch({ action: 'binding.set', projectId, bindingId: 'default', operationId: local.operationId, expectedRevision: 0, expectedSelectionRevision: 0, root: local.canonicalRoot, requireCanonical: true, expectedIdentity: identity }, callPlugin) as { root?: string; revision?: number; diagnostic?: string }
          if (result?.root !== local.canonicalRoot || result.revision !== 1) throw new Error(result?.diagnostic ?? '目录绑定未确认')
        } catch (cause) {
          throw new Error('项目已创建，本机目录绑定未确认。请重试原操作；也可在该项目设置本机目录后回到此表单确认当前默认目录：' + (cause instanceof Error ? cause.message : String(cause)))
        }
        return created
      }
      if (local.action === 'binding.inventory') {
        if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', 'business URL and local storage are required')
        const authority = new URL(config.businessUrl).href
        const result = await bindingStore(config.dataDir, authority, identity.subject).inventory()
        await checkIdentity()
        return { contractVersion: 1, subject: identity.subject, serviceBindingId: identity.serviceBindingId, businessUrl: authority, ...result }
      }
      const visibleProjects = async () => {
        const listed = await callPlugin('account-access', {
          action: 'invoke-bound',
          expectedIdentity: identity,
          componentId: 'project-management-server',
          input: { action: 'project.list' },
        }) as { contractVersion?: unknown; projects?: unknown }
        if (listed?.contractVersion !== 1 || !Array.isArray(listed.projects)) throw new Error('Invalid project list response')
        const visible = new Map<string, ProjectRead>()
        for (const raw of listed.projects) {
          const record = raw as ProjectRead
          if (record?.contractVersion !== 1 || record.subject !== identity.subject || !record.project?.projectId || record.permissions?.read !== true) {
            throw new Error('Invalid project list entry')
          }
          if (local.action === 'binding.member-list' && (typeof record.project.projectId !== 'string' || visible.has(record.project.projectId)
            || typeof record.project.name !== 'string' || !record.project.name.trim() || (record.access !== 'member' && record.access !== 'public'))) {
            throw new Error('Invalid project membership response')
          }
          visible.set(record.project.projectId, record)
        }
        return visible
      }
      if (local.action === 'binding.member-list') {
        if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', 'business URL and local storage are required')
        const store = bindingStore(config.dataDir, new URL(config.businessUrl).href, identity.subject)
        const bindings = await store.memberList(local.bindings, async () => {
          const visible = await visibleProjects()
          await checkIdentity()
          const members = new Map<string, string>()
          for (const [projectId, record] of visible) {
            if (record.access === 'member') members.set(projectId, record.project.name)
          }
          return members
        })
        await checkIdentity()
        return { contractVersion: 1, subject: identity.subject, serviceBindingId: identity.serviceBindingId, bindings } satisfies MemberBindingList
      }
      if (local.action === 'binding.match') {
        if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', 'business URL and local storage are required')
        const authority = new URL(config.businessUrl).href
        const localMatch = await bindingStore(config.dataDir, authority, identity.subject).match(local.cwd)
        if (!localMatch.valid) return localMatch
        const visible = await visibleProjects()
        const rank = { exact: 0, ancestor: 1, worktree: 2 }
        const byProject = new Map<string, DirectoryBindingMatch>()
        const better = (next: DirectoryBindingMatch, current: DirectoryBindingMatch) => {
          if (next.matchKind !== current.matchKind) return rank[next.matchKind] < rank[current.matchKind]
          if (next.selected !== current.selected) return next.selected
          if (next.binding.root.length !== current.binding.root.length) return next.binding.root.length > current.binding.root.length
          return next.binding.bindingId.localeCompare(current.binding.bindingId) < 0
        }
        for (const candidate of localMatch.candidates) {
          const readRecord = visible.get(candidate.binding.projectId)
          if (!readRecord) continue
          const entry: DirectoryBindingMatch = {
            matchKind: candidate.matchKind,
            binding: candidate.binding,
            selected: candidate.selected,
            project: {
              projectId: readRecord.project.projectId,
              teamId: readRecord.project.teamId,
              name: readRecord.project.name,
              visibility: readRecord.project.visibility,
              revision: readRecord.project.revision,
            },
            permissions: readRecord.permissions,
          }
          const existing = byProject.get(entry.project.projectId)
          if (!existing || better(entry, existing)) byProject.set(entry.project.projectId, entry)
        }
        const matches = [...byProject.values()].sort((a, b) =>
          (rank[a.matchKind] - rank[b.matchKind])
          || (a.selected === b.selected ? 0 : a.selected ? -1 : 1)
          || a.project.name.localeCompare(b.project.name)
          || a.project.projectId.localeCompare(b.project.projectId))
        const resolution: DirectoryBindingMatchResult['resolution'] = matches.length === 0 ? 'none' : matches.length === 1 ? 'unique' : 'ambiguous'
        await checkIdentity()
        operation.event('project.binding.match', { resolution, matches: matches.length })
        return {
          contractVersion: 1,
          subject: identity.subject,
          businessUrl: authority,
          serviceBindingId: identity.serviceBindingId,
          cwd: localMatch.cwd,
          resolution,
          matches,
        } satisfies DirectoryBindingMatchResult
      }
      const view = await callPlugin('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'project-management-server', input: { action: 'project.launch-view', projectId: local.projectId } }) as ProjectRead
      if (view?.subject !== identity.subject || view?.contractVersion !== 1 || view.project?.projectId !== local.projectId || !view.permissions?.read) throw new Error('Invalid project service response')
      if (verifyLifecycle) {
        if (view.access === 'public') return fail(403, 'project-context-forbidden', '项目目录仅项目成员可见')
        if (view.access !== 'member' || view.permissions.read !== true) throw new Error('Invalid project membership response')
        await checkIdentity()
      }
      if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', 'business URL and local storage are required')
      const authority = new URL(config.businessUrl).href
      if (local.action === 'ai-guide.read') {
        if (view.access !== 'member') return fail(403, 'project-context-forbidden', 'AI 指南仅项目成员可见')
        const store = bindingStore(config.dataDir, authority, identity.subject)
        const selected = await store.call({ action: 'binding.selected', projectId: local.projectId }, view.project) as DirectoryResolution
        if (!selected.valid) {
          if (selected.reason !== 'binding-missing' || local.path) return fail(400, selected.reason, selected.diagnostic)
          await checkIdentity()
          return { directory: '', hasRules: false, skills: [] }
        }
        const guide = await readProjectAiGuide(selected.root, config.resources, local.path, local.fileId)
        await checkIdentity()
        return guide
      }
      const bindingCommand = { ...local }
      if ('operationId' in bindingCommand) delete bindingCommand.expectedIdentity
      const result = await bindingStore(config.dataDir, authority, view.subject).call(bindingCommand, view.project)
      const skipTailIdentityCheck = local.action === 'binding.selected'
        || (preparation && !verifyLifecycle && (local.action === 'binding.resolve' || local.action === 'binding.verify-snapshot'))
      if (!skipTailIdentityCheck) await checkIdentity()
      operation.event('project.binding.result', { 'project.id': local.projectId, action: local.action })
      return local.action === 'binding.selected' ? { ...(result as object), subject: view.subject, project: view.project } : result
    })
  }
  const resolveBindingByPath = async (localPath: string, callPlugin?: CallClientPlugin): Promise<unknown> => {
    if (!callPlugin) throw new Error('client plugin call contract is required')
    return ctx.observe.run('projects.binding.resolve.by-path', { componentId: 'project-management', version, 'business.scope': 'project-management' }, async operation => {
      const identity = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
      const checkIdentity = async () => {
        const current = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
        if (current.subject !== identity.subject || current.serviceBindingId !== identity.serviceBindingId) return fail(409, 'account-request-identity-changed', 'Project directory request identity changed')
      }
      if (!config.businessUrl || !config.dataDir) return fail(503, 'client-configuration-missing', 'business URL and local storage are required')
      const inspected = await inspectDirectory(localPath)
      if (!inspected.valid) return inspected
      const authority = new URL(config.businessUrl).href
      const matches = await bindingStore(config.dataDir, authority, identity.subject).findByPath(inspected.root)
      if (!matches.length) {
        return {
          contractVersion: 1,
          valid: false,
          reason: 'binding-missing',
          diagnostic: 'No local project directory binding matches this path. Use `business projects list --json` to find visible projects or configure a local directory binding in Teams.',
        }
      }
      const bestDepth = matches[0]!.depth
      const bestTier = matches.filter(item => item.depth === bestDepth || item.matchKind === 'worktree')
      const byProject = new Map<string, (typeof bestTier)[number]>()
      for (const item of bestTier) {
        if (!byProject.has(item.binding.projectId)) byProject.set(item.binding.projectId, item)
      }
      let chosen: (typeof bestTier)[number]
      let view: ProjectRead
      if (byProject.size > 1) {
        await checkIdentity()
        const visible: Array<{ item: (typeof bestTier)[number]; view: ProjectRead }> = []
        let firstVisibilityError: unknown
        for (const projectId of [...byProject.keys()].sort()) {
          const item = byProject.get(projectId)!
          try {
            const candidateView = await callPlugin('account-access', {
              action: 'invoke-bound',
              expectedIdentity: identity,
              componentId: 'project-management-server',
              input: { action: 'project.launch-view', projectId },
            }) as ProjectRead
            if (candidateView?.subject !== identity.subject || candidateView?.contractVersion !== 1 || candidateView.project?.projectId !== projectId || !candidateView.permissions?.read) {
              throw new Error('Invalid project service response')
            }
            visible.push({ item, view: candidateView })
          } catch (error) {
            const status = (error as { status?: unknown })?.status
            if (status === 403 || status === 404) {
              firstVisibilityError ??= error
              continue
            }
            throw error
          }
        }
        if (visible.length === 0) throw firstVisibilityError!
        if (visible.length > 1) {
          const candidates = visible
            .map(({ view: candidate }) => `"${candidate.project.name}" (${candidate.project.projectId})`)
            .join(', ')
          return fail(
            400,
            'invalid-input',
            `Multiple bound projects match this path: ${candidates}. Specify --project <projectId> explicitly or use \`business projects binding match --path . --json\` for structured candidates.`,
          )
        }
        chosen = visible[0]!.item
        view = visible[0]!.view
      } else {
        chosen = [...byProject.values()][0]!
        await checkIdentity()
        view = await callPlugin('account-access', {
          action: 'invoke-bound',
          expectedIdentity: identity,
          componentId: 'project-management-server',
          input: { action: 'project.launch-view', projectId: chosen.binding.projectId },
        }) as ProjectRead
        if (view?.subject !== identity.subject || view?.contractVersion !== 1 || view.project?.projectId !== chosen.binding.projectId || !view.permissions?.read) {
          throw new Error('Invalid project service response')
        }
      }
      const verified = await inspectDirectory(chosen.binding.root, chosen.binding)
      if (!verified.valid) return verified
      if (verified.root !== chosen.binding.root) {
        return { contractVersion: 1, valid: false, reason: 'directory-root-changed', diagnostic: 'Configured directory now resolves to another real path', binding: chosen.binding }
      }
      await checkIdentity()
      operation.event('project.binding.result', { 'project.id': view.project.projectId, action: 'binding.resolve.by-path' })
      return {
        contractVersion: 1,
        valid: true,
        subject: view.subject,
        root: verified.root,
        matchedPath: inspected.root,
        binding: verified.binding,
        project: {
          projectId: view.project.projectId,
          teamId: view.project.teamId,
          name: view.project.name,
          revision: view.project.revision,
        },
      }
    })
  }
  ctx.provide('project-management', {
    version, health: () => true,
    async call(value: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller) {
      if (value && typeof value === 'object' && !Array.isArray(value) && 'action' in value && typeof value.action === 'string' && value.action.startsWith('launch.')) {
        if (caller?.componentId !== 'agent-execution') return fail(403, 'preparation-caller-denied', 'Project launch preparation requires the host-resolved agent-execution caller')
        return dispatch(projectLaunchInput(value), callPlugin, true)
      }
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'values')) {
        let pathResolve: { path: string } | undefined
        try { pathResolve = projectCliPathResolveInput(value) } catch (error) { return projectCliRejectedInput(error) }
        if (pathResolve) {
          try { return projectCliResult(await resolveBindingByPath(pathResolve.path, callPlugin)) } catch (error) { return projectCliError(error) }
        }
        let expectedIdentity: ReturnType<typeof checkedAccountRequestIdentity> | undefined
        if (['workspace.inspect', 'workspace.create', 'workspace.reconcile'].includes(String((value as { action?: unknown }).action))) {
          if (!callPlugin) return projectCliError(new Error('client plugin call contract is required'))
          try { expectedIdentity = checkedAccountRequestIdentity(await callPlugin('account-access', { action: 'request-identity' })) } catch (error) { return projectCliError(error) }
        }
        let input: unknown
        try { input = projectCliInput(value, expectedIdentity) } catch (error) { return projectCliRejectedInput(error) }
        try { return projectCliResult(await dispatch(input, callPlugin, false, projectCliInvocation(value))) } catch (error) { return projectCliError(error) }
      }
      return dispatch(value, callPlugin)
    },
  })
}
