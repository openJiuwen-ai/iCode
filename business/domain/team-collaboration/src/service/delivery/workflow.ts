// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { EditResult, PublishedTemplate, ValidationResult, WorkflowManifest } from '../../../../collaboration-workflow/contracts/contract.js'
import type { DeliveryTask, PublishedReference, TaskWorkflowSnapshot } from '../../../contracts/contract.js'
import type { ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import { digestOf } from './model.js'
import { fail } from '../store.js'

function snapshot(manifest: WorkflowManifest, source: string, publication: PublishedReference, previous?: DeliveryTask): TaskWorkflowSnapshot {
  return {
    revision: previous ? previous.workflow.revision + 1 : 1, publication, digest: manifest.manifestSha256,
    source: { language: manifest.source.language, text: source, digest: manifest.source.sha256 }, providerDocument: structuredClone(manifest),
    nodes: manifest.nodes.map(node => {
      const standard = manifest.standards.find(item => item.id === node.standard.id && item.version === node.standard.version) ?? fail(502, 'workflow node has no fixed standard')
      const digest = digestOf(standard)
      const old = previous?.workflow.nodes.find(item => item.nodeId === node.id)
      const specification: PublishedReference = old?.specification.digest === digest ? old.specification : previous
        ? { provider: 'team-collaboration', kind: 'task-node-standard', id: `${previous.taskId}:${node.id}`, version: String(previous.workflow.revision + 1), digest }
        : { provider: 'collaboration-workflow', kind: 'node-standard', id: `${publication.id}:${standard.id}`, version: standard.version, digest }
      return {
        nodeId: node.id, title: node.title, purpose: standard.purpose, specification, join: node.join,
        inputBindings: Object.entries(node.inputs).map(([name, binding]) => ({ name, required: standard.inputs[name]?.required === true, kind: binding.kind, field: binding.kind === 'task' ? binding.field : binding.kind === 'node' ? binding.output : name, ...(binding.kind==='resource'?{resource:{resourceId:binding.resourceId,version:binding.version,digest:binding.digest},resourceType:{provider:'team-collaboration',kind:'resource-type',...binding.type},sectionIds:binding.sections}:{}), ...(binding.kind === 'node' ? { nodeId: binding.nodeId } : {}) })),
        outputResources: Object.fromEntries(Object.entries(standard.outputs).filter(([,field])=>field.resourceType).map(([name,field])=>[name,{type:{provider:'team-collaboration',kind:'resource-type',...field.resourceType!},required:field.required}])),
        inputDescriptions: Object.fromEntries(Object.entries(standard.inputs).map(([name, field]) => [name, field.description])),
        outputDescriptions: Object.fromEntries(Object.entries(standard.outputs).map(([name, field]) => [name, field.description])),
        configuration: structuredClone(node.configuration), guidance: [...standard.guidance],
        completionCriteria: [...standard.completion], confirmationCriteria: [...standard.confirmation],
        requiredInputIds: [], requiredOutputFields: Object.entries(standard.outputs).filter(([, field]) => field.required && !field.resourceType).map(([name]) => name),
        outputFields: Object.fromEntries(Object.entries(standard.outputs).filter(([,field])=>!field.resourceType).map(([name, field]) => [name, field.type])), instructions: [...standard.guidance, ...standard.completion, ...standard.confirmation],
      }
    }),
    edges: manifest.edges.map(edge => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind, ...(edge.label === undefined ? {} : { label: edge.label }), ...(edge.condition ? { condition: structuredClone(edge.condition) } : {}) })),
  }
}
export function deliveryWorkflowProvider(call: CallBusinessPlugin, readProject: (projectId: string) => Promise<ProjectRead>) {
  const workflow = async (projectId: string, publication: PublishedReference): Promise<TaskWorkflowSnapshot> => {
    if (publication.provider !== 'collaboration-workflow' || publication.kind !== 'template') fail(400, 'a collaboration-workflow template publication is required')
    const project = (await readProject(projectId)).project
    const published = await call('collaboration-workflow-server', { action: 'template.read', teamId: project.teamId, template: { id: publication.id, version: publication.version } }) as PublishedTemplate
    if (published?.contractVersion !== 1 || published.teamId !== project.teamId || published.template?.id !== publication.id || published.template.version !== publication.version
      || published.manifest?.manifestSha256 !== publication.digest || typeof published.source !== 'string') fail(409, 'workflow publication does not match requested fixed identity')
    const validation = await call('collaboration-workflow-server', { action: 'definition.validate', source: published.source, manifest: published.manifest }) as ValidationResult
    if (validation?.valid !== true || validation.manifest.manifestSha256 !== publication.digest) fail(502, 'published workflow definition could not be verified')
    return snapshot(validation.manifest, published.source, publication)
  }
  const editWorkflow = async (projectId: string, task: DeliveryTask, source: string): Promise<TaskWorkflowSnapshot> => {
    await readProject(projectId)
    if (!task.workflow.providerDocument) fail(409, 'task has no provider definition to edit')
    const edited = await call('collaboration-workflow-server', { action: 'definition.edit', baseRevision: task.workflow.revision, before: task.workflow.providerDocument, source }) as EditResult
    if (edited?.contractVersion !== 1 || edited.baseRevision !== task.workflow.revision || !edited.validation) fail(502, 'invalid workflow edit result')
    if (!edited.validation.valid) throw Object.assign(new Error('workflow edit is invalid'), { status: 422, diagnostics: edited.validation.diagnostics })
    return snapshot(edited.validation.manifest, source, task.workflow.publication, task)
  }
  return { workflow, editWorkflow }
}
