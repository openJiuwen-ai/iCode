// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { taskKernelCliCommand } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packSessionManagementServer } from '../../../domain/session-management/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { newWorkflow, workflowSource, trialCreateInput } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

flowTest('authenticated members synchronize one task across concurrent service calls and revocation', { category: 'business', timeout: 120000 }, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'unified-task-host-'))
  const databaseName = `task_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const records: TelemetryRecord[] = []
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let created = false
  const witness = bindObservedOperation(flow, () => records, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId: 'team-collaboration-server' }, { name: 'service.business.call', componentId: 'team-collaboration-server' }], checkpoints: { request: { event: 'operation.completed', attributes: { name: 'collab.task.task.view.get' } } } })
  try {
    await witness.checkpoint('request', async (a: Assertions) => {
      await admin.query(`CREATE DATABASE "${databaseName}"`); created = true
      const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${databaseName}`
      const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
      app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: { url: pgUrl.href, maxConnections: 8 }, recordTelemetry: record => records.push(record),
        objectStorage: { schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'task-host-test/' } }, bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 },
          'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        } },
      })
      const call = async (componentId: string, input: unknown, token?: string) => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
        const response = await fetch(`${app!.url}/business/${componentId}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as any }
      }
      const ok = async (component: string, input: unknown, token?: string) => {
        const response = await call(component, input, token); a.equal(response.status, 200, JSON.stringify(response.body)); return response.body
      }
      const packs = [
        ['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService], ['project-management-server', packProjectManagementService],
        ['data-platform-server', packDataPlatformServer], ['session-management-server', packSessionManagementServer], ['team-collaboration-server', packTeamCollaborationService],
      ] as const
      const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>, selectedVersion?: string) => {
        const version = selectedVersion ?? (componentId === 'account-access-server' ? '4.0.15' : componentId === 'team-groups-server' ? '2.0.4' : componentId === 'project-management-server' ? '1.0.7' : componentId === 'collaboration-workflow-server' ? '1.0.26' : '1.0.0')
        const file = join(root, `${componentId}.json`)
        const historical = componentId === 'collaboration-workflow-server' && version === '1.0.4' ? process.env.ICODE_TEST_WORKFLOW_104_ARTIFACT : undefined
        if (!historical) await pack(version, file)
        const bytes = await readFile(historical ?? file), artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown; hostApi: string; peerActions?: string[] }
        if (historical) a.equal(artifact.peerActions?.includes('shared.template.digest') ?? false, false)
        const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response: Response = await fetch(`${app!.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        a.equal(response.status, 200, await response.text())
      }
      for (const [componentId, pack] of packs) await install(componentId, pack)
      const register = (name: string) => ok('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      const owner = await register('task-owner'), alice = await register('task-alice'), bob = await register('task-bob'), outsider = await register('task-outsider')
      await configureGroupAdministrators(app.url, 'management', [owner.userId])
      a.equal((await call('team-collaboration-server', { action: 'workspace.create', name: 'Existing workspace' }, owner.accessToken)).status, 400, 'retired legacy workspace commands fail explicitly with 400')
      a.equal((await call('team-collaboration-server', { action: 'workspace.list' }, owner.accessToken)).status, 400, 'retired legacy workspace.list fails explicitly with 400')
      const team = await ok('team-groups-server', { action: 'create', name: 'Task team' }, owner.accessToken)
      for (const member of [alice, bob]) {
        await ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      }
      const projectId = randomUUID(), taskId = randomUUID()
      await ok('project-management-server', { action: 'project.create', projectId, teamId: team.id, operationId: 'project-create', definition: { name: 'Tasks', description: '', businessOwnerId: owner.userId, visibility: 'public', repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [] } }, owner.accessToken)
      const taskCall = (action: string, scope: object, token: string, fields: object = {}) => call('team-collaboration-server', { contractVersion: 1, action, scope, ...fields }, token)
      const taskOk = async (action: string, scope: object, token: string, fields: object = {}) => {
        const response = await taskCall(action, scope, token, fields); a.equal(response.status, 200, JSON.stringify(response.body)); return response.body
      }
      const scope = { projectId, taskId }, nodeScope = { ...scope, nodeId: 'analysis' }
      const beforeInitialization = await taskCall('task.create', { projectId, taskId: randomUUID() }, alice.accessToken, { operationId: 'before-initialize', input: { title:'新任务', goal:'完成目标', completionCriteria:'有结果' } })
      a.equal(beforeInitialization.status, 503, JSON.stringify(beforeInitialization.body))
      const missingTemplateScope = { projectId, taskId: randomUUID() }
      const missingTemplate = await taskCall('task.create', missingTemplateScope, alice.accessToken, { operationId: 'missing-template', input: {
        title: 'Template trial', goal: 'Try a published template', completionCriteria: 'Review', purpose: 'template-trial', trialBasis: { participantIds: [alice.userId], materials: [], directory: null },
        templateRef: { id: 'template', version: '1.0.0', manifestSha256: 'a'.repeat(64), nodeMapping: [{ templateNodeId: 'work', nodeId: 'work' }] },
        flow: { nodes: [{ nodeId: 'work', title: 'Work', required: true }], edges: [] },
      } })
      a.equal(missingTemplate.status, 503, 'an absent optional workflow provider rejects the template operation')
      a.equal((await taskCall('operation.get', { projectId }, alice.accessToken, { input: { operationId: 'missing-template' } })).status, 404)
      await install('collaboration-workflow-server', packCollaborationWorkflowService, '1.0.25')
      const oldProvider = await taskCall('task.create', {projectId,taskId:randomUUID()}, alice.accessToken, {operationId:'old-provider',input:{title:'旧版本校验',goal:'完成目标',completionCriteria:'有结果'}})
      a.equal(oldProvider.status,503)
      await install('collaboration-workflow-server', packCollaborationWorkflowService, '1.0.26')
      const effective = await call('team-collaboration-server', {contractVersion:1,action:'task.configuration.effective',projectId}, alice.accessToken)
      a.equal(effective.status,200); a.equal(effective.body.source,'project-template'); a.deepEqual(effective.body.entries.map((entry:any)=>entry.typeId).sort(), ['bug','default','feature'])
      a.equal(effective.body.teamId, team.id); a.deepEqual(effective.body.permissions, { manage: false }); a.equal(effective.body.projectRevision, 0)
      a.equal((await taskCall('task.configuration.type.get', {}, owner.accessToken, { typeId:'default' })).status,422,'retired type catalog cannot remain a second configuration source')
      const publicEffective=await call('team-collaboration-server',{contractVersion:1,action:'task.configuration.effective',projectId},outsider.accessToken)
      a.equal(publicEffective.status,200);a.equal(publicEffective.body.source,'project-template');a.ok(publicEffective.body.entries.every((entry:any)=>entry.templateTitle===undefined))
      const catalog = await ok('collaboration-workflow-server',{action:'project.template.list',projectId},alice.accessToken)
      a.deepEqual(catalog.templates.map((entry:any)=>entry.id).sort(),['bug','default','feature'])
      for (const [typeKey,titles,edgeCount] of [['default',['直接处理'],0],['feature',['需求与方案分析','开发与回归验证','PR 审查与合入'],3],['bug',['定位与根因分析','修复与回归验证','PR 审查与合入'],3]] as const) {
        const defaultScope={projectId,taskId:randomUUID()}
        await taskOk('task.create',defaultScope,alice.accessToken,{operationId:`default-${typeKey}`,input:{title:'默认任务',goal:'完成目标',completionCriteria:'有结果',typeKey}})
        const created=await taskOk('task.view.get',defaultScope,alice.accessToken);a.equal(created.nodes.length,titles.length);a.deepEqual(created.flow.nodes.map((node:any)=>node.title),[...titles]);a.equal(created.flow.edges.length,edgeCount)
        const adopted=effective.body.entries.find((entry:any)=>entry.typeId===typeKey)
        a.equal(created.policy.configuration.type.typeRevision,1);a.equal(created.task.templateRef.manifestSha256,adopted.template.manifestSha256)
        const current=await ok('collaboration-workflow-server',{action:'project.template.read',projectId,templateId:typeKey},alice.accessToken)
        const fixed={...current,template:{id:current.id,version:String(current.revision)}}
        const defaultTrialScope={projectId,taskId:randomUUID()}, input={...trialCreateInput(fixed,'项目模板试运行','验证输入','核对完整流程',owner.userId,typeKey,undefined,true),templateRef:{...trialCreateInput(fixed,'项目模板试运行','验证输入','核对完整流程',owner.userId,typeKey,undefined,true).templateRef,kind:'project'}}
        await taskOk('task.create',defaultTrialScope,owner.accessToken,{operationId:`default-trial-${typeKey}`,input})
        const trial=await taskOk('task.view.get',defaultTrialScope,owner.accessToken);a.equal(trial.task.purpose,'template-trial');a.deepEqual(trial.flow.nodes.map((node:any)=>node.title),[...titles]);a.equal(trial.flow.edges.length,edgeCount)
        for(const node of fixed.manifest.nodes){const context=await taskOk('node.context.get',{...defaultTrialScope,nodeId:node.id},owner.accessToken);a.deepEqual(context.templateNode.standard,fixed.manifest.standards.find((standard:any)=>standard.id===node.standard.id&&standard.version===node.standard.version))}
      }
      const retired=await taskCall('task.configuration.application.replace',{teamId:team.id,projectId},owner.accessToken,{operationId:'retired-application',input:{expectedRevision:0,entries:[]}})
      a.equal(retired.status,422)
      const originalDefault=await ok('collaboration-workflow-server',{action:'project.template.read',projectId,templateId:'feature'},owner.accessToken)
      await ok('collaboration-workflow-server',{action:'project.template.delete',projectId,templateId:'feature',clearDefault:true},owner.accessToken)
      const disabled=await taskCall('task.create',{projectId,taskId:randomUUID()},alice.accessToken,{operationId:'disabled-default',input:{title:'无默认模板时创建',goal:'目标',completionCriteria:'结果'}})
      a.equal(disabled.status,422)
      await ok('collaboration-workflow-server',{action:'project.template.publish',projectId,source:originalDefault.source,expectedRevision:2,setDefault:true},owner.accessToken)

      const handoffScope = { projectId, taskId: randomUUID() }
      await taskOk('task.create', handoffScope, alice.accessToken, { operationId: 'handoff-create', input: { title: 'Three-node handoff', goal: 'Fix the bug', scope: 'Reported bug', completionCriteria: 'Regression passes', typeKey: 'bug' } })
      const handoffBefore = await taskOk('task.view.get', handoffScope, alice.accessToken)
      const handoffFirst = handoffBefore.nodes.find((node: any) => node.title === '定位与根因分析')
      const firstScope = { ...handoffScope, nodeId: handoffFirst.nodeId }
      const firstExpected = { taskRevision: handoffBefore.task.revision, nodeRevision: handoffFirst.revision, roundId: handoffFirst.round.roundId }
      await taskOk('node.start', firstScope, alice.accessToken, { operationId: 'handoff-start', expected: firstExpected, input: {} })
      await taskOk('result.submit', firstScope, alice.accessToken, { operationId: 'handoff-result', input: { resultId: 'handoff-result', roundId: handoffFirst.round.roundId, text: 'Found the cause', requirementRevision: 1, flowRevision: 1 } })
      const material = { materialId: 'handoff-material', version: 1 }
      await taskOk('task.material.reference', handoffScope, owner.accessToken, { operationId: 'handoff-material', input: { ...material, kind: 'url', name: 'Issue', url: 'https://example.org/issue' } })
      const transferInput = { ownerId: bob.userId, reason: 'Continue the original task' }
      const transfer = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.owner.transfer', 'operation-id': 'handoff-owner', input: JSON.stringify({ scope: handoffScope, expected: { taskRevision: handoffBefore.task.revision }, input: transferInput }) } })
      const transferAs = (token: string, command = transfer) => call('team-collaboration-server', command, token)
      a.equal((await transferAs(bob.accessToken)).status, 403)
      a.equal((await transferAs(outsider.accessToken)).status, 403)
      a.equal((await taskCall('task.owner.transfer', handoffScope, alice.accessToken, { ...transfer, input: { ...transferInput, ownerId: outsider.userId } })).status, 400)
      a.equal((await taskCall('task.material.get', handoffScope, bob.accessToken, { input: material })).status, 404)
      const transferred = await ok('team-collaboration-server', transfer, alice.accessToken)
      a.equal(transferred.data.task.ownerId, bob.userId)
      a.equal(transferred.data.task.createdBy, alice.userId)
      a.equal(transferred.data.task.displayKey, handoffScope.taskId)
      const byTaskId = await taskOk('task.list', { projectId }, bob.accessToken, { input: { query: handoffScope.taskId, limit: 10 } })
      a.equal(byTaskId.tasks.some((item: any) => item.taskId === handoffScope.taskId && item.displayKey === handoffScope.taskId && item.match === 'exact-key'), true)
      a.equal(transferred.data.task.revision, handoffBefore.task.revision + 1)
      a.equal(transferred.data.task.status, 'in-progress')
      a.deepEqual(await ok('team-collaboration-server', transfer, alice.accessToken), transferred)
      a.deepEqual(await taskOk('operation.get', { projectId }, alice.accessToken, { input: { operationId: 'handoff-owner' } }), transferred)
      a.equal((await transferAs(alice.accessToken, { ...transfer, input: { ...transferInput, reason: 'different payload' } } as typeof transfer)).status, 409)
      a.equal((await transferAs(owner.accessToken, { ...transfer, operationId: 'handoff-stale' } as typeof transfer)).status, 409)
      a.equal((await taskCall('task.owner.transfer', handoffScope, alice.accessToken, { operationId: 'handoff-former-owner', expected: { taskRevision: transferred.data.task.revision }, input: { ownerId: owner.userId, reason: 'No longer allowed' } })).status, 403)
      const decision = await taskOk('task.decision.get', handoffScope, bob.accessToken, { input: { decisionId: transferred.data.reference.decisionId } })
      a.equal(decision.decision.actorId, alice.userId)
      a.deepEqual(decision.decision.body, { previousOwnerId: alice.userId, ...transferInput })
      a.equal((await taskCall('task.material.get', handoffScope, alice.accessToken, { input: material })).status, 404)
      a.equal((await taskOk('task.material.get', handoffScope, bob.accessToken, { input: material })).material.createdBy, owner.userId)
      const mine = async (user: typeof bob) => (await taskOk('task.list', { projectId }, user.accessToken, { input: { ownerId: user.userId, limit: 100 } })).tasks.some((task: any) => task.taskId === handoffScope.taskId)
      a.equal(await mine(alice), false); a.equal(await mine(bob), true)
      const unchangedResult = await taskOk('content.get', handoffScope, bob.accessToken, { input: { kind: 'result', id: 'handoff-result' } })
      a.equal(unchangedResult.content.actorId, alice.userId)
      const basis = await taskOk('node.list', handoffScope, alice.accessToken, { input: { limit: 10 } })
      a.deepEqual(basis.nodes.map((node: any) => node.ownerId), [alice.userId, alice.userId, alice.userId])
      const selected = basis.nodes.map((node: any) => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId }))
      const assignmentInput = { ownerId: bob.userId, reason: 'Transfer all three nodes', expectedNodes: selected }
      const handoffNodes = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.nodes.assign', 'operation-id': 'handoff-nodes', input: JSON.stringify({ scope: handoffScope, expected: { taskRevision: basis.task.revision }, input: assignmentInput }) } })
      const staleNodes = [selected[0], { ...selected[1], nodeRevision: selected[1].nodeRevision + 1 }, selected[2]]
      a.equal((await taskCall('task.nodes.assign', handoffScope, alice.accessToken, { ...handoffNodes, operationId: 'handoff-stale-nodes', input: { ...assignmentInput, expectedNodes: staleNodes } })).status, 409)
      a.equal((await taskCall('task.nodes.assign', handoffScope, alice.accessToken, { ...handoffNodes, operationId: 'handoff-duplicate-nodes', input: { ...assignmentInput, expectedNodes: [selected[0], selected[0]] } })).status, 400)
      a.equal((await taskCall('task.nodes.assign', handoffScope, alice.accessToken, { ...handoffNodes, operationId: 'handoff-outsider-nodes', input: { ...assignmentInput, ownerId: outsider.userId } })).status, 400)
      a.deepEqual((await taskOk('node.list', handoffScope, alice.accessToken, { input: { limit: 10 } })).nodes, basis.nodes)
      const batchReceipt = await ok('team-collaboration-server', handoffNodes, alice.accessToken)
      a.deepEqual(await ok('team-collaboration-server', handoffNodes, alice.accessToken), batchReceipt)
      a.equal(batchReceipt.data.task.revision, transferred.data.task.revision)
      a.deepEqual(batchReceipt.data.nodes.map((node: any) => [node.nodeId, node.ownerId, node.revision, node.round.roundId]), selected.map((node: any) => [node.nodeId, bob.userId, node.nodeRevision + 1, node.roundId]))
      const completedBasis = batchReceipt.data.nodes.find((node: any) => node.nodeId === handoffFirst.nodeId)
      const complete = { expected: { taskRevision: batchReceipt.data.task.revision, nodeRevision: completedBasis.revision, roundId: completedBasis.round.roundId }, input: { resultRefs: [{ resultId: 'handoff-result', version: 1 }], reason: 'Review prior result', analysisConfirmation: { flowRevision: batchReceipt.data.task.flowRevision } } }
      a.equal((await taskCall('node.complete', firstScope, alice.accessToken, { ...complete, operationId: 'handoff-complete-denied' })).status, 403)
      await taskOk('node.complete', firstScope, bob.accessToken, { ...complete, operationId: 'handoff-complete' })
      const afterComplete = await taskOk('node.list', handoffScope, alice.accessToken, { input: { limit: 10 } })
      a.equal((await taskCall('task.nodes.assign', handoffScope, alice.accessToken, { operationId: 'handoff-closed-node', expected: { taskRevision: afterComplete.task.revision }, input: { ...assignmentInput, ownerId: alice.userId, expectedNodes: afterComplete.nodes.map((node: any) => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })) } })).status, 409)
      a.deepEqual((await taskOk('node.list', handoffScope, bob.accessToken, { input: { limit: 10 } })).nodes, afterComplete.nodes)
      const restoredByManager = await taskOk('task.owner.transfer', handoffScope, owner.accessToken, { operationId: 'handoff-business-owner', expected: { taskRevision: afterComplete.task.revision }, input: { ownerId: alice.userId, reason: 'Manager confirmed' } })
      a.equal(restoredByManager.data.task.ownerId, alice.userId)
      const handoffDecisions = await taskOk('task.decisions.list', handoffScope, bob.accessToken, { input: { limit: 20 } })
      a.equal(handoffDecisions.items.filter((item: any) => item.kind === 'assignment').length, 3)
      a.equal(handoffDecisions.items.filter((item: any) => item.kind === 'task-owner-transfer').length, 2)
      const typeScope = { projectId, taskId: randomUUID() }
      await taskOk('task.create', typeScope, alice.accessToken, { operationId: 'type-task-create', input: { title: 'Existing task classification', goal: 'Preserve the existing work', completionCriteria: 'Reviewed' } })
      const typeBefore = await taskOk('task.view.get', typeScope, alice.accessToken)
      const typeCommand = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.type.change', 'operation-id': 'type-via-cli', input: JSON.stringify({ scope: typeScope, expected: { taskRevision: typeBefore.task.revision }, input: { typeKey: 'bug', reason: 'Correct task classification' } }) } })
      a.equal((await call('team-collaboration-server', typeCommand, bob.accessToken)).status, 403, 'non-owner member cannot bypass the Task Owner or project Owner type-change decision')
      const typeChanged = await ok('team-collaboration-server', typeCommand, alice.accessToken)
      a.equal(typeChanged.data.task.taskId, typeBefore.task.taskId); a.equal(typeChanged.data.task.displayKey, typeBefore.task.taskId)
      const typeAfter = await taskOk('task.context.get', typeScope, bob.accessToken)
      a.equal(typeAfter.task.typeKey, 'bug'); a.equal(typeAfter.task.typeName,effective.body.entries.find((entry:any)=>entry.typeId==='bug').name); a.equal(typeAfter.policy.configuration.type.typeId, 'bug')
      a.deepEqual(typeAfter.flow, typeBefore.flow); a.deepEqual(typeAfter.nodes, typeBefore.nodes); a.deepEqual(typeAfter.task.templateRef, typeBefore.task.templateRef)
      a.deepEqual(await ok('team-collaboration-server', typeCommand, alice.accessToken), typeChanged)
      a.equal((await taskCall('task.type.preview', typeScope, outsider.accessToken, { input: { typeKey: 'feature' } })).status, 403)
      await taskOk('progress.append', { ...typeScope, nodeId: typeBefore.nodes[0].nodeId }, alice.accessToken, { operationId: 'type-task-progress', input: { entryId: 'type-progress', roundId: typeBefore.nodes[0].round.roundId, text: 'Recorded before a node starts', requirementRevision: 1, flowRevision: 1 } })
      const typePreview = await taskOk('task.type.preview', typeScope, owner.accessToken, { input: { typeKey: 'feature' } })
      a.equal(typePreview.hasExecutionRecords, true)
      const typeAdoption = { operationId: 'type-template-adoption', expected: { taskRevision: typePreview.taskRevision }, input: { typeKey: 'feature', reason: 'Explicitly replace the current flow', configuration: typePreview.configuration, defaultTemplate: typePreview.defaultTemplate } }
      a.equal((await taskCall('task.type.change', typeScope, owner.accessToken, typeAdoption)).status, 422)
      typeAdoption.input.defaultTemplate = { ...typeAdoption.input.defaultTemplate, confirmRetirement: true }
      await taskOk('task.type.change', typeScope, owner.accessToken, typeAdoption)
      const adoptedType = await taskOk('task.context.get', typeScope, alice.accessToken)
      a.equal(adoptedType.task.taskId, typeBefore.task.taskId); a.equal(adoptedType.task.started, false); a.equal(adoptedType.task.typeKey, 'feature')
      a.equal(adoptedType.work.recentProgress[0].id, 'type-progress'); a.deepEqual(adoptedType.flow.templateRef, typePreview.templateRef)
      a.deepEqual(adoptedType.nodes.map((node: any) => [node.nodeId, node.title]).sort(), typePreview.flow.nodes.map((node: any) => [node.nodeId, node.title]).sort()); a.deepEqual(adoptedType.flow.edges, typePreview.flow.edges)
      const historicalTypeNode = await taskOk('node.get', { ...typeScope, nodeId: typeBefore.nodes[0].nodeId }, owner.accessToken, { input: {} })
      a.equal(historicalTypeNode.node.active, false); a.equal(historicalTypeNode.node.round.roundId, typeBefore.nodes[0].round.roundId)
      const typeProposalId = randomUUID()
      await taskOk('task.type.propose', typeScope, alice.accessToken, { operationId: 'member-type-proposal', expected: { taskRevision: adoptedType.task.revision }, input: { typeKey: 'bug', reason: 'Reclassify after reviewing the work', proposalId: typeProposalId } })
      await taskOk('task.change.decide', typeScope, owner.accessToken, { operationId: 'owner-type-decision', expected: { taskRevision: adoptedType.task.revision }, input: { proposalId: typeProposalId, decision: 'accept', reason: 'Reviewed member classification' } })
      a.equal((await taskOk('task.view.get', typeScope, bob.accessToken)).task.typeKey, 'bug')
      const backToDefaultPreview = await taskOk('task.type.preview', typeScope, owner.accessToken, { input: { typeKey: 'default' } })
      await taskOk('task.type.change', typeScope, owner.accessToken, { operationId: 'type-back-to-default', expected: { taskRevision: backToDefaultPreview.taskRevision }, input: { typeKey: 'default', reason: 'Switch back to direct general task', configuration: backToDefaultPreview.configuration, defaultTemplate: { ...backToDefaultPreview.defaultTemplate, confirmRetirement: true } } })
      const backToDefaultView = await taskOk('task.context.get', typeScope, bob.accessToken)
      a.equal(backToDefaultView.task.typeKey, 'default')
      a.equal(backToDefaultView.nodes.length, 1)
      a.deepEqual(backToDefaultView.nodes.map((node: any) => node.title), backToDefaultPreview.flow.nodes.map((node: any) => node.title))
      const definition = newWorkflow('host-template'), source = workflowSource(definition)
      const compiled = await ok('collaboration-workflow-server', { action: 'definition.validate', source }, owner.accessToken)
      a.equal(compiled.valid, true)
      const ownerEligibility=await ok('team-collaboration-server',{contractVersion:1,action:'task.configuration.effective',projectId},owner.accessToken)
      const memberEligibility=await ok('team-collaboration-server',{contractVersion:1,action:'task.configuration.effective',projectId},alice.accessToken)
      a.equal(ownerEligibility.permissions.manage, true); a.equal(memberEligibility.permissions.manage, false)
      const shared = { action:'shared.template.publish', scope:{}, template:{id:definition.id,version:'1.0.0'}, expectedRevision:0, operationId:'host-shared-publish', source, manifest:compiled.manifest }
      a.equal((await call('collaboration-workflow-server', shared, alice.accessToken)).status,403)
      a.equal((await call('collaboration-workflow-server', shared, outsider.accessToken)).status,403)
      const sharedPublished = await ok('collaboration-workflow-server', shared, owner.accessToken)
      a.equal(sharedPublished.ownerId,owner.userId)
      const otherProjectId = randomUUID()
      const otherProjectDefinition = { name:'Other owner project', description:'', businessOwnerId:bob.userId, visibility:'team', repository:{ repositoryId:'primary', remoteUrl:'https://github.com/Example-Org/Sample-Project.git', identity:'github.com/Example-Org/Sample-Project' }, resources:[] }
      await ok('project-management-server', { action:'project.create', projectId:otherProjectId, teamId:team.id, operationId:'other-owner-project', definition:otherProjectDefinition }, owner.accessToken)
      const otherEligibility=await ok('team-collaboration-server',{contractVersion:1,action:'task.configuration.effective',projectId:otherProjectId},bob.accessToken)
      a.equal(otherEligibility.permissions.manage, true)
      a.equal((await call('collaboration-workflow-server', { ...shared, template:{...shared.template,version:'2.0.0'}, expectedRevision:1, operationId:'other-project-owner-update' }, bob.accessToken)).status,403)

      a.equal((await call('collaboration-workflow-server', { ...shared, template:{...shared.template,version:'2.0.0'}, expectedRevision:1, operationId:'member-update' }, alice.accessToken)).status,403)
      const historicalTemplate = { contractVersion: 1 as const, projectId, teamId: team.id, template: { id: definition.id, version: '1.0.0' }, revision: 1, source, manifest: compiled.manifest, publishedBy: owner.userId, publishedAt: '2026-11-07T00:00:00.000Z' }
      const historicalDatabase = new Pool({ connectionString: pgUrl.href, max: 1 })
      try {
        await historicalDatabase.query(`WITH existing_head AS (
          INSERT INTO collaboration_workflow.project_templates(project_id,id,revision) VALUES($1,$2,1) RETURNING id
        ) INSERT INTO collaboration_workflow.project_template_versions(project_id,id,version,record)
          SELECT $1,id,$3,$4::jsonb FROM existing_head`, [projectId, definition.id, '1.0.0', JSON.stringify(historicalTemplate)])
      } finally { await historicalDatabase.end() }
      const trialScope = { projectId, taskId: randomUUID() }
      const trialInput = trialCreateInput(historicalTemplate, 'Real template trial', 'Exercise published workflow', 'Result verified', owner.userId)
      await taskOk('task.create', trialScope, owner.accessToken, { operationId: 'host-template-trial', input: trialInput })
      const trial = await taskOk('task.view.get', trialScope, owner.accessToken)
      a.equal(trial.task.purpose, 'template-trial'); a.equal(trial.nodes.length, 1)
      a.equal((await taskCall('task.view.get', trialScope, outsider.accessToken)).status, 404)
      const ordinaryTemplateScope = { projectId, taskId: randomUUID() }
      const ordinaryInput = { ...trialInput, purpose: 'ordinary' as const }; delete (ordinaryInput as { trialBasis?: unknown }).trialBasis
      a.equal((await taskCall('task.create', ordinaryTemplateScope, owner.accessToken, { operationId: 'old-project-template', input: ordinaryInput })).status, 400)
      const projectDefinition = async (id:string, title:string) => {
        const item = newWorkflow(`host-project-${id}`); item.title = title
        const source = workflowSource(item), validation = await ok('collaboration-workflow-server', { action:'definition.validate', source }, owner.accessToken)
        a.equal(validation.valid, true)
        return ok('collaboration-workflow-server',{action:'project.template.publish',projectId,source,expectedRevision:0,operationId:`publish-${id}`},owner.accessToken)
      }
      const memberDefinition = newWorkflow('host-member-owned'), memberSource = workflowSource(memberDefinition), memberValidation = await ok('collaboration-workflow-server', { action:'definition.validate', source:memberSource }, alice.accessToken)
      const memberPublish = { action:'shared.template.publish', scope:{teamId:team.id,projectId}, template:{id:memberDefinition.id,version:'1.0.0'}, expectedRevision:0, operationId:'member-publish', source:memberSource, manifest:memberValidation.manifest }
      a.equal((await call('collaboration-workflow-server', memberPublish, alice.accessToken)).status, 403)
      a.equal((await ok('collaboration-workflow-server', memberPublish, owner.accessToken)).ownerId, owner.userId)
      a.equal((await call('collaboration-workflow-server', { ...memberPublish, operationId:'other-owner-update', expectedRevision:1 }, alice.accessToken)).status, 403)
      const projectSource=newWorkflow('member-type');projectSource.title='项目分类'
      const publication={action:'project.template.publish',projectId,source:workflowSource(projectSource),expectedRevision:0,operationId:'project-type'}
      a.equal((await call('collaboration-workflow-server',publication,alice.accessToken)).status,403)
      const projectPublished=await ok('collaboration-workflow-server',publication,owner.accessToken);a.equal(projectPublished.revision,1)
      projectSource.title='Owner 更新'
      const update={...publication,source:workflowSource(projectSource),expectedRevision:1,operationId:'project-type-update'}
      const currentType=await ok('collaboration-workflow-server',update,owner.accessToken)
      a.equal(currentType.title,'Owner 更新');a.equal(currentType.revision,2);a.equal(currentType.publishedBy,owner.userId)
      const memberRead=await ok('collaboration-workflow-server',{action:'project.template.read',projectId,templateId:projectSource.id},alice.accessToken)
      a.deepEqual(memberRead,currentType)
      a.deepEqual(await ok('collaboration-workflow-server',update,owner.accessToken),currentType)
      a.equal((await call('collaboration-workflow-server',{...update,operationId:'stale-template-update'},owner.accessToken)).status,409)
      a.equal((await call('collaboration-workflow-server',{...update,expectedRevision:2,operationId:'member-template-update'},alice.accessToken)).status,403)
      a.equal((await taskCall('task.configuration.application.replace',{teamId:team.id,projectId},alice.accessToken,{operationId:'member-apply',input:{expectedRevision:0,entries:[]}})).status,422)
      const analysisTemplate=await projectDefinition('analysis','Analysis'), workTemplate=await projectDefinition('work','Work'), assignmentTemplate=await projectDefinition('assignment','Assignment')
      const sharedInput = (published:any, nodeId:string, title:string, goal:string, completionCriteria:string) => ({ title, goal, scope: 'Shared task workflow', completionCriteria, templateRef:{kind:'project',id:published.id,version:String(published.revision),manifestSha256:published.manifest.manifestSha256,nodeMapping:[{templateNodeId:'work',nodeId}]}, flow:{nodes:[{nodeId,title:published.manifest.nodes[0].title,nodeType:'task-analysis',required:true,ownerId:alice.userId}],edges:[]} })
      await taskOk('task.create', ordinaryTemplateScope, owner.accessToken, { operationId: 'host-template-ordinary', input: sharedInput(workTemplate,'work','Ordinary template','Exercise shared workflow','Result verified') })
      a.equal((await taskOk('task.view.get', ordinaryTemplateScope, outsider.accessToken)).task.purpose, 'ordinary')
      const create = { operationId: 'create-task', input: sharedInput(analysisTemplate,'analysis','Shared task','Verify concurrent work','Exact results reviewed') }
      const first = await taskOk('task.create', scope, alice.accessToken, create)
      const replay = await taskOk('task.create', scope, alice.accessToken, create)
      a.deepEqual(replay, first)
      a.equal((await taskCall('task.create', scope, alice.accessToken, { ...create, actor: owner.userId })).status, 400)
      const snapshot = await witness.run(() => taskOk('task.view.get', scope, alice.accessToken))
      a.equal(snapshot.task.revision, 1); a.equal(snapshot.nodes.length, 1)
      const round1 = snapshot.nodes[0].round.roundId
      a.equal((await taskCall('task.context.get', scope, outsider.accessToken)).status, 403)
      const publicSnapshot = await taskOk('task.view.get', scope, outsider.accessToken)
      a.equal(publicSnapshot.task.taskId, taskId)
      a.equal(JSON.stringify(publicSnapshot).includes(root), false)
      a.equal((await taskCall('task.progress.append', scope, bob.accessToken, { operationId: 'retired-task-progress', input: { entryId: 'retired-entry', text: 'Retired task-level progress' } })).status, 400)
      const historicalScope = { projectId, taskId: randomUUID() }
      await taskOk('task.create', historicalScope, alice.accessToken, { operationId: 'historical-progress-task', input: sharedInput(analysisTemplate, 'analysis', 'Historical task progress read compatibility', 'Keep reading legacy node_id IS NULL progress', 'Legacy rows remain readable') })
      const historicalBefore = await taskOk('task.view.get', historicalScope, outsider.accessToken)
      const legacyDb = new Pool({ connectionString: pgUrl.href, max: 1 })
      try {
        const bumped = await legacyDb.query<{ sequence: string; public_sequence: string }>(
          'UPDATE team_collaboration.task_kernel_change_heads SET sequence = sequence + 1, public_sequence = public_sequence + 1 WHERE task_id = $1 RETURNING sequence, public_sequence',
          [historicalScope.taskId],
        )
        const seq = Number(bumped.rows[0].sequence), pubSeq = Number(bumped.rows[0].public_sequence)
        await legacyDb.query(
          `INSERT INTO team_collaboration.task_kernel_content(task_id, id, kind, node_id, round_id, body, actor_id, requirement_revision, flow_revision, change_sequence)
           VALUES($1, 'legacy-task-progress', 'progress', NULL, NULL, $2::jsonb, $3, NULL, NULL, $4)`,
          [historicalScope.taskId, JSON.stringify({ text: 'Legacy task-level progress before consolidation' }), bob.userId, seq],
        )
        await legacyDb.query(
          `INSERT INTO team_collaboration.task_kernel_changes(task_id, sequence, kind, reference, actor_id, visibility, public_sequence)
           VALUES($1, $2, 'task.progress.append', $3::jsonb, $4, 'public', $5)`,
          [historicalScope.taskId, seq, JSON.stringify({ taskId: historicalScope.taskId, scope: 'task', kind: 'progress', id: 'legacy-task-progress', version: 1 }), bob.userId, pubSeq],
        )
      } finally { await legacyDb.end() }
      const legacyList = await taskOk('content.list', historicalScope, outsider.accessToken, { input: { kind: 'progress', limit: 10 } })
      a.deepEqual(legacyList.content.map((item: any) => [item.id, item.scope]), [['legacy-task-progress', 'task']])
      const legacyBody = (await taskOk('content.get', historicalScope, outsider.accessToken, { input: { kind: 'progress', id: 'legacy-task-progress' } })).content
      a.equal(legacyBody.body.text, 'Legacy task-level progress before consolidation'); a.equal(legacyBody.scope, 'task')
      for (const key of ['nodeId', 'roundId', 'requirementRevision', 'flowRevision']) a.equal(Object.hasOwn(legacyBody, key), false)
      const legacySummary = await taskOk('task.summary.get', historicalScope, bob.accessToken)
      a.equal(legacySummary.recentProgress[0].id, 'legacy-task-progress'); a.equal(legacySummary.recentProgress[0].nodeId, null); a.equal(legacySummary.recentProgress[0].roundId, null)
      const legacyTaskContext = await taskOk('task.context.get', historicalScope, bob.accessToken)
      a.equal(legacyTaskContext.work.recentProgress[0].id, 'legacy-task-progress'); a.equal(legacyTaskContext.work.recentProgress[0].nodeId, null)
      const legacyNodeContext = await taskOk('node.context.get', { ...historicalScope, nodeId: 'analysis' }, bob.accessToken)
      a.equal(legacyNodeContext.work.recentProgress[0].id, 'legacy-task-progress'); a.equal(legacyNodeContext.work.recentProgress[0].nodeId, null)
      const legacyChanges = await taskOk('task.changes.list', historicalScope, outsider.accessToken, { input: { cursor: historicalBefore.snapshotCursor, limit: 10 } })
      a.ok(legacyChanges.changes.some((change: any) => change.kind === 'task.progress.append' && change.reference.id === 'legacy-task-progress'))

      const nodeProgress = { operationId: 'node-progress-one', input: { entryId: 'node-progress-entry', roundId: round1, text: 'Coordination update', requirementRevision: 1, flowRevision: 1 } }
      const progressReceipt = await taskOk('progress.append', nodeScope, bob.accessToken, nodeProgress)
      a.deepEqual(progressReceipt.data.reference, { taskId, nodeId: 'analysis', roundId: round1, kind: 'progress', id: 'node-progress-entry', version: 1 })
      a.deepEqual(await taskOk('progress.append', nodeScope, bob.accessToken, nodeProgress), progressReceipt)
      a.equal((await taskCall('progress.append', nodeScope, bob.accessToken, { ...nodeProgress, input: { ...nodeProgress.input, text: 'Changed payload' } })).status, 409)
      a.equal((await taskCall('progress.append', nodeScope, bob.accessToken, { operationId: 'new-operation', input: nodeProgress.input })).status, 409)
      a.equal((await taskCall('progress.append', scope, bob.accessToken, { operationId: 'task-scope-spoof', input: nodeProgress.input })).status, 400)
      a.equal((await taskCall('progress.append', nodeScope, bob.accessToken, { operationId: 'round-missing', input: { entryId: 'missing-round', text: 'No round' } })).status, 400)
      a.equal((await taskCall('progress.append', nodeScope, outsider.accessToken, { operationId: 'public-write', input: { entryId: 'public', roundId: round1, text: 'No write', requirementRevision: 1, flowRevision: 1 } })).status, 403)
      const operationReceipt = await taskOk('operation.get', { projectId }, bob.accessToken, { input: { operationId: 'node-progress-one' } })
      a.deepEqual(operationReceipt, progressReceipt)
      await taskOk('progress.append', nodeScope, bob.accessToken, { operationId: 'node-progress-correction', input: { entryId: 'node-progress-correction', roundId: round1, text: 'Correction to the earlier update', requirementRevision: 1, flowRevision: 1 } })
      const firstPage = await taskOk('content.list', scope, outsider.accessToken, { input: { kind: 'progress', limit: 1 } })
      a.equal(firstPage.hasMore, true);a.equal(firstPage.content[0].summary,'Correction to the earlier update');a.equal(firstPage.content[0].summaryTruncated,false)
      const secondPage = await taskOk('content.list', scope, outsider.accessToken, { input: { kind: 'progress', limit: 1, cursor: firstPage.nextCursor } })
      a.deepEqual([...firstPage.content, ...secondPage.content].map((item: any) => [item.id, item.scope]), [['node-progress-correction', 'node'], ['node-progress-entry', 'node']])
      a.equal(secondPage.hasMore, false)
      const progressBody = (await taskOk('content.get', scope, outsider.accessToken, { input: { kind: 'progress', id: 'node-progress-entry' } })).content
      a.equal(progressBody.body.text, 'Coordination update'); a.equal(progressBody.scope, 'node'); a.equal(progressBody.nodeId, 'analysis'); a.equal(progressBody.roundId, round1)
      const afterProgress = await taskOk('task.view.get', scope, alice.accessToken)
      a.equal(afterProgress.task.status, snapshot.task.status); a.equal(afterProgress.task.started, snapshot.task.started); a.equal(afterProgress.task.revision, snapshot.task.revision)
      a.deepEqual(afterProgress.nodes, snapshot.nodes)
      const publicProgressChanges = await taskOk('task.changes.list', scope, outsider.accessToken, { input: { cursor: publicSnapshot.snapshotCursor, limit: 10 } })
      a.ok(publicProgressChanges.changes.some((change: any) => change.kind === 'progress.append' && change.reference.id === 'node-progress-entry'))
      const start = { operationId: 'start', expected: { taskRevision: 1, nodeRevision: 1, roundId: round1 }, input: {} }
      await taskOk('node.start', nodeScope, alice.accessToken, start)
      const submit = (id: string, roundId: string, nodeId: string, token: string, text: string, requirementRevision = 1, flowRevision = 1) =>
        taskOk('result.submit', { ...scope, nodeId }, token, { operationId: `submit-${id}`, input: { resultId: id, roundId, text, requirementRevision, flowRevision } })
      await Promise.all([submit('alice-result', round1, 'analysis', alice.accessToken, 'Alice contribution'), submit('bob-result', round1, 'analysis', bob.accessToken, 'Bob contribution')])
      const entries = await taskOk('content.list', scope, owner.accessToken, { input: { kind: 'result', limit: 10 } })
      a.deepEqual(entries.content.map((item: any) => item.id).sort(), ['alice-result', 'bob-result'])
      const expected1 = { taskRevision: 1, nodeRevision: 2, roundId: round1 }
      await taskOk('node.action.request', nodeScope, bob.accessToken, { operationId: 'request-complete', expected: expected1, input: { requestId: 'request-one', kind: 'complete', resultRefs: [{ resultId: 'bob-result', version: 1 }], reason: 'Please review', analysisConfirmation: { flowRevision: 1 } } })
      const pending = await taskOk('node.get', nodeScope, owner.accessToken, { input: {} })
      a.equal(pending.node.round.state, 'in-progress')
      const cliDecision = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'node.action.decide', 'operation-id': 'accept-complete', input: JSON.stringify({ scope: nodeScope, expected: expected1, input: { requestId: 'request-one', decision: 'accept', reason: 'Reviewed the selected result', taskGoalAchieved: true, analysisConfirmation: { flowRevision: 1 } } }) } })
      a.equal(cliDecision.action, 'node.action.decide')
      if (cliDecision.action !== 'node.action.decide') throw new Error('unexpected CLI action')
      const completed = await taskOk('node.action.decide', nodeScope, owner.accessToken, { operationId: cliDecision.operationId, expected: cliDecision.expected, input: cliDecision.input })
      a.equal(completed.data.task.status, 'completed'); a.equal(completed.data.task.revision, 2)
      await taskOk('task.reopen', scope, owner.accessToken, { operationId: 'reopen-one', expected: { taskRevision: 2 }, input: { reason: 'Additional work', nodeIds: ['analysis'] } })
      const reopened = await taskOk('task.view.get', scope, owner.accessToken)
      const round2 = reopened.nodes[0].round.roundId
      a.notEqual(round2, round1); a.equal(reopened.task.cycle, 2)
      await taskOk('task.action.request', scope, bob.accessToken, { operationId: 'cancel-request', expected: { taskRevision: 3 }, input: { requestId: 'cancel-one', kind: 'cancel', reason: 'Blocked externally' } })
      const cancelled = await taskOk('task.action.decide', scope, owner.accessToken, { operationId: 'cancel-accept', expected: { taskRevision: 3 }, input: { requestId: 'cancel-one', decision: 'accept', reason: 'Agreed' } })
      a.equal(cancelled.data.task.status, 'cancelled')
      await taskOk('progress.append', nodeScope, bob.accessToken, { operationId: 'late-progress', input: { entryId: 'late', roundId: round1, text: 'Late observation', requirementRevision: 1, flowRevision: 1 } })
      a.equal((await taskOk('task.view.get', scope, owner.accessToken)).task.status, 'cancelled')
      await taskOk('task.reopen', scope, owner.accessToken, { operationId: 'reopen-two', expected: { taskRevision: 4 }, input: { reason: 'Continue', nodeIds: ['analysis'] } })
      const working = await taskOk('task.view.get', scope, owner.accessToken)
      const round3 = working.nodes[0].round.roundId
      await taskOk('task.flow.apply', scope, bob.accessToken, { operationId: 'add-node', expected: { taskRevision: 5 }, input: { reason: 'Dependent implementation', expectedNodes: working.nodes.map((node: any) => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })), nodes: [working.flow.nodes[0], { nodeId: 'implementation', title: 'Implementation', ownerId: bob.userId, required: true, impact: 'keep' }], edges: [{ id: 'analysis-implementation', from: 'analysis', to: 'implementation', kind: 'dependency' }] } })
      const expanded = await taskOk('task.view.get', scope, owner.accessToken)
      a.equal(expanded.task.status, 'in-progress'); a.equal(expanded.task.revision, 6)
      const second = expanded.nodes.find((node: any) => node.nodeId === 'implementation')
      await Promise.all([submit('new-analysis', round3, 'analysis', alice.accessToken, 'Analysis result', 1, 2), submit('new-implementation', second.round.roundId, 'implementation', bob.accessToken, 'Implementation result', 1, 2)])
      const race = await Promise.all([
        taskCall('node.complete', nodeScope, alice.accessToken, { operationId: 'complete-race', expected: { taskRevision: 6, nodeRevision: expanded.nodes.find((node: any) => node.nodeId === 'analysis').revision, roundId: round3 }, input: { resultRefs: [{ resultId: 'new-analysis', version: 1 }], reason: 'Reviewed', analysisConfirmation: { flowRevision: 2 } } }),
        taskCall('task.cancel', scope, owner.accessToken, { operationId: 'cancel-race', expected: { taskRevision: 6 }, input: { reason: 'Cancel concurrently' } }),
      ])
      a.equal(race[1].status, 200); a.ok([200, 409].includes(race[0].status))
      a.equal((await taskOk('task.view.get', scope, owner.accessToken)).task.status, 'cancelled')
      const prepareRace = async (name: string) => {
        const ref = { projectId, taskId: randomUUID() }, node = { ...ref, nodeId: 'work' }
        await taskOk('task.create', ref, alice.accessToken, { operationId: `${name}-create`, input: sharedInput(workTemplate,'work',name,'Exercise concurrency','Review result') })
        const view = await taskOk('task.view.get', ref, owner.accessToken), roundId = view.nodes[0].round.roundId
        await taskOk('result.submit', node, alice.accessToken, { operationId: `${name}-result`, input: { resultId: `${name}-result`, roundId, text: 'Result', requirementRevision: 1, flowRevision: 1 } })
        return { ref, node, roundId, flowNode:view.flow.nodes[0], expected: { taskRevision: 1, nodeRevision: 1, roundId } }
      }
      const flowRace = await prepareRace('flow-race')
      const flowResults = await Promise.all([
        taskCall('node.complete', flowRace.node, alice.accessToken, { operationId: 'flow-race-complete', expected: flowRace.expected, input: { resultRefs: [{ resultId: 'flow-race-result', version: 1 }], reason: 'Reviewed', taskGoalAchieved:true, analysisConfirmation: { flowRevision: 1 } } }),
        taskCall('task.flow.apply', flowRace.ref, owner.accessToken, { operationId: 'flow-race-expand', expected: { taskRevision: 1 }, input: { reason: 'Add required work', expectedNodes: [{ nodeId: 'work', nodeRevision: 1, roundId: flowRace.roundId }], nodes: [flowRace.flowNode, { nodeId: 'new', title: 'New work', ownerId: bob.userId, required: true, impact: 'keep' }], edges: [{ id: 'work-new', from: 'work', to: 'new', kind: 'dependency' }] } }),
      ])
      a.deepEqual(flowResults.map(result => result.status).sort(), [200, 409])
      const flowAfter = await taskOk('task.view.get', flowRace.ref, owner.accessToken)
      if (flowResults[1].status === 200) { a.equal(flowAfter.nodes.length, 2); a.equal(flowAfter.task.status, 'not-started') }
      else { a.equal(flowAfter.nodes.length, 1); a.equal(flowAfter.task.status, 'completed') }
      const assignRace = await prepareRace('assign-race')
      const assignResults = await Promise.all([
        taskCall('node.complete', assignRace.node, alice.accessToken, { operationId: 'assign-race-complete', expected: assignRace.expected, input: { resultRefs: [{ resultId: 'assign-race-result', version: 1 }], reason: 'Reviewed', taskGoalAchieved:true, analysisConfirmation: { flowRevision: 1 } } }),
        taskCall('node.assign', assignRace.node, owner.accessToken, { operationId: 'assign-race-reassign', expected: assignRace.expected, input: { ownerId: bob.userId, reason: 'Transfer work' } }),
      ])
      a.deepEqual(assignResults.map(result => result.status).sort(), [200, 409])
      const assignedAfter = await taskOk('task.view.get', assignRace.ref, owner.accessToken)
      if (assignResults[1].status === 200) { a.equal(assignedAfter.nodes[0].ownerId, bob.userId); a.equal(assignedAfter.task.status, 'not-started') }
      else a.equal(assignedAfter.task.status, 'completed')
      const unstartedFlow = await prepareRace('unstarted-flow')
      await taskOk('task.flow.apply', unstartedFlow.ref, owner.accessToken, { operationId: 'unstarted-flow-expand', expected: { taskRevision: 1 }, input: { reason: 'Add required work before start', expectedNodes: [{ nodeId: 'work', nodeRevision: 1, roundId: unstartedFlow.roundId }], nodes: [unstartedFlow.flowNode, { nodeId: 'new', title: 'New work', ownerId: bob.userId, required: true, impact: 'keep' }], edges: [{ id: 'work-new', from: 'work', to: 'new', kind: 'dependency' }] } })
      const unstartedFlowAfter = await taskOk('task.view.get', unstartedFlow.ref, owner.accessToken)
      a.equal(unstartedFlowAfter.nodes.length, 2); a.equal(unstartedFlowAfter.task.status, 'not-started')
      const doubleRace = await prepareRace('double-race')
      const double = await Promise.all([alice.accessToken, owner.accessToken].map((token, index) => taskCall('node.complete', doubleRace.node, token, { operationId: `double-race-${index}`, expected: doubleRace.expected, input: { resultRefs: [{ resultId: 'double-race-result', version: 1 }], reason: 'Reviewed', taskGoalAchieved:true, analysisConfirmation: { flowRevision: 1 } } })))
      a.deepEqual(double.map(result => result.status).sort(), [200, 409])
      const decisions = await taskOk('task.decisions.list', doubleRace.ref, owner.accessToken, { input: { limit: 20 } })
      a.equal(decisions.items.filter((item: any) => item.kind === 'node-complete').length, 1)
      const staleFlow = await prepareRace('stale-flow')
      const expectedNodes = [{ nodeId: 'work', nodeRevision: 1, roundId: staleFlow.roundId }]
      const flowChange = { reason: 'Expand', expectedNodes, nodes: [staleFlow.flowNode, { nodeId: 'later', title: 'Later', ownerId: bob.userId, required: true, impact: 'keep' }], edges: [{ id: 'work-later', from: 'work', to: 'later', kind: 'dependency' }] }
      await taskOk('task.flow.propose', staleFlow.ref, alice.accessToken, { operationId: 'flow-propose', expected: { taskRevision: 1 }, input: { ...flowChange, proposalId: 'proposal-one' } })
      await taskOk('node.assign', staleFlow.node, owner.accessToken, { operationId: 'flow-reassign', expected: staleFlow.expected, input: { ownerId: bob.userId, reason: 'Reassign after proposal' } })
      a.equal((await taskOk('task.view.get', staleFlow.ref, owner.accessToken)).task.status, 'not-started')
      a.equal((await taskCall('task.flow.apply', staleFlow.ref, owner.accessToken, { operationId: 'stale-flow-apply', expected: { taskRevision: 1 }, input: flowChange })).status, 409)
      a.equal((await taskCall('task.requirements.apply', staleFlow.ref, owner.accessToken, { operationId: 'stale-requirements', expected: { taskRevision: 1 }, input: { goal: 'Revised goal', completionCriteria: 'Review new result', reason: 'Change', expectedNodes, impacts: [] } })).status, 409)
      a.equal((await taskCall('task.change.decide', staleFlow.ref, owner.accessToken, { operationId: 'stale-proposal', expected: { taskRevision: 1 }, input: { proposalId: 'proposal-one', decision: 'accept', reason: 'Cannot apply stale basis' } })).status, 409)
      let cursor = snapshot.snapshotCursor, more = true
      const sequences: number[] = []
      while (more) {
        const page = await taskOk('task.changes.list', scope, alice.accessToken, { input: { cursor, limit: 1 } })
        a.ok(page.changes.length <= 1); sequences.push(...page.changes.map((item: any) => item.sequence)); cursor = page.nextCursor; more = page.hasMore
      }
      await ok('team-groups-server', { action: 'create', name: 'Unrelated Team' }, owner.accessToken)
      const unaffected = await taskCall('task.changes.list', scope, alice.accessToken, { input: { cursor, limit: 1 } })
      a.equal(unaffected.status, 200, 'commits in an unrelated team must not invalidate another team task cursor')
      cursor = unaffected.body.nextCursor
      a.ok(sequences.length >= 12); a.deepEqual(sequences, [...new Set(sequences)].sort((x, y) => x - y))
      a.equal((await taskOk('operation.get', { projectId }, alice.accessToken, { input: { operationId: 'create-task' } })).operationId, 'create-task')
      const otherScope = { projectId, taskId: randomUUID() }, otherNode = { ...otherScope, nodeId: 'assignment' }
      await taskOk('task.create', otherScope, alice.accessToken, { operationId: 'assignment-create', input: sharedInput(assignmentTemplate,'assignment','Assignment','Check replay','One result') })
      const otherView = await taskOk('task.view.get', otherScope, alice.accessToken)
      const assignment = { operationId: 'assign-bob', expected: { taskRevision: 1, nodeRevision: 1, roundId: otherView.nodes[0].round.roundId }, input: { ownerId: bob.userId, reason: 'Coordinate' } }
      const assigned = await taskOk('node.assign', otherNode, alice.accessToken, assignment)
      a.equal((await call('team-groups-server', { action: 'remove-member', groupId: team.id, userId: bob.userId }, owner.accessToken)).status, 409, 'project ownership must be transferred before revoking team membership')
      await ok('project-management-server', { action: 'project.update', projectId: otherProjectId, operationId: 'handover-before-revocation', expectedRevision: 1, definition: { ...otherProjectDefinition, businessOwnerId: owner.userId } }, bob.accessToken)
      await ok('team-groups-server', { action: 'remove-member', groupId: team.id, userId: bob.userId }, owner.accessToken)
      a.deepEqual(await taskOk('node.assign', otherNode, alice.accessToken, assignment), assigned, 'a committed receipt survives later changes to the assignee membership')
      a.equal((await call('team-collaboration-server', { action: 'mission.create', projectId, missionId: randomUUID(), operationId: 'old-write' }, owner.accessToken)).status, 400)
      a.equal((await call('team-collaboration-server', { action: 'delivery.task.create', projectId, operationId: 'old-delivery' }, owner.accessToken)).status, 400)
      await ok('team-groups-server', { action: 'remove-member', groupId: team.id, userId: alice.userId }, owner.accessToken)
      const revokedCursor = await taskCall('task.changes.list', scope, alice.accessToken, { input: { cursor, limit: 1 } })
      a.equal(revokedCursor.status, 409)
      a.equal(revokedCursor.body.code, 'snapshot-required', 'business host preserves structured snapshot-required error code on HTTP 409')
      a.equal((await taskCall('task.context.get', scope, alice.accessToken)).status, 403)
      a.equal((await taskCall('operation.get', { projectId }, alice.accessToken, { input: { operationId: 'create-task' } })).status, 403)
      a.equal((await taskCall('progress.append', nodeScope, bob.accessToken, nodeProgress)).status, 403, 'operation replay rechecks current membership')
      a.equal((await taskCall('progress.append', nodeScope, alice.accessToken, { operationId: 'revoked-write', input: { entryId: 'revoked', roundId: round3, text: 'Denied', requirementRevision: 1, flowRevision: 2 } })).status, 403)
    })
  } finally {
    await app?.close()
    if (created) {
      await waitFor(async () => (await admin.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=$1', [databaseName])).rows[0].count as number, count => count === 0, 'test Service database connections closed', 5_000)
      await admin.query(`DROP DATABASE "${databaseName}"`)
    }
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
})
