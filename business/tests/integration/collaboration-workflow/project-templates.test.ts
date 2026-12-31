// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { seedLegacyWorkflow } from '../../support/configuration/legacy-workflow-fixture.js'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { caseTest, checkpoint, flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool } from '../../../../framework/service/business-host/src/database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { ddl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import { initialTaskTemplates, initialTaskTemplateVersions } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { builtinTemplate } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { SharedTemplateStore } from '../../../domain/collaboration-workflow/src/service/shared-templates.js'
import { canonical } from '../../../domain/collaboration-workflow/src/shared/source.js'
import { validateSource, validatePinnedSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { canonicalWorkflowField, copyBuiltinWorkflow, definitionOf, newWorkflow, trialCreateInput, workflowDefinition, workflowExperience, workflowSource } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import type { SharedAuthoringCommand, SharedWorkflowAuthoring } from '../../../domain/collaboration-workflow/contracts/authoring.js'
import type { WorkflowAuthoring, WorkflowAuthoringCommand } from '../../../domain/collaboration-workflow/contracts/authoring.js'
import type { PublishedTemplate, WorkflowCommand } from '../../../domain/collaboration-workflow/contracts/contract.js'
import { checkedProjectTemplateDirectory } from '../../../domain/collaboration-workflow/contracts/project-directory.js'
import { currentTemplateSummaries, type SharedTemplateCommand } from '../../../domain/collaboration-workflow/contracts/shared-templates.js'

caseTest('template directory groups by identity and current revision without discarding fixed versions', { category:'unit', reason:'Exercises non-semver publication order, duplicate names and missing current revisions in the presentation contract.' }, () => {
  const entries=[{template:{id:'one',version:'9.0.0'},revision:1,seriesRevision:2,title:'同名'},{template:{id:'one',version:'1.0.0'},revision:2,seriesRevision:2,title:'同名'},{template:{id:'two',version:'1.0.0'},revision:1,seriesRevision:1,title:'同名'}]
  checkpoint.deepEqual(currentTemplateSummaries(entries).map(item=>item.template),[{id:'one',version:'1.0.0'},{id:'two',version:'1.0.0'}])
  checkpoint.equal(entries[0].template.version,'9.0.0')
  checkpoint.throws(()=>currentTemplateSummaries([entries[0]]),/缺少当前发布版本/)
  checkpoint.throws(()=>currentTemplateSummaries([entries[1],{...entries[1],template:{...entries[1].template,version:'2.0.0'}}]),/修订冲突/)
})

caseTest('initial task templates define complete staged flows and preserve fixed historical versions', { category: 'unit', reason: 'Checks immutable business definitions, canvas/trial adapters and exact compiled manifests independently of persistence.' }, () => {
  checkpoint.deepEqual(initialTaskTemplates.map(item => [item.typeKey, item.mode]), [['default', 'direct'], ['feature', 'staged'], ['bug', 'staged']])
  checkpoint.deepEqual(initialTaskTemplates.map(item => item.manifest.nodes[0].title), ['直接处理', '需求与方案分析', '定位与根因分析'])
  checkpoint.deepEqual(initialTaskTemplates.map(item => item.manifest.standards.map(standard => standard.purpose)), [['直接处理'], ['需求与方案分析', '开发与回归验证', 'PR 审查与合入'], ['定位与根因分析', '修复与回归验证', 'PR 审查与合入']])
  checkpoint.deepEqual(initialTaskTemplates.flatMap(item => item.manifest.standards.map(standard => [standard.guidance[0], standard.completion[0]])), [
    ['直接完成文档修订、配置调整、技术调研或小改动，并确认必要基础检查通过。', '改动或结论可定位（PR / 提交 / 说明），基础检查通过。'],
    ['明确业务目标、范围边界、代码落盘目录与架构约束（遵循项目规范），判断是否涉及跨端协议兼容与组件升版。', '目标、范围、验收标准与测试/E2E 回归计划已明确，并显式确认当前后续流程。'],
    ['按方案编码：遵守项目目录、依赖与代码规范，禁止未授权 fallback。', '实现可定位，新增/调整用例已就位，开发期本地与回归验证通过。'],
    ['执行提交前通用自检并提交 PR（尽量收敛在单个 PR 内）。', 'Review 意见全部收敛，基于最终 HEAD 的回归通过并已关联到 PR，对应 PR 已审查通过并合入主分支。'],
    ['核实现象、复现条件、版本/环境与影响范围，给出有证据的根因结论（日志 / Trace / 源码定位），严禁未查根因直接以静默 fallback 掩盖。', '根因证据、影响范围、修复方向与回归/E2E 补测计划已明确，并显式确认当前后续流程。'],
    ['按根因完成修复，遵守架构边界并禁止未授权 fallback。', '修复可定位，复现回归用例通过，原问题现象消除且未引入回归。'],
    ['执行提交前通用自检并提交 PR（尽量收敛在单个 PR 内）。', 'Review 意见全部收敛，基于最终 HEAD 的回归通过并已关联到 PR，对应 PR 已审查通过并合入主分支。'],
  ])
  for (const item of initialTaskTemplates) {
    const count = item.typeKey === 'default' ? 1 : 3
    const edgeCount = item.typeKey === 'default' ? 0 : 3
    checkpoint.equal(item.manifest.nodes.length, count)
    checkpoint.equal(item.manifest.edges.length, edgeCount)
    checkpoint.deepEqual(item.manifest.nodes.map(node => node.title), item.manifest.standards.map(standard => standard.purpose))
    checkpoint.deepEqual(item.manifest.nodes.map(node => [node.standard.id, node.standard.version]), item.manifest.standards.map(({ id, version }) => [id, version]))
    checkpoint.deepEqual(item.manifest.edges.filter(edge => edge.kind === 'dependency').map(edge => [edge.from, edge.to, edge.kind]), item.manifest.nodes.slice(1).map((node, index) => [item.manifest.nodes[index].id, node.id, 'dependency']))
    if (item.typeKey !== 'default') {
      checkpoint.deepEqual(item.manifest.edges.filter(edge => edge.kind === 'rework').map(edge => [edge.from, edge.to, edge.condition ? { ...edge.condition } : undefined]), [[item.manifest.nodes[2].id, item.manifest.nodes[1].id, { nodeId: 'pr-review-merge', output: 'reviewOutcome', equals: 'rework' }]])
    }
    checkpoint.deepEqual(item.manifest.taskTypes, [item.typeKey])
    checkpoint.equal(validatePinnedSource(item.source, item.manifest).valid, true)
    checkpoint.equal(validateSource(item.source, item.manifest).valid, true)
    checkpoint.ok(item.manifest.standards.every(standard => standard.guidance.length && standard.completion.length))
    checkpoint.deepEqual(builtinTemplate('team-a', 'project-a', item.manifest.id, item.version)?.manifest, item.manifest)
    checkpoint.equal(builtinTemplate('team-a', 'project-a', item.manifest.id, '9.0.0'), undefined)
    const fixed = builtinTemplate('team-a', 'project-a', item.manifest.id, item.version)!
    const canvas = workflowExperience(fixed.manifest, fixed.template.version), trial = trialCreateInput(fixed, '试运行', '核对目标', '核对结果', 'actor', item.typeKey, undefined, true)
    checkpoint.deepEqual(canvas.nodes.map(node => node.title), item.manifest.nodes.map(node => node.title))
    checkpoint.deepEqual(trial.flow.nodes.map(node => node.title), canvas.nodes.map(node => node.title))
    checkpoint.equal(canonical(trial.flow.edges), canonical(item.manifest.edges))
    checkpoint.equal(trial.templateRef.manifestSha256, item.manifest.manifestSha256)
    checkpoint.equal(item.manifest.standards[0].version, '1.0.0')
    if (item.typeKey === 'feature') {
      checkpoint.equal(item.manifest.standards[0].nodeType, 'task-analysis')
      checkpoint.equal(item.manifest.standards[0].deliverables?.some(d => d.key === 'design-doc' && !d.required), true)
      checkpoint.equal(item.manifest.standards[1].deliverables?.some(d => d.key === 'verification-report' && !d.required), true)
      checkpoint.equal(item.manifest.standards[2].deliverables?.some(d => d.key === 'final-regression' && !d.required), true)
    } else if (item.typeKey === 'bug') {
      checkpoint.equal(item.manifest.standards[0].nodeType, 'task-analysis')
      checkpoint.equal(item.manifest.standards[0].deliverables?.some(d => d.key === 'root-cause-note' && !d.required), true)
      checkpoint.equal(item.manifest.standards[1].deliverables?.some(d => d.key === 'verification-report' && !d.required), true)
      checkpoint.equal(item.manifest.standards[2].deliverables?.some(d => d.key === 'final-regression' && !d.required), true)
    } else {
      checkpoint.equal(item.manifest.standards[0].nodeType, undefined)
    }
  }
  checkpoint.equal(builtinTemplate('team-a', 'project-a', 'builtin.task.feature', '2.1.0')?.manifest.manifestSha256, 'e06b2d7c2f2a3fc28479234cf3e616c141e2a8adf5632da68e3fda99fb1dd260')
  const historical = initialTaskTemplateVersions.filter(item => item.version === '1.0.0')
  checkpoint.deepEqual(historical.map(item => [item.manifest.manifestSha256, item.manifest.source.sha256]), [
    ['699fdc4db56a4055eadac14b94118e69632aecf916369788569b0436d5426330', 'd88584d3656e7ebf845c8cf972f01180f0d34ba9470215043ffc3f2d3f69bb4a'],
    ['ba19292a5236e8adf565615f928b9ddbffa72941710d7f4f1c026c519fc1c4e2', 'fcc90d90e8ac28b577b61a49c046db7dc1b7846db5c298ebf4c264701d4cde05'],
    ['6ce514d4ec0ada49c420c7396662ec0d20e5d88a53bbd4205bc09b765a0bcf8f', 'b64854c344ed18a1619bb52e2a538316b348401a9aa6713037faa6070d3fc835'],
  ])
  for (const item of historical) {
    checkpoint.equal(item.manifest.nodes.length, 1)
    checkpoint.equal(item.manifest.edges.length, 0)
    checkpoint.deepEqual(builtinTemplate('team-a', 'project-a', item.manifest.id, '1.0.0')?.manifest, item.manifest)
    checkpoint.equal(validatePinnedSource(item.source, item.manifest).valid, true)
    checkpoint.equal(validateSource(item.source, item.manifest).valid, true)
  }
  checkpoint.equal(builtinTemplate('team-a', 'project-a', 'builtin.direct', '1.0.0')?.manifest.manifestSha256, '57b5c4c1f49a9a7cd8ac8007e5f4550c3136b0729982f14299c274e732fd5c17')
})

async function setup() {
  const url = testPgOptions().url, admin = new Pool({ connectionString: url, max: 1 })
  const suffix = randomUUID().replaceAll('-', ''), componentId = `workflow-test-${suffix}`, schema = `workflow_${suffix}`
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, url)
  const target = await gateway.provision(componentId, schema); let requestId = 0
  const request = (method: string, args: unknown[]) => target.handle(++requestId, method, args)
  const database: PluginDatabase = { dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.query', [sql, params]) as Promise<PluginQueryResult<Row>>, transaction: async body => {
    const token = await request('db.transaction.begin', [])
    try { const result = await body({ dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.transaction.query', [token, sql, params]) as Promise<PluginQueryResult<Row>> }); await request('db.transaction.commit', [token]); return result }
    catch (error) { await request('db.transaction.rollback', [token]); throw error }
  } }
  for (const statement of ddl) await database.query(statement)
  const observed = observedTestContext('project-workflow-test')
  let member = true, teamOwner = true
  const call = (command: WorkflowCommand | WorkflowAuthoringCommand | SharedTemplateCommand | SharedAuthoringCommand, subject = 'business-owner', caller?: string) => {
    const peer: CallBusinessPlugin = async (id, input) => {
      if (id === 'team-groups-server' && (input as {action:string}).action === 'can-write') return { revision:1, allowed:subject === 'business-owner' && teamOwner, role:subject === 'business-owner' && teamOwner ? 'owner' : 'member', capabilities:[] }
      if (id === 'team-groups-server' && (input as {action:string}).action === 'visible-groups') return { revision:1, groups: member ? [{id:'team-a',myRole:subject === 'business-owner' && teamOwner ? 'owner' : 'member'}] : [] }
      if (id === 'project-management-server' && (input as {action:string}).action === 'project.list') return {contractVersion:1,projects:[{subject,project:{teamId:'team-a',businessOwnerId:'business-owner'},permissions:{write:member && subject==='business-owner'}}]}
      if (id !== 'project-management-server' || (input as { action: string }).action !== 'project.access.resolve') throw new Error('unexpected authorization dependency')
      const projectId = (input as { projectId: string }).projectId
      const owner = projectId === 'project-a' ? 'business-owner' : 'other-owner'
      return { contractVersion: 1, subject, projectId, teamId: 'team-a', businessOwnerId: owner, access: member ? 'member' : 'public', rolesRevision: 0, roleIds: !member ? [] : subject === owner ? ['owner'] : ['member'], capabilities: !member ? [] : subject === owner ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, manage: member && subject === owner } }
    }
    return invokeWorkflow(observed.context.observe, 'test', database, command, { subject }, peer, caller ? {componentId:caller} : undefined)
  }
  const check = <T>(flow: Flow, action: string, body: (assert: Assertions) => Promise<T>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => observed.records, { name: `collaboration-workflow.${action}`, componentId: 'collaboration-workflow-server', terminal }, body)
  return { database, call, check, publicRead() { member = false }, demoteOwner() { teamOwner = false }, async close() { await observed.context.fiber.dispose(); await gateway.release(target, 5000); await gateway.close(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() } }
}
flowTest('shared templates can be reused across projects without granting publication rights', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const definition = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[0].manifest), 'shared-business-flow')
  const source = workflowSource(definition), checked = validateSource(source)
  if (!checked.valid) throw new Error('invalid fixture')
  const template = { id: definition.id, version: '1.0.0' }, scope = { teamId: 'team-a', projectId: 'project-a' }
  const publish = { action: 'shared.template.publish' as const, scope, template, operationId: 'shared-publish', expectedRevision: 0, source, manifest: checked.manifest }
  await host.check(flow, 'shared.template.list', async (a: Assertions) => { const result = await host.call({ action: 'shared.template.list', scope }) as { templates: Array<{template:{id:string};builtin?:boolean}> }; a.deepEqual(result.templates.filter(item=>item.builtin).map(item=>item.template.id),initialTaskTemplates.map(item=>item.manifest.id)) })
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call(publish) as { ownerId: string }; a.equal(result.ownerId, 'business-owner') })
  const memberDefinition = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[0].manifest), 'member-shared-flow'), memberSource = workflowSource(memberDefinition), memberValidation = validateSource(memberSource)
  if (!memberValidation.valid) throw new Error('invalid member fixture')
  const memberPublish = { ...publish, scope:{}, template:{ id:memberDefinition.id,version:'1.0.0' }, operationId:'member-publish', source:memberSource, manifest:memberValidation.manifest }
  const teamDefinition = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[0].manifest), 'team-shared-flow'), teamSource = workflowSource(teamDefinition), teamValidation = validateSource(teamSource)
  if (!teamValidation.valid) throw new Error('invalid team fixture')
  const teamPublish = { ...memberPublish, scope:{teamId:'team-a'}, template:{id:teamDefinition.id,version:'1.0.0'}, source:teamSource, manifest:teamValidation.manifest, operationId:'team-member-publish' }
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { await a.rejects(host.call(teamPublish, 'member'), /team owner or project business owner/) }, 'error')
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call({ ...teamPublish, operationId:'team-owner-publish' }, 'business-owner') as {ownerId:string}; a.equal(result.ownerId, 'business-owner') })
  host.demoteOwner()
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call({ ...teamPublish, template:{...teamPublish.template,version:'2.0.0'}, operationId:'former-team-owner-update', expectedRevision:1 }, 'business-owner') as {ownerId:string}; a.equal(result.ownerId, 'business-owner') })
  await host.check(flow, 'shared.template.read', async (a: Assertions) => {
    const fixed = await host.call({ action: 'shared.template.read', scope: {}, template: teamPublish.template }) as { revision: number; seriesRevision: number; ownerId: string; source: string }
    a.equal(fixed.revision, 1); a.equal(fixed.seriesRevision, 2); a.equal(fixed.ownerId, 'business-owner'); a.equal(fixed.source, teamSource)
  })
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { await a.rejects(host.call(memberPublish, 'member'), /team owner or project business owner/) }, 'error')
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call(memberPublish, 'business-owner') as {ownerId:string}; a.equal(result.ownerId, 'business-owner') })
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call({ ...memberPublish, scope:{...scope,projectId:'project-b'}, template:{...memberPublish.template,version:'2.0.0'}, operationId:'former-owner-update', expectedRevision:1 }, 'business-owner') as {ownerId:string}; a.equal(result.ownerId, 'business-owner') })
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { await a.rejects(host.call({ ...memberPublish, operationId:'other-publish', expectedRevision:2 }, 'other-owner'), /only the definition owner/) }, 'error')
  await host.check(flow, 'shared.template.read', async (a: Assertions) => { const result = await host.call({ action: 'shared.template.read', scope: { ...scope, projectId: 'project-b' }, template }, 'other-owner') as { manifest: { title: string } }; a.equal(result.manifest.title, definition.title) })
  await host.check(flow, 'shared.template.publish', async (a: Assertions) => { await a.rejects(host.call({ ...publish, scope: { ...scope, projectId: 'project-b' }, expectedRevision: 1, operationId: 'intruder', template: { ...template, version: '2.0.0' } }, 'other-owner'), /only the definition owner/) }, 'error')
  host.publicRead()
  const digest = { action:'shared.template.digest' as const, scope, template }
  await host.check(flow, 'shared.template.read', async (a: Assertions) => { await a.rejects(host.call({ action: 'shared.template.read', scope, template }), /membership required/); await a.rejects(host.call(digest), /requires the collaboration service/) }, 'error')
  await host.check(flow, 'shared.template.digest', async (a: Assertions) => {
    const result = await host.call(digest, 'outsider', 'team-collaboration-server')
    a.deepEqual(result, { contractVersion:1, template, manifestSha256:checked.manifest.manifestSha256 })
  })
})
caseTest('shared template store keeps owner and fixed versions across publications', { category: 'unit', reason: 'Verifies immutable shared definition storage and idempotent transaction behavior against the host database facility.' }, async (t) => {
  const host = await setup(); t.after(() => host.close())
  const store = new SharedTemplateStore(host.database)
  const definition = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[0].manifest), 'shared-custom')
  const source = workflowSource(definition), validation = validateSource(source)
  if (!validation.valid) throw new Error('invalid test definition')
  const input = { template: { id: definition.id, version: '1.0.0' }, expectedRevision: 0, source, manifest: validation.manifest }
  const first = await store.publish('owner', 'publish-1', input)
  checkpoint.equal(first.manifest.title, '通用任务 · 副本')
  checkpoint.equal(canonical(await store.publish('owner', 'publish-1', input)), canonical(first))
  await checkpoint.rejects(store.publish('intruder', 'publish-2', { ...input, expectedRevision: 1 }), /only the definition owner/)
  definition.title = '新版名称'
  const nextSource = workflowSource(definition), next = validateSource(nextSource)
  if (!next.valid) throw new Error('invalid next definition')
  await store.publish('owner', 'publish-3', { template: { ...input.template, version: '2.0.0' }, expectedRevision: 1, source: nextSource, manifest: next.manifest })
  checkpoint.deepEqual(currentTemplateSummaries(await store.list()).map(item=>({id:item.template.id,revision:item.revision,version:item.template.version})),[{id:input.template.id,revision:2,version:'2.0.0'}])
  const { seriesRevision, ...fixed } = await store.read(input.template)
  checkpoint.equal(seriesRevision, 2)
  checkpoint.equal(canonical(fixed), canonical(first))
  checkpoint.equal((await store.read({ ...input.template, version: '2.0.0' })).manifest.title, '新版名称')
  await checkpoint.rejects(store.publish('owner', 'publish-1', { ...input, expectedRevision: 1 }), /operation ID was used/)
})
flowTest('historical project templates remain fixed and authorized while all scoped publication is retired', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const parsed = validateSource(source); if (!parsed.valid) throw new Error('fixture invalid')
  const command = { action: 'template.publish' as const, projectId: 'project-a', teamId: 'team-a', template: { id: parsed.manifest.id, version: '1.0.0' }, expectedRevision: 0, operationId: 'publish-one', source, manifest: parsed.manifest }
  await host.check(flow, 'template.publish', async (a: Assertions) => { await a.rejects(host.call(command, 'team-admin'), /project business owner/) }, 'error')
  const published = await seedLegacyWorkflow(host.database, command, 'business-owner')
  await host.check(flow, 'template.publish', async (a: Assertions) => { await a.rejects(host.call(command), /SCOPED_PUBLICATION_RETIRED/); a.equal((await host.database.query('SELECT id FROM shared_workflow_templates')).rows.length, 0) }, 'error')
  await host.check(flow, 'template.publish', async (a: Assertions) => { await a.rejects(host.call({ ...command, projectId: 'project-b' }), /project business owner/) }, 'error')
  await host.check(flow, 'template.read', async (a: Assertions) => { await a.rejects(host.call({ action: 'template.read', projectId: 'project-b', teamId: 'team-a', template: command.template }), /NOT_FOUND/) }, 'error')
  await host.check(flow, 'operation.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'operation.get', projectId: 'project-b', teamId: 'team-a', operationId: command.operationId }), /NOT_FOUND/) }, 'error')
  await host.check(flow, 'template.list', async (a: Assertions) => { const result = await host.call({ action: 'template.list', projectId: 'project-a', teamId: 'team-a' }) as { templates: Array<{ projectId: string; revision: number; seriesRevision: number }> }; a.equal(result.templates.length, 4); a.ok(result.templates.every(item => item.projectId === 'project-a')); a.ok(result.templates.every(item => item.seriesRevision === item.revision)) })
  const proposalDraft = workflowExperience(parsed.manifest, '1.0.0'); proposalDraft.nodes[0].instructions += '\n成员建议补充验证'
  const proposalSource = workflowSource(workflowDefinition(definitionOf(parsed.manifest), proposalDraft)), proposalValidation = validateSource(proposalSource)
  if (!proposalValidation.valid) throw new Error(JSON.stringify(proposalValidation))
  const proposal = { action: 'proposal.submit' as const, projectId: 'project-a', teamId: 'team-a', proposalId: 'member-proposal', operationId: 'member-proposal', template: command.template, expectedRevision: 1, basisSha256: parsed.manifest.manifestSha256, source: proposalSource, manifest: proposalValidation.manifest }
  await host.check(flow, 'proposal.submit', async (a: Assertions) => { const result = await host.call(proposal, 'member') as { createdBy: string }; a.equal(result.createdBy, 'member') })
  await host.check(flow, 'proposal.submit', async (a: Assertions) => { const result = await host.call(proposal, 'member') as { proposalId: string }; a.equal(result.proposalId, proposal.proposalId) })
  await host.check(flow, 'proposal.list', async (a: Assertions) => { const result = await host.call({ action: 'proposal.list', projectId: 'project-a', teamId: 'team-a', templateId: command.template.id }) as { proposals: Array<{ createdBy: string }> }; a.equal(result.proposals[0].createdBy, 'member') })
  await host.check(flow, 'proposal.list', async (a: Assertions) => { const result = await host.call({ action: 'proposal.list', projectId: 'project-a', teamId: 'team-a', templateId: command.template.id }, 'other-member') as { proposals: unknown[] }; a.equal(result.proposals.length, 0) })
  await host.check(flow, 'proposal.read', async (a: Assertions) => { const result = await host.call({ action: 'proposal.read', projectId: 'project-a', teamId: 'team-a', proposalId: proposal.proposalId }) as { source: string }; a.equal(result.source, proposalSource) })
  await host.check(flow, 'proposal.read', async (a: Assertions) => { await a.rejects(host.call({ action: 'proposal.read', projectId: 'project-a', teamId: 'team-a', proposalId: proposal.proposalId }, 'other-member'), /not found/) }, 'error')
  await host.check(flow, 'proposal.submit', async (a: Assertions) => { await a.rejects(host.call({ ...proposal, basisSha256: '0'.repeat(64), proposalId: 'wrong-basis', operationId: 'wrong-basis' }, 'member'), /basis changed/) }, 'error')
  const changed = workflowExperience(parsed.manifest, '1.0.0'); changed.nodes[0].instructions += '\n检查发布前条件'
  const nextSource = workflowSource(workflowDefinition(definitionOf(parsed.manifest), changed)), next = validateSource(nextSource); if (!next.valid) throw new Error(JSON.stringify(next))
  await seedLegacyWorkflow(host.database, { ...command, operationId: 'historical-two', template: { ...command.template, version: '1.0.1' }, expectedRevision: 1, source: nextSource, manifest: next.manifest }, 'business-owner')
  host.publicRead()
  await host.check(flow, 'template.read', async (a: Assertions) => { const result = await host.call({ action: 'template.read', projectId: 'project-a', teamId: 'team-a', template: command.template }, 'public-reader'); a.equal(canonical(result), canonical(published)) })
  await host.check(flow, 'template.read', async (a: Assertions) => { const result = await host.call({ action: 'template.read', projectId: 'project-a', teamId: 'team-a', template: { id: 'builtin.direct', version: '1.0.0' } }, 'public-reader') as PublishedTemplate; a.equal(result.builtin, true) })
  await host.check(flow, 'proposal.list', async (a: Assertions) => { await a.rejects(host.call({ action: 'proposal.list', projectId: 'project-a', teamId: 'team-a', templateId: command.template.id }, 'public-reader'), /membership/) }, 'error')
  await host.check(flow, 'template.publish', async (a: Assertions) => { await a.rejects(host.call({ ...command, operationId: 'public-write' }), /project business owner/) }, 'error')
})
flowTest('built-in fixed templates are available in each project, immutable and independently copyable', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const scope = { projectId: 'project-a', teamId: 'team-a' }
  let entries: Array<{ template: { id: string; version: string }; revision: number; seriesRevision: number; title: string; builtin: boolean }> = []
  await host.check(flow, 'template.list', async (a: Assertions) => { entries = (await host.call({ action: 'template.list', ...scope }) as { templates: typeof entries }).templates; a.deepEqual(entries.map(x => x.template), initialTaskTemplates.map(item => ({ id:item.manifest.id, version:item.version }))); a.ok(entries.every(x => x.builtin)); a.equal(currentTemplateSummaries(entries).length, 3) })
  const pinned: Record<string, string> = Object.fromEntries(initialTaskTemplates.map(item => [item.manifest.id, item.manifest.manifestSha256]))
  for (const entry of entries) {
    let fixed!: PublishedTemplate
    await host.check(flow, 'template.read', async (a: Assertions) => { fixed = await host.call({ action: 'template.read', ...scope, template: entry.template }) as PublishedTemplate; const count = entry.template.id === 'builtin.task.default' ? 1 : 3; const edgeCount = entry.template.id === 'builtin.task.default' ? 0 : 3; a.equal(fixed.builtin, true); a.equal(fixed.manifest.manifestSha256, pinned[entry.template.id]); a.equal(fixed.manifest.nodes.length, count); a.equal(fixed.manifest.edges.length, edgeCount); a.equal(validateSource(fixed.source, fixed.manifest).valid, true); a.ok(fixed.manifest.standards[0].guidance[0].length > 10) })
    await host.check(flow, 'template.publish', async (a: Assertions) => { await a.rejects(host.call({ action: 'template.publish', ...scope, template: { ...entry.template, version: '1.0.1' }, expectedRevision: 1, operationId: `overwrite-${entry.template.id}`, source: fixed.source, manifest: fixed.manifest }), /SCOPED_PUBLICATION_RETIRED/) }, 'error')
    const copy = copyBuiltinWorkflow(definitionOf(fixed.manifest), `project-copy-${entry.template.id.slice(8)}`), source = workflowSource(copy), validated = validateSource(source)
    if (!validated.valid) throw new Error(JSON.stringify(validated))
    await host.check(flow, 'shared.template.publish', async (a: Assertions) => { const result = await host.call({ action: 'shared.template.publish', scope, template: { id: copy.id, version: '1.0.0' }, expectedRevision: 0, operationId: `copy-${copy.id}`, source, manifest: validated.manifest }) as { ownerId: string }; a.equal(result.ownerId, 'business-owner') })
    await host.check(flow, 'template.read', async (a: Assertions) => { a.deepEqual(await host.call({ action: 'template.read', ...scope, template: entry.template }), fixed) })
  }
  await host.check(flow, 'template.read', async (a: Assertions) => { await a.rejects(host.call({ action: 'template.read', ...scope, template: { id: entries[0].template.id, version: '9.0.0' } }), /NOT_FOUND/) }, 'error')
  for (const [id,digest] of Object.entries({ 'builtin.direct':'57b5c4c1f49a9a7cd8ac8007e5f4550c3136b0729982f14299c274e732fd5c17', 'builtin.staged':'ad4c96f1b85585483611a83233d269df27b56e590c644a1c2fa15eafce703b7a', 'builtin.parallel':'af4e5dc551efde2515b6c8466c6459a8213ee3bd93bb64da2b56ff2ee8b146da' })) {
    await host.check(flow,'template.read',async (a:Assertions) => { const fixed=await host.call({action:'template.read',...scope,template:{id,version:'1.0.0'}}) as PublishedTemplate; a.equal(fixed.manifest.manifestSha256,digest);a.equal(fixed.manifest.nodes.length,1) })
    await host.check(flow,'shared.template.read',async (a:Assertions) => { const fixed=await host.call({action:'shared.template.read',scope:{teamId:scope.teamId,projectId:scope.projectId},template:{id,version:'1.0.0'}}) as {manifest:{manifestSha256:string}};a.equal(fixed.manifest.manifestSha256,digest) })
  }
  for (const item of initialTaskTemplateVersions) {
    const template = { id: item.manifest.id, version: item.version }
    await host.check(flow, 'template.read', async (a: Assertions) => { const result = await host.call({ action: 'template.read', ...scope, template }) as PublishedTemplate; a.deepEqual(result.manifest, item.manifest); a.equal(result.revision, item.revision) })
    await host.check(flow, 'shared.template.read', async (a: Assertions) => { const result = await host.call({ action: 'shared.template.read', scope, template }) as {manifest:PublishedTemplate['manifest'];revision:number}; a.deepEqual(result.manifest, item.manifest); a.equal(result.revision, item.revision) })
    for (const standard of item.manifest.standards) await host.check(flow, 'standard.read', async (a: Assertions) => { const result = await host.call({ action:'standard.read', ...scope, template, standard:{id:standard.id,version:standard.version} }) as {standard:typeof standard}; a.deepEqual(result.standard,standard) })
    await host.check(flow, 'template.read', async (a: Assertions) => { await a.rejects(host.call({ action: 'template.read', ...scope, template: { ...template, version: '9.0.0' } }), /NOT_FOUND/) }, 'error')
  }
})
caseTest('canvas round-trip retains structured standards, conditions and information edges without turning information into blocking dependencies', { category: 'unit', reason: 'Serializes the real canvas adapter through the production compiler; protocol preservation is independent of a user transaction.' }, async () => {
  const parsed = validateSource(await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8'))
  checkpoint.equal(parsed.valid, true); if (!parsed.valid) return
  const definition = definitionOf(parsed.manifest)
  definition.edges.push({ id: 'information-return', from: 'accept', to: 'develop', kind: 'information', label: '结果参考' })
  const compiled = validateSource(workflowSource(definition)); checkpoint.equal(compiled.valid, true, JSON.stringify(compiled)); if (!compiled.valid) return
  const projected = workflowExperience(definition, '1.0.0'), reconstructed = workflowDefinition(definition, projected)
  checkpoint.deepEqual(reconstructed, definition)
  const invalid = structuredClone(definition); invalid.edges.at(-1)!.kind = 'dependency'
  checkpoint.equal(validateSource(workflowSource(invalid)).valid, false)
  const badCondition = structuredClone(definition); badCondition.edges.at(-1)!.condition = { nodeId: 'accept', output: 'result', equals: true }
  checkpoint.equal(validateSource(workflowSource(badCondition)).valid, false)
  const trial = trialCreateInput({ manifest: compiled.manifest, template: { id: definition.id, version: '1.0.0' } } as PublishedTemplate, 'trial', 'goal', 'criteria', 'actor')
  checkpoint.equal(trial.purpose, 'template-trial'); checkpoint.equal(trial.typeKey, definition.taskTypes[0]);
  const sharedTrial = trialCreateInput({ manifest: compiled.manifest, template: { id: definition.id, version: '1.0.0' } } as PublishedTemplate, 'trial', 'goal', 'criteria', 'actor', 'custom-type', undefined, true)
  checkpoint.equal(sharedTrial.typeKey, 'custom-type'); checkpoint.equal(sharedTrial.templateRef.kind, 'shared'); checkpoint.deepEqual(sharedTrial.templateRef.nodeMapping, trial.templateRef.nodeMapping)
  checkpoint.deepEqual(newWorkflow('new-template').taskTypes, ['default']);
  checkpoint.deepEqual(Object.keys(trial.flow.nodes[0]).sort(), ['join','nodeId','ownerId','required','title']); checkpoint.equal(trial.flow.nodes[0].join, definition.nodes[0].join);
  checkpoint.equal(canonicalWorkflowField({ z: { b: 2, a: 1 }, a: [true, 'text'] }), canonical({ z: { b: 2, a: 1 }, a: [true, 'text'] }));
  checkpoint.throws(() => trialCreateInput({ manifest: { ...compiled.manifest, taskTypes: ['通用'] }, template: { id: definition.id, version: '1.0.0' } } as PublishedTemplate, '', '', '', 'actor'), /请选择可用的任务类型/); checkpoint.deepEqual(trial.flow.edges, definition.edges); checkpoint.equal(trial.templateRef.manifestSha256, compiled.manifest.manifestSha256)
})

flowTest('iCode template authoring pins private basis and accepts idempotent reviewed drafts without publishing', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const validation = validateSource(source); if (!validation.valid) throw new Error('fixture invalid')
  const scope = { projectId: 'project-a', teamId: 'team-a' }, requestId = 'authoring-one'
  const publication = { action: 'template.publish' as const, ...scope, template: { id: validation.manifest.id, version: '1.0.0' }, expectedRevision: 0, operationId: 'authoring-base', source, manifest: validation.manifest }
  await seedLegacyWorkflow(host.database, publication, 'business-owner')
  const basis = { source, manifest: validation.manifest, expectedRevision: 1, template: { ...publication.template, sourceSha256: validation.manifest.source.sha256, manifestSha256: validation.manifest.manifestSha256 } }
  const reserve = { action: 'authoring.reserve' as const, ...scope, requestId, basis, instruction: '保持稳定节点，补充成果确认标准' }
  let fixed!: WorkflowAuthoring
  await host.check(flow, 'authoring.reserve', async (a: Assertions) => { await a.rejects(host.call(reserve, 'team-admin'), /business owner/) }, 'error')
  await host.check(flow, 'authoring.reserve', async (a: Assertions) => { fixed = await host.call(reserve) as WorkflowAuthoring; a.equal(fixed.createdBy, 'business-owner'); a.equal(fixed.draft, null); a.equal(fixed.basis.template?.version, '1.0.0') })
  await host.check(flow, 'authoring.reserve', async (a: Assertions) => { a.equal(canonical(await host.call(reserve)), canonical(fixed)) })
  await host.check(flow, 'authoring.reserve', async (a: Assertions) => { await a.rejects(host.call({ ...reserve, instruction: '替换原请求' }), /different fixed material/) }, 'error')
  await host.check(flow, 'authoring.reserve', async (a: Assertions) => { await a.rejects(host.call({ ...reserve, requestId: 'wrong-version', basis: { ...basis, template: { ...basis.template, manifestSha256: '0'.repeat(64) } } }), /version or digest/) }, 'error')
  const changedSource = source.replace("title: '功能交付'", "title: 'iCode 返回的功能交付'") + '\n', changed = validateSource(changedSource)
  if (!changed.valid) throw new Error('returned fixture invalid')
  const save = { action: 'draft.save' as const, ...scope, requestId, source: changedSource, manifest: changed.manifest, operationId: 'return-draft', expectedDraftRevision: 0 }
  await host.check(flow, 'draft.save', async (a: Assertions) => { const result = await host.call(save) as { draft: { revision: number }; replayed: boolean }; a.equal(result.draft.revision, 1); a.equal(result.replayed, false) })
  await host.check(flow, 'draft.save', async (a: Assertions) => { a.equal((await host.call(save) as { replayed: boolean }).replayed, true) })
  await host.check(flow, 'draft.save', async (a: Assertions) => { await a.rejects(host.call({ ...save, operationId: 'stale-save' }), /revision changed/) }, 'error')
  await host.check(flow, 'draft.save', async (a: Assertions) => { await a.rejects(host.call({ ...save, source }), /different content/) }, 'error')
  await host.check(flow, 'authoring.get', async (a: Assertions) => { const result = await host.call({ action: 'authoring.get', ...scope, requestId }) as WorkflowAuthoring; a.equal(canonical(result.basis), canonical(fixed.basis)); a.equal(result.draft?.source, changedSource); a.equal(result.draft?.revision, 1) })
  await host.check(flow, 'template.read', async (a: Assertions) => { const result = await host.call({ action: 'template.read', ...scope, template: publication.template }) as PublishedTemplate; a.equal(result.source, source); a.equal(result.revision, 1) })
  host.publicRead()
  await host.check(flow, 'authoring.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'authoring.get', ...scope, requestId }), /business owner/) }, 'error')
  await host.check(flow, 'draft.save', async (a: Assertions) => { await a.rejects(host.call(save), /business owner/) }, 'error')
})


flowTest('shared iCode drafts retain owner and fixed publication basis through CLI return, publication, project adoption and task readback', {category:'business',timeout:120000},async(flow,t)=>{
  const host=await setup();t.after(()=>host.close())
  const {workflowAuthoringClient}=await import('../../../domain/collaboration-workflow/src/client/authoring.js')
  const {collaborationCommands,executeWorkflowCli}=await import('../../../domain/collaboration-workflow/src/client/cli.js')
  const {CliRegistry}=await import('../../../../framework/shared/cli/cli-registry.js')
  const {registerPluginCommands}=await import('../../../../framework/client/cli/src/plugin-commands.js')
  const {pluginCliInventory,resolvePluginCliCommand}=await import('../../../../framework/client/plugins/src/cli-commands.js')
  const {sha256}=await import('../../../domain/collaboration-workflow/src/shared/source.js')
  const definition=copyBuiltinWorkflow(definitionOf(initialTaskTemplates[1].manifest),'shared-icode-flow')
  const source=workflowSource(definition)+'\n// Keep original authoring basis\n',validation=validateSource(source)
  if(!validation.valid)throw new Error('invalid shared authoring fixture')
  const scope={projectId:'project-b',teamId:'team-a'},requestId='shared-authoring-new'
  const reserve={action:'shared.authoring.reserve' as const,...scope,requestId,instruction:'保留节点身份，补充模板说明',basis:{kind:'shared' as const,source,manifest:validation.manifest,expectedRevision:0}}
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{await a.rejects(host.call(reserve,'member'),/creation eligibility/)},'error')
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{await a.rejects(host.call({...reserve,basis:{...reserve.basis,expectedRevision:1}}),/series revision/)},'error')
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{const builtin=initialTaskTemplates[1];await a.rejects(host.call({...reserve,basis:{...reserve.basis,source:builtin.source,manifest:builtin.manifest}}),/built-in/)},'error')
  let fixed!:SharedWorkflowAuthoring
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{fixed=await host.call(reserve) as SharedWorkflowAuthoring;a.equal(fixed.basis.kind,'shared');a.equal(fixed.projectId,'project-b');a.equal(fixed.createdBy,'business-owner');a.equal(fixed.basisSha256,sha256(canonical(reserve.basis)))})
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{a.equal(canonical(await host.call(reserve)),canonical(fixed))})
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{await a.rejects(host.call({...reserve,instruction:'replace request'}),/different fixed material/)},'error')
  await host.check(flow,'shared.authoring.get',async (a:Assertions)=>{await a.rejects(host.call({action:'shared.authoring.get',...scope,requestId},'other-owner'),/another owner/)},'error')
  await host.check(flow,'authoring.get',async (a:Assertions)=>{await a.rejects(host.call({action:'authoring.get',...scope,requestId},'other-owner'),/another principal/)},'error')
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{a.equal((await host.call({...reserve,projectId:'project-a'}) as SharedWorkflowAuthoring).basis.kind,'shared')})
  await host.check(flow,'authoring.get',async (a:Assertions)=>{await a.rejects(host.call({action:'authoring.get',...scope,projectId:'project-a',requestId}),/another principal/)},'error')
  const businessUrl='https://teams.example/shared-authoring',identity={contractVersion:1 as const,subject:'business-owner',serviceBindingId:`sha256:${sha256(businessUrl)}`},guidance={id:'teams-configuration',componentId:'skill-teams-configuration'}
  const clientCall:import('../../../../framework/shared/plugin-contracts/calls.js').CallClientPlugin=async(target,raw)=>{
    const value=raw as {action:string;expectedIdentity:unknown;input:SharedAuthoringCommand}
    if(target!=='account-access')throw new Error('CLI authoring must only call the bound service')
    if(value.action==='request-identity')return identity
    if(value.action!=='invoke-bound'||canonical(value.expectedIdentity)!==canonical(identity))throw new Error('wrong bound authority')
    return host.call(value.input)
  }
  definition.title='iCode 生成的共享模板'
  const returnedSource=workflowSource(definition)+'\n// Exact Agent source must survive publication\n',returned=validateSource(returnedSource)
  if(!returned.valid)throw new Error('invalid returned shared fixture')
  const manifests:import('../../../../framework/shared/plugin-contracts/declarations.js').FeatureBundleManifest[]=[{id:'collaboration-workflow',version:'1.0.0',hostApi:'5',business:'business.js',cliCommands:collaborationCommands}]
  const registry=new CliRegistry(),cliResults:unknown[]=[]
  let editing!: {save:{argv:string[]}}
  await registerPluginCommands(registry,async(path,input)=>{
    if(path==='/api/cli/commands')return {commands:pluginCliInventory(manifests)}
    const routed=resolvePluginCliCommand(manifests,input),result=await executeWorkflowCli(routed.input.action,routed.input.values,{source:async()=>({source:returnedSource,validation:returned}),json:async()=>({}),call:command=>workflowAuthoringClient(command,clientCall,{businessUrl},guidance)})
    cliResults.push(result);return {result}
  })
  const readArgs=['business','workflow','shared','authoring','read','--project',scope.projectId,'--team',scope.teamId,'--request',requestId,'--json']
  await host.check(flow,'shared.authoring.get',async (a:Assertions)=>{a.equal((await registry.run(readArgs,'teams')).exitCode,0);const read=cliResults.at(-1) as {status:string;value:{authoring:SharedWorkflowAuthoring}};a.equal(read.value.authoring.basis.source,source);a.equal(read.value.authoring.draft,null);editing=(read.value as typeof read.value & {editing:typeof editing}).editing;a.deepEqual(editing.save.argv.slice(0,5),['business','workflow','shared','draft','save'])})
  const saveArgs=[...editing.save.argv,'--operation-id','shared-return-one']
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{a.equal((await registry.run(saveArgs,'teams')).exitCode,0);const result=cliResults.at(-1) as {status:string;value:{draft:{sourceSha256:string;manifestSha256:string;revision:number}}};a.equal(result.status,'ok');a.equal(result.value.draft.sourceSha256,returned.manifest.source.sha256);a.equal(result.value.draft.manifestSha256,returned.manifest.manifestSha256);a.equal(result.value.draft.revision,1)})
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{a.equal((await registry.run(saveArgs.filter(arg=>arg!=='--receipt'),'teams')).exitCode,0);const result=cliResults.at(-1) as {value:{replayed:boolean;draft:{source:string;revision:number}}};a.equal(result.value.replayed,true);a.equal(result.value.draft.source,returnedSource);a.equal(result.value.draft.revision,1)})
  const save={action:'shared.draft.save' as const,...scope,requestId,operationId:'shared-return-one',expectedDraftRevision:0,source:returnedSource,manifest:returned.manifest}
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{a.equal((await host.call(save) as {replayed:boolean}).replayed,true)})
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{await a.rejects(host.call({...save,source:returnedSource+'\n'}),/different content/)},'error')
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{await a.rejects(host.call({...save,operationId:'wrong-revision'}),/draft revision changed/)},'error')
  await host.check(flow,'shared.authoring.list',async (a:Assertions)=>{const result=await host.call({action:'shared.authoring.list',...scope,templateId:definition.id}) as {requests:Array<{requestId:string;draftRevision:number}>};a.equal(result.requests[0].requestId,requestId);a.equal(result.requests[0].draftRevision,1);a.equal('basis' in result.requests[0],false)})
  const publishedRef={id:definition.id,version:'1.0.0'}
  await host.check(flow,'shared.authoring.get',async (a:Assertions)=>{const read=await host.call({action:'shared.authoring.get',...scope,requestId}) as SharedWorkflowAuthoring;a.equal(read.draft?.source,returnedSource);a.equal((await host.database.query('SELECT id FROM project_templates')).rows.length,0);a.equal((await host.database.query('SELECT id FROM shared_workflow_templates')).rows.length,0)})
  const publish={action:'shared.template.publish' as const,scope:{},template:publishedRef,operationId:'shared-reviewed-publication',expectedRevision:0,source:returnedSource,manifest:returned.manifest}
  await host.check(flow,'shared.template.publish',async (a:Assertions)=>{const value=await host.call(publish) as {source:string;ownerId:string};a.equal(value.source,returnedSource);a.equal(value.ownerId,'business-owner')})
  const edit={...reserve,requestId:'shared-authoring-edit',basis:{kind:'shared' as const,source:returnedSource,manifest:returned.manifest,expectedRevision:1,template:{...publishedRef,sourceSha256:returned.manifest.source.sha256,manifestSha256:returned.manifest.manifestSha256}}}
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{await a.rejects(host.call({...edit,basis:{...edit.basis,template:{...edit.basis.template,manifestSha256:'0'.repeat(64)}}}),/version or digest/)},'error')
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{a.equal((await host.call(edit) as SharedWorkflowAuthoring).basis.template?.version,'1.0.0')})
  await host.check(flow,'shared.authoring.reserve',async (a:Assertions)=>{await a.rejects(host.call({...edit,requestId:'not-definition-owner'},'other-owner'),/definition owner/)},'error')
  await host.check(flow,'shared.template.publish',async (a:Assertions)=>{const result=await host.call({...publish,template:{...publishedRef,version:'1.1.0'},operationId:'newer-version',expectedRevision:1}) as {revision:number};a.equal(result.revision,2)})
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{await a.rejects(host.call({...save,requestId:edit.requestId,operationId:'stale-series-save'}),/series revision/)},'error')
  await host.check(flow,'shared.draft.save',async (a:Assertions)=>{a.equal((await host.call(save) as {replayed:boolean}).replayed,true)})
  await host.check(flow,'shared.authoring.get',async (a:Assertions)=>{const result=await host.call({action:'shared.authoring.get',...scope,requestId:edit.requestId}) as SharedWorkflowAuthoring;a.equal(result.basis.expectedRevision,1);a.equal(result.basis.template?.version,'1.0.0')})
  const {taskKernelMigration,taskManagementV1Migration,taskDomainBindingMigration,taskTypeChangeMigration}=await import('../../../domain/team-collaboration/src/service/task-kernel-migration.js'),{taskConfigurationMigration,projectTemplateAdoptionMigration}=await import('../../../domain/team-collaboration/src/service/task-configuration-migration.js')
  for(const statement of [...taskKernelMigration.statements,...taskConfigurationMigration.statements,...taskTypeChangeMigration.statements,...taskManagementV1Migration.statements,...taskDomainBindingMigration.statements,...projectTemplateAdoptionMigration.statements])await host.database.query(statement)
  const {TaskConfigurationService}=await import('../../../domain/team-collaboration/src/service/task-configuration.js'),{TaskKernelService}=await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const configuration=new TaskConfigurationService(host.database),tasks=new TaskKernelService(host.database)
  const peer:CallBusinessPlugin=async(target,raw)=>{
    const c=raw as {action:string;projectId:string;memberIds:string[];userIds?:string[]}
    if(target==='account-access-server'&&c.action==='lookup-employees')return c.userIds!.map(id=>({id,username:id}))
    if(target==='collaboration-workflow-server')return host.call(raw as SharedTemplateCommand)
    if(target==='project-management-server'&&c.action==='project.access.resolve')return {contractVersion:1,subject:'business-owner',projectId:c.projectId,projectRevision:1,teamId:'team-a',membershipRevision:1,businessOwnerId:'business-owner',visibility:'team',access:'member',rolesRevision:0,roleIds:['owner'],capabilities:['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage'],permissions:{read:true,contribute:true,manage:true,loadContext:true}}
    if(target==='project-management-server'&&c.action==='project.members.check')return {contractVersion:1,subject:'business-owner',projectId:c.projectId,projectRevision:1,membershipRevision:1,members:c.memberIds.map(userId=>({userId,eligible:userId==='business-owner'}))}
    if((target==='project-blueprint-server'||target==='project-management-server')&&c.action==='project.blueprint.get')return {contractVersion:1,subject:'business-owner',projectId:c.projectId,blueprint:null,permissions:{read:true,publish:false}}
    throw new Error('unexpected adoption dependency')
  }
    await host.call({action:'project.template.publish',projectId:'project-a',source:returnedSource,expectedRevision:0,operationId:'import-reviewed-shared'})
    const taskScope={projectId:'project-a',taskId:randomUUID()}
    await tasks.call({contractVersion:1,action:'task.create',scope:taskScope,operationId:'create-from-shared-icode',input:{title:'采用共享返回稿',goal:'验证发布采用链路',completionCriteria:'固定版本和节点读回一致',templateId:definition.id}},'business-owner',peer)
    const view=await tasks.call({contractVersion:1,action:'task.view.get',scope:taskScope},'business-owner',peer) as import('../../../domain/team-collaboration/contracts/task-kernel.js').TaskView
    const snapshot=await tasks.call({contractVersion:1,action:'task.template.get',scope:taskScope},'business-owner',peer) as {template:{source:string;manifest:typeof returned.manifest}}
  await host.check(flow,'shared.template.read',async (a:Assertions)=>{
    const fixed=await host.call({action:'shared.template.read',scope:{},template:publishedRef}) as {source:string};a.equal(fixed.source,returnedSource)
    a.ok(view.task.templateRef?.kind==='project');a.equal(view.task.templateRef.id,definition.id);a.equal(view.task.templateRef.version,'1');a.equal(view.task.templateRef.manifestSha256,returned.manifest.manifestSha256);a.deepEqual(view.nodes.map(node=>node.title).sort(),returned.manifest.nodes.map(node=>node.title).sort())
    a.equal(snapshot.template.source,returnedSource);a.equal(canonical(snapshot.template.manifest.standards),canonical(returned.manifest.standards));a.equal((await host.database.query('SELECT id FROM project_templates')).rows.length,0)
  })
})

caseTest('project-scoped templates seed once, accept flat JSON direct publish, enforce soft-delete/default protection and RBAC', { category: 'unit', reason: 'Verifies Track B project_template_* tables, seed idempotency without resurrection, flat JSON normalization, integer revisions, default protection, and server RBAC against real PostgreSQL.' }, async (t) => {
  const host = await setup(); t.after(() => host.close())
  const projectId = 'project-a'

  const initialList = await host.call({ action: 'project.template.list', projectId }, 'member') as { contractVersion: 1; projectId: string; templates: Array<{ id: string; title: string; isDefault: boolean; latestRevision: number; deletedAt: string | null; flow?: { nodes: Array<{ id: string; title: string }>; edges: Array<{ from: string; to: string; kind: string }> } }> }
  checkpoint.equal(initialList.contractVersion, 1)
  checkpoint.equal(initialList.projectId, projectId)
  checkpoint.deepEqual(initialList.templates.map(item => item.id).sort(), ['bug', 'default', 'feature'])
  const seededFeature = initialList.templates.find(item => item.id === 'feature')
  checkpoint.equal(seededFeature?.isDefault, true)
  checkpoint.deepEqual(seededFeature?.flow?.nodes.map(node => node.title), ['需求与方案分析', '开发与回归验证', 'PR 审查与合入'])
  checkpoint.equal(seededFeature?.flow?.edges.some(edge => edge.kind === 'rework'), true)
  checkpoint.equal(initialList.templates.find(item => item.id === 'default')?.isDefault, false)
  checkpoint.deepEqual(initialList.templates.find(item => item.id === 'default')?.flow?.nodes.map(node => node.title), ['直接处理'])
  checkpoint.equal(initialList.templates.every(item => item.latestRevision === 1 && item.deletedAt === null), true)
  checkpoint.equal(checkedProjectTemplateDirectory(initialList, projectId).length, 3)
  checkpoint.throws(() => checkedProjectTemplateDirectory({ ...initialList, templates: [{ ...initialList.templates[0], flow: { nodes: [{ id: 'a', title: 'A' }], edges: [{ from: 'a', to: 'a', kind: 'invalid' }] } }] }, projectId), /invalid project template directory entry/)

  const rev1Feature = await host.call({ action: 'project.template.read', projectId, templateId: 'feature' }, 'member') as { id: string; revision: number; source: string; manifest: { nodes: Array<{ id: string; title: string }> } }
  checkpoint.equal(rev1Feature.id, 'feature')
  checkpoint.equal(rev1Feature.revision, 1)
  checkpoint.ok(rev1Feature.source.trimStart().startsWith('{'))

  const flatUpdatedFeature = JSON.stringify({
    id: 'feature',
    title: '需求交付流程',
    category: 'feature',
    nodes: [
      {
        id: 'clarify',
        title: '需求澄清',
        join: 'all',
        roles: { responsible: ['任务负责人'] },
        guidance: ['确认业务目标、范围边界与验收标准'],
        completion: ['需求目标与验收标准已明确'],
        deliverables: [{ key: 'requirement-brief', name: '需求说明', required: false }],
      },
      {
        id: 'implement',
        title: '开发交付',
        roles: { responsible: ['研发工程师'] },
        guidance: ['按需求说明完成开发与自测'],
        completion: ['代码已合入且自测通过'],
      },
    ],
    edges: [
      { id: 'clarify-implement', from: 'clarify', to: 'implement', kind: 'dependency', label: '需求澄清完成后开始开发' },
    ],
  }, null, 2)

  await checkpoint.rejects(host.call({ action: 'project.template.publish', projectId, source: flatUpdatedFeature }, 'member'), /FORBIDDEN|owner/i)
  await checkpoint.rejects(host.call({ action: 'project.template.delete', projectId, templateId: 'bug' }, 'member'), /FORBIDDEN|owner/i)
  await checkpoint.rejects(host.call({ action: 'project.template.set-default', projectId, templateId: 'feature' }, 'member'), /FORBIDDEN|owner/i)

  const rev2Feature = await host.call({
    action: 'project.template.publish',
    projectId,
    source: flatUpdatedFeature,
    expectedRevision: 1,
    operationId: 'op-feature-v2',
  }, 'business-owner') as { id: string; title: string; revision: number; manifest: { nodes: Array<{ id: string; title: string }>; standards: Array<{ id: string; version: string }> } }
  checkpoint.equal(rev2Feature.id, 'feature')
  checkpoint.equal(rev2Feature.title, '需求交付流程')
  checkpoint.equal(rev2Feature.revision, 2)
  checkpoint.equal(rev2Feature.manifest.nodes[0].title, '需求澄清')
  checkpoint.equal(rev2Feature.manifest.standards[0].id, 'feature.standard.clarify')

  const replayed = await host.call({
    action: 'project.template.publish',
    projectId,
    source: flatUpdatedFeature,
    expectedRevision: 1,
    operationId: 'op-feature-v2',
  }, 'business-owner')
  checkpoint.equal(canonical(replayed), canonical(rev2Feature))
  await checkpoint.rejects(host.call({
    action: 'project.template.publish',
    projectId,
    source: flatUpdatedFeature,
    expectedRevision: 2,
    operationId: 'op-feature-v2',
  }, 'business-owner'), /OPERATION_CONFLICT/)

  await checkpoint.rejects(host.call({
    action: 'project.template.publish',
    projectId,
    source: flatUpdatedFeature,
    expectedRevision: 1,
  }, 'business-owner'), /REVISION_CONFLICT/)

  const historicalRev1 = await host.call({ action: 'project.template.read', projectId, templateId: 'feature', revision: 1 }, 'member') as { revision: number; title: string }
  checkpoint.equal(historicalRev1.revision, 1)
  checkpoint.equal(historicalRev1.title, '功能开发')
  const latestFeature = await host.call({ action: 'project.template.read', projectId, templateId: 'feature' }, 'member') as { revision: number; title: string }
  checkpoint.equal(latestFeature.revision, 2)
  checkpoint.equal(latestFeature.title, '需求交付流程')

  const deletedBug = await host.call({ action: 'project.template.delete', projectId, templateId: 'bug', operationId:'delete-bug-once' }, 'business-owner') as { id: string; latestRevision: number; deletedAt: string | null }
  checkpoint.equal(deletedBug.id, 'bug')
  checkpoint.equal(deletedBug.latestRevision, 2)
  checkpoint.ok(deletedBug.deletedAt !== null)

  const afterDelete = await host.call({ action: 'project.template.list', projectId }, 'member') as { templates: Array<{ id: string }> }
  checkpoint.deepEqual(afterDelete.templates.map(item => item.id).sort(), ['default', 'feature'])
  const withDeleted = await host.call({ action: 'project.template.list', projectId, includeDeleted: true }, 'member') as { templates: Array<{ id: string; deletedAt: string | null; flow?: { nodes: Array<{ id: string; title: string }> } }> }
  checkpoint.equal(withDeleted.templates.find(item => item.id === 'bug')?.deletedAt !== null, true)
  checkpoint.deepEqual(withDeleted.templates.find(item => item.id === 'bug')?.flow?.nodes.map(node => node.title), ['定位与根因分析', '修复与回归验证', 'PR 审查与合入'])
  const deletedBugRev1 = await host.call({ action: 'project.template.read', projectId, templateId: 'bug', revision: 1 }, 'member') as { revision: number }
  checkpoint.equal(deletedBugRev1.revision, 1)

  await checkpoint.rejects(host.call({ action: 'project.template.delete', projectId, templateId: 'feature' }, 'business-owner'), /DEFAULT_TEMPLATE_PROTECTED/)
  const deletedDefault = await host.call({ action: 'project.template.delete', projectId, templateId: 'feature', clearDefault: true }, 'business-owner') as { isDefault: boolean; deletedAt: string | null }
  checkpoint.equal(deletedDefault.isDefault, false)
  checkpoint.ok(deletedDefault.deletedAt !== null)

  await checkpoint.rejects(host.call({ action: 'project.template.set-default', projectId, templateId: 'bug' }, 'business-owner'), /NOT_FOUND/)
  const newDefault = await host.call({ action: 'project.template.set-default', projectId, templateId: 'default', operationId:'default-once' }, 'business-owner') as { id: string; isDefault: boolean }
  checkpoint.equal(newDefault.id, 'default')
  checkpoint.equal(newDefault.isDefault, true)

  const alternate=JSON.parse(flatUpdatedFeature);alternate.id='alternate';alternate.title='Alternate'
  await host.call({action:'project.template.publish',projectId,source:JSON.stringify(alternate),expectedRevision:0},'business-owner')
  await host.call({action:'project.template.set-default',projectId,templateId:'alternate',operationId:'default-alternate'},'business-owner')
  await host.call({action:'project.template.set-default',projectId,templateId:'default',operationId:'default-once'},'business-owner')
  const afterReplay=await host.call({action:'project.template.list',projectId}) as any
  checkpoint.equal(afterReplay.templates.find((item:any)=>item.isDefault).id,'alternate','replaying an old receipt cannot overwrite a later default')
  await checkpoint.rejects(host.call({action:'project.template.set-default',projectId,templateId:'alternate',operationId:'default-once'},'business-owner'),/OPERATION_CONFLICT/)
  const revived=JSON.parse(flatUpdatedFeature);revived.id='bug';revived.title='Restored explicitly'
  await host.call({action:'project.template.publish',projectId,source:JSON.stringify(revived),expectedRevision:2},'business-owner')
  const replayDelete=await host.call({action:'project.template.delete',projectId,templateId:'bug',operationId:'delete-bug-once'},'business-owner') as any
  checkpoint.equal(replayDelete.latestRevision,2)
  const activeBug=await host.call({action:'project.template.read',projectId,templateId:'bug'}) as any
  checkpoint.equal(activeBug.deletedAt,null,'replaying a deleted-template receipt cannot delete a later explicit publication')
  checkpoint.equal(activeBug.revision,3)

  host.publicRead()
  await checkpoint.rejects(host.call({ action: 'project.template.list', projectId }, 'outsider'), /FORBIDDEN|membership/i)
  await checkpoint.rejects(host.call({ action: 'project.template.read', projectId, templateId: 'feature' }, 'outsider'), /FORBIDDEN|membership/i)
})
