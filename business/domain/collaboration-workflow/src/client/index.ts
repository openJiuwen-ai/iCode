// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowConfigurationAssistant } from './assistant.js'
import { layerize, placeLayers } from '@icode-teams/internal-collab-ui/workflow-layout'
import { checkBusinessInvocationAuthority, isConfigurationInvocation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { Context } from '@deepseek-ai/cordis'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import { workflowAuthoringClient } from './authoring.js'
import type { ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedCommand, type WorkflowClientCommand } from '../contract.js'
import { checkedSharedTemplateCommand } from '../../contracts/shared-templates.js'
import { executeWorkflowCli } from './cli.js'
import { editDefinition, validatePinnedSource, validateSource } from '../shared/validate.js'
declare const BUNDLE_VERSION: string
declare const BUNDLE_ORCHESTRATION_GUIDANCE: { id: string; componentId: string }
export const version = BUNDLE_VERSION
async function readText(path: string, limit: number): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('absolute source path is required')
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('source path must be a regular file')
    const bytes = Buffer.alloc(limit + 1)
    let size = 0
    while (size < bytes.length) { const chunk = await file.read(bytes, size, bytes.length - size, size); if (!chunk.bytesRead) break; size += chunk.bytesRead }
    if (size > limit) throw new Error(`file exceeds ${limit} byte limit`)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
  } finally { await file.close() }
}
export default function collaborationWorkflow(ctx: Context, config?: ClientPluginConfig) {
  const assistant = config ? workflowConfigurationAssistant(config) : undefined
  if (assistant) ctx.effect(() => () => assistant.sessions.dispose())
  const load = async (path: string) => { const source = await readText(path, 1048576); return { source, validation: validateSource(source) } }
  const dispatch = async (value: unknown, call?: CallClientPlugin, request?: ClientPluginRequestContext): Promise<unknown> => {
    const action = value && typeof value === 'object' ? (value as { action?: unknown }).action : undefined
    if (typeof action === 'string' && (action.startsWith('authoring.') || action === 'draft.save' || action.startsWith('shared.authoring.') || action === 'shared.draft.save' || action === 'work.authorize')) {
      if (!call || !config) throw new Error('Workflow authoring requires configured managed dependencies')
      return workflowAuthoringClient(value, call, config, BUNDLE_ORCHESTRATION_GUIDANCE, request?.expectedIdentity)
    }
    if (action === 'source.load') return load((value as { path: string }).path)
    if (action === 'definition.layout') {
      const command = value as Extract<WorkflowClientCommand, { action: 'definition.layout' }>
      const validation = 'manifest' in command ? validatePinnedSource(command.source, command.manifest!) : validateSource(command.source)
      if (!validation.valid) return { validation }
      const manifest = validation.manifest
      const layout = placeLayers(layerize(manifest.nodes.map(n => n.id), manifest.edges.filter(e => e.kind === 'dependency' || e.kind === 'conditional').map(e => ({ src: e.from, dst: e.to })), undefined), () => ({ width: 168, height: 56 }))
      return { validation, diagram: { positions: Object.fromEntries(layout.positions), width: layout.width, height: layout.height } }
    }
    if (typeof action === 'string' && action.startsWith('shared.template.')) {
      const command = checkedSharedTemplateCommand(value)
      if (!call) throw new Error('account-access dependency is required')
      const expectedIdentity = checkedClientRequestIdentity(request?.expectedIdentity ?? await call('account-access', { action: 'request-identity' }))
      return call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity, input: command })
    }
    const command = checkedCommand(value)
    if (command.action === 'definition.validate') return validateSource(command.source, command.manifest)
    if (command.action === 'definition.edit') return editDefinition(command.baseRevision, command.before, command.source)
    if (!call) throw new Error('account-access dependency is required')
    const expectedIdentity = checkedClientRequestIdentity(request?.expectedIdentity ?? await call('account-access', { action: 'request-identity' }))
    return call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity, input: command })
  }
  ctx.provide('collaboration-workflow', {
    version, health: () => true,
    async call(value: unknown, call?: CallClientPlugin, _caller?: ClientPluginCaller, request?: ClientPluginRequestContext) {
      const action = value && typeof value === 'object' ? (value as { action?: unknown }).action : undefined
      return ctx.observe.run(`collaboration-workflow.${typeof action === 'string' ? action : 'invalid'}`, { componentId: 'collaboration-workflow', version, 'business.scope': 'collaboration-workflow' }, async operation => {
        let result: unknown
        if (typeof action === 'string' && (action.startsWith('assistant.session.') || action === 'assistant.cli.scope' || ['context.authorize', 'context.directory.resolve', 'context.material.read'].includes(action))) {
          if (!assistant || !call) throw new Error('Configuration assistant dependencies are unavailable')
          if (['context.authorize', 'context.directory.resolve', 'context.material.read', 'assistant.session.get'].includes(action)) {
            let callFrameIdentity: Promise<unknown> | undefined
            const scopedCall: CallClientPlugin = (target, input) => {
              if (target === 'account-access' && input && typeof input === 'object' && (input as { action?: unknown }).action === 'request-identity') {
                return (callFrameIdentity ??= call(target, input))
              }
              return call(target, input)
            }
            return assistant.sessions.handle(value, scopedCall)
          }
          return assistant.sessions.handle(value, call)
        }
        if (action === 'assistant.configuration.draft.get') {
          const input = value as { target: Record<string, unknown>; requestId: string }
          if (!assistant || !call || Object.keys(input).sort().join(',') !== 'action,requestId,target') throw new Error('Invalid original configuration draft locator')
          return assistant.draft(input.target, input.requestId, call)
        }
        if (typeof action === 'string' && action.startsWith('cli.')) {
          if (Object.keys(value as object).sort().join(',') !== 'action,values') return { status: 'rejected', error: { code: 'invalid-input', message: 'CLI request requires exactly action and values' } }
          result = await executeWorkflowCli(action, (value as { values: unknown }).values, { source: load, json: async path => JSON.parse(await readText(path, 2097152)), call: async (command, context, commandId) => {
            if (!context) return dispatch(command, call, request)
            if (!call) throw new Error('account-access dependency is required')
            const expectedIdentity = checkBusinessInvocationAuthority(context, request?.expectedIdentity ?? await call('account-access', { action: 'request-identity' }))
            if (isConfigurationInvocation(context) && (command.action.startsWith('configuration.') || ['shared-templates', 'shared-template-read', 'shared-template-publish', 'templates', 'template-read', 'standard-read', 'trial-snapshot-create', 'trial-snapshot-read', 'proposal-submit', 'proposal-list', 'proposal-read', 'operation'].includes(commandId ?? ''))) {
              if (!assistant || context.componentId !== 'collaboration-workflow' || !commandId) throw new Error('Original template configuration Owner is unavailable')
              return assistant.execute(commandId, command as unknown as Record<string, unknown>, context, call)
            }
            return dispatch(command, call, { ...request, expectedIdentity })
          } })
        } else result = await dispatch(value, call, request)
        operation.result({ outcome: 'returned', action: typeof action === 'string' ? action : 'invalid' })
        return result
      })
    },
  })
}
