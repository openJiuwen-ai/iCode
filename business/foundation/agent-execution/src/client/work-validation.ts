// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedBusinessCliCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { WorkLaunchCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

const object = (v: unknown): Record<string, any> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid work object'); return v as Record<string, any> }
const fields = (v: Record<string, any>, required: string[], optional: string[] = []) => {
  if (required.some(key => !Object.hasOwn(v, key)) || Object.keys(v).some(key => !required.includes(key) && !optional.includes(key))) throw new Error('Invalid work fields')
}
const text = (v: unknown) => { if (typeof v !== 'string' || !v.trim() || v.length > 32_000 || v.includes('\0')) throw new Error('Invalid work text') }
const list = (v: unknown): any[] => { if (!Array.isArray(v) || v.length > 128) throw new Error('Invalid work list'); return v }
const digest = (v: unknown) => { if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) throw new Error('Invalid work digest') }
const reference = (v: unknown) => {
  const ref = object(v); fields(ref, ['componentId', 'kind', 'id', 'revision'], ['sha256']); text(ref.componentId); text(ref.kind); text(ref.id); if (ref.sha256 !== undefined) digest(ref.sha256)
  const revision = object(ref.revision); fields(revision, ['kind', 'value'])
  if (!['object-revision', 'published-version'].includes(revision.kind) || typeof revision.value !== 'string' && !Number.isSafeInteger(revision.value)) throw new Error('Invalid work reference revision')
}
const commandRef = (v: unknown) => {
  const ref = object(v); fields(ref, ['componentId', 'commandId', 'values']); text(ref.componentId); text(ref.commandId)
  for (const item of Object.values(object(ref.values))) if (!['string', 'boolean', 'number'].includes(typeof item) || typeof item === 'number' && !Number.isSafeInteger(item)) throw new Error('Invalid business command values')
}
export function checkedWorkCommand(input: unknown): WorkLaunchCommand {
  const command = object(input)
  const authority = object(command.expectedAuthority); fields(authority, ['subject', 'serviceBinding']); text(authority.subject); text(authority.serviceBinding)
  if (new URL(authority.serviceBinding).href !== authority.serviceBinding) throw new Error('Work service binding must be canonical')
  if (command.action === 'work.prepare') {
    fields(command, ['action', 'expectedAuthority', 'intent', 'context'])
    const intent = object(command.intent)
    fields(intent, ['contractVersion', 'requestId', 'projectId', 'business', 'directory', 'owner', 'configuration', 'mode'], ['supplement'])
    if (intent.contractVersion !== 1) throw new Error('Unsupported work contract')
    text(intent.requestId); text(intent.projectId)
    if (intent.supplement !== undefined) text(intent.supplement)
    const business = object(intent.business); fields(business, ['componentId', 'objects', 'purpose']); text(business.componentId); text(business.purpose)
    for (const item of list(business.objects)) { fields(object(item), ['type', 'id']); text(item.type); text(item.id) }
    const directory = object(intent.directory); fields(directory, ['bindingId', 'expectedRevision']); text(directory.bindingId)
    if (!Number.isSafeInteger(directory.expectedRevision) || directory.expectedRevision < 1) throw new Error('Invalid directory binding revision')
    const owner = object(intent.owner); fields(owner, ['adapterId', 'instanceId', 'environment']); text(owner.adapterId); text(owner.instanceId)
    if (owner.environment !== 'local') throw new Error('Unsupported work environment')
    const config = object(intent.configuration); fields(config, [], ['role', 'model']); for (const value of Object.values(config)) text(value)
    const mode = object(intent.mode)
    if (mode.kind === 'new') fields(mode, ['kind'])
    else if (mode.kind === 'continue') { fields(mode, ['kind', 'receiptId', 'associationId']); text(mode.receiptId); text(mode.associationId) }
    else throw new Error('Invalid work mode')
    const context = object(command.context); fields(context, ['summary', 'sources', 'basis', 'guidance', 'reads', 'returns', 'skills'], ['details', 'cliCapability']); text(context.summary)
    if (context.cliCapability !== undefined && !checkedBusinessCliCapability(context.cliCapability).capability.startsWith(`${business.componentId}.`)) throw new Error('Business CLI capability belongs to another Owner')
    if (context.details !== undefined) text(context.details)
    for (const name of ['sources', 'basis']) for (const ref of list(context[name])) reference(ref)
    for (const raw of list(context.guidance)) {
      const ref = object(raw)
      if (typeof ref.componentId === 'string' && ref.componentId.startsWith('skill-')) {
        fields(ref, ['componentId', 'kind', 'id']); text(ref.kind); text(ref.id)
        if (ref.componentId !== `skill-${ref.id}`) throw new Error('Invalid official guidance identity')
      } else reference(ref)
    }
    for (const name of ['reads', 'returns']) for (const ref of list(context[name])) commandRef(ref)
    for (const raw of list(context.skills)) {
      const skill = object(raw)
      if (skill.source === 'shared') fields(skill, ['source', 'resourceId', 'version', 'sha256', 'required', 'requestedBy'], ['name'])
      else if (skill.source === 'repository') fields(skill, ['source', 'repositoryId', 'relativePath', 'sha256', 'required', 'requestedBy'], ['name'])
      else throw new Error('Invalid work Skill scope')
      for (const name of skill.source === 'shared' ? ['resourceId', 'version'] : ['repositoryId', 'relativePath']) text(skill[name])
      if (skill.name !== undefined) text(skill.name)
      digest(skill.sha256); reference(skill.requestedBy)
      if (typeof skill.required !== 'boolean') throw new Error('Invalid work Skill requirement')
    }
  } else if (command.action === 'work.association') {
    fields(command, ['action', 'expectedAuthority', 'requestId', 'association']); text(command.requestId)
    const association = object(command.association); fields(association, ['status'], ['id'])
    if (!['not-recorded', 'saved', 'failed'].includes(association.status)) throw new Error('Invalid work association status')
    if (association.id !== undefined || association.status === 'saved') text(association.id)
  } else if (['work.get', 'work.start', 'work.reconcile', 'work.abandon'].includes(command.action)) { fields(command, ['action', 'expectedAuthority', 'requestId'], command.action === 'work.reconcile' ? ['review'] : []); text(command.requestId); if (command.review !== undefined && command.review !== true) throw new Error('Invalid explicit native review request') }
  else throw new Error('Unknown work action')
  if (Buffer.byteLength(JSON.stringify(command)) > 128_000) throw new Error('Work request exceeds the context limit')
  return structuredClone(command) as WorkLaunchCommand
}
