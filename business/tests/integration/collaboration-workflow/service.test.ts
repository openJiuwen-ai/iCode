// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/pack.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'

caseTest('real Service enforces collaboration template identity, immutable versions, CAS and operation replay', { category: 'unit', reason: 'Real account authorizer, team directory, Service worker and PostgreSQL prove publication access and version persistence.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'collaboration-workflow-service-'))
  const database = `collaboration_${randomUUID().replaceAll('-', '')}`
  const pg = testPgOptions(), admin = new Pool({ connectionString: pg.url, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`)
  await admin.end()
  const url = new URL(pg.url); url.pathname = `/${database}`
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: { url: url.href, maxConnections: 2 } })
  try {
    const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>) => {
      const artifact = join(root, `${componentId}.json`)
      const version = componentId === 'account-access-server' ? '3.1.4' : componentId === 'team-groups-server' ? '2.0.4' : '1.0.0'; await pack(version, artifact)
      const bytes = await readFile(artifact), content = JSON.parse(bytes.toString())
      const release = { componentId, version, dependencies: content.dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: content.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
      const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer management' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      assert.equal(response.status, 200, await response.text())
    }
    await install('account-access-server', packAccountService)
    await install('team-groups-server', packTeamGroupsService)
    await install('collaboration-workflow-server', packCollaborationWorkflowService)
    const call = async (component: string, input: unknown, token?: string) => {
      const response = await fetch(`${app.url}/business/${component}/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() }
    }
    const register = async (name: string) => {
      const answer = await call('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      assert.equal(answer.status, 200)
      return answer.body as { userId: string; accessToken: string }
    }
    const owner = await register('workflow-owner'), member = await register('workflow-member'), outsider = await register('workflow-outsider')
    await configureGroupAdministrators(app.url, 'management', [owner.userId])
    const group = await call('team-groups-server', { action: 'create', name: 'Workflow' }, owner.accessToken)
    assert.equal(group.status, 200)
    const teamId = group.body.id as string
    await install('project-management-server', async (version, file) => {
      await writeFile(file, JSON.stringify({ componentId: 'project-management-server', featureId: 'project-management', pluginScope: { layer: 'business', id: 'project-management' }, version, hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', peerActions: ['project.access.resolve', 'project.list', 'project.membership'], dependencies: [], files: {
        'server.js': `export const version='1.0.0';export default ctx=>ctx.provide('project-management-server',{version:'1.0.0',health:()=>true,call:(input,principal)=>input.action==='project.list'?({contractVersion:1,projects:[{subject:principal.subject,project:{teamId:${JSON.stringify(teamId)},businessOwnerId:${JSON.stringify(owner.userId)}},permissions:{write:principal.subject===${JSON.stringify(owner.userId)}}}]}):({contractVersion:1,projectId:input.projectId,teamId:${JSON.stringify(teamId)},subject:principal.subject,businessOwnerId:${JSON.stringify(owner.userId)},access:'member',rolesRevision:0,roleIds:principal.subject===${JSON.stringify(owner.userId)}?['owner']:['member'],capabilities:principal.subject===${JSON.stringify(owner.userId)}?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,manage:principal.subject===${JSON.stringify(owner.userId)}}})})`, 'contract.js': 'export {}'
      } }))
    })

    assert.equal((await call('team-groups-server', { action: 'add-member', groupId: teamId, userId: member.userId }, owner.accessToken)).status, 200)
    const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
    const compiled = validateSource(source); assert.equal(compiled.valid, true)
    if (!compiled.valid) throw new Error('fixture invalid')
    const command = { action: 'shared.template.publish', scope: { teamId }, template: { id: 'feature-delivery', version: '1.0.0' }, operationId: 'publish-1', expectedRevision: 0, source, manifest: compiled.manifest }
    const workflow = (input: unknown, token?: string) => call('collaboration-workflow-server', input, token)

    const authoringScope = { projectId: 'managed-authoring-project', teamId, requestId: 'managed-authoring' }
    const reserve = { action: 'authoring.reserve', ...authoringScope, instruction: 'Create a reviewable draft', basis: { source, manifest: compiled.manifest, expectedRevision: 0 } }
    const deniedAuthoring = await workflow(reserve, member.accessToken)
    assert.equal(deniedAuthoring.status, 403, JSON.stringify(deniedAuthoring.body))
    const authoring = await workflow(reserve, owner.accessToken)
    assert.equal(authoring.status, 200, JSON.stringify(authoring.body)); assert.equal(authoring.body.createdBy, owner.userId)
    assert.equal((await workflow(reserve, owner.accessToken)).body.basisSha256, authoring.body.basisSha256)
    const draftCommand = { action: 'draft.save', ...authoringScope, source, manifest: compiled.manifest, expectedDraftRevision: 0, operationId: 'worker-draft-one' }
    assert.equal((await workflow(draftCommand, member.accessToken)).status, 403)
    const savedDraft = await workflow(draftCommand, owner.accessToken)
    assert.equal(savedDraft.status, 200, JSON.stringify(savedDraft.body)); assert.equal(savedDraft.body.draft.revision, 1)
    assert.equal((await workflow(draftCommand, owner.accessToken)).body.replayed, true)
    const draftRead = await workflow({ action: 'authoring.get', ...authoringScope }, owner.accessToken)
    assert.equal(draftRead.body.draft.source, source)
    assert.equal((await workflow({ action: 'template.list', projectId: authoringScope.projectId, teamId }, owner.accessToken)).body.templates.length, 3, 'returned draft does not publish a project template')
    const scoped = { ...command, action: 'template.publish', scope: undefined, teamId, projectId: authoringScope.projectId }
    delete scoped.scope
    assert.equal((await workflow(scoped, owner.accessToken)).status, 400, 'the old project publication API cannot create hidden definitions')
    assert.equal((await workflow({ ...scoped, projectId: undefined }, owner.accessToken)).status, 400, 'the old team publication API is also retired')
    assert.equal((await workflow(command)).status, 401)
    assert.equal((await workflow({ ...command, principal: { subject: owner.userId } }, member.accessToken)).status, 400)
    assert.equal((await workflow(command, member.accessToken)).status, 403)
    assert.equal((await workflow(command, outsider.accessToken)).status, 403)
    const badManifest = structuredClone(compiled.manifest); badManifest.title = 'forged'
    assert.equal((await workflow({ ...command, manifest: badManifest }, owner.accessToken)).status, 400)
    const first = await workflow(command, owner.accessToken)
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.ownerId, owner.userId); assert.equal(first.body.revision, 1)
    assert.deepEqual((await workflow(command, owner.accessToken)).body, first.body, 'identical operation returns the committed receipt')
    assert.equal((await workflow({ ...command, expectedRevision: 1 }, owner.accessToken)).status, 409, 'an operation cannot be reused for changed content')
    assert.equal((await workflow({ ...command, operationId: 'overwrite', expectedRevision: 1 }, owner.accessToken)).status, 409, 'published versions remain immutable')
    const next = { ...command, template: { ...command.template, version: '1.1.0' }, operationId: 'publish-2' }
    assert.equal((await workflow(next, owner.accessToken)).status, 409, 'stale revision rejects')
    const duplicate = await Promise.all([1, 2].map(() => workflow({ ...next, expectedRevision: 1 }, owner.accessToken)))
    assert.ok(duplicate.every(result => result.status === 200 && result.body.revision === 2)); assert.deepEqual(duplicate[0].body, duplicate[1].body)
    const listed = await workflow({ action: 'shared.template.list', scope: { teamId } }, member.accessToken)
    const versions = listed.body.templates.filter((item: { template: { id: string } }) => item.template.id === command.template.id)
    assert.equal(versions.length, 2); assert.ok(versions.every((item: { seriesRevision: number }) => item.seriesRevision === 2))
    const legacy = await workflow({ action: 'template.list', teamId, projectId: authoringScope.projectId }, owner.accessToken)
    assert.equal(legacy.body.templates.some((item: { template: { id: string } }) => item.template.id === command.template.id), false, 'all new publications use the shared directory')
    const fixed = await workflow({ action: 'shared.template.read', scope: { teamId }, template: command.template }, member.accessToken)
    const { seriesRevision, ...fixedVersion } = fixed.body
    assert.equal(seriesRevision, 2); assert.deepEqual(fixedVersion, first.body, 'later heads cannot drift an adopted fixed version')
    assert.equal((await workflow({ action: 'shared.template.read', scope: { teamId: 'another-team' }, template: command.template }, owner.accessToken)).status, 403)
    assert.equal((await workflow({ ...command, expectedRevision: 2, template: { ...command.template, version: '1.2.0' }, operationId: 'other-owner' }, member.accessToken)).status, 403)
    const changedSource = source.replace('推进工作并提交可确认的成果', '不同标准内容'), changed = validateSource(changedSource)
    assert.equal(changed.valid, true)
    if (changed.valid) assert.equal((await workflow({ ...command, template: { ...command.template, version: '1.2.0' }, operationId: 'bad-standard', expectedRevision: 2, source: changedSource, manifest: changed.manifest }, owner.accessToken)).status, 409)
    const racing = await Promise.all(['1.2.0', '1.3.0'].map((version, index) => workflow({ ...command, template: { ...command.template, version }, operationId: `race-${index}`, expectedRevision: 2 }, owner.accessToken)))
    assert.deepEqual(racing.map(result => result.status).sort(), [200, 409])
    assert.equal((await call('team-groups-server', { action: 'remove-member', groupId: teamId, userId: member.userId }, owner.accessToken)).status, 200)
    assert.equal((await workflow({ action: 'shared.template.read', scope: { teamId }, template: command.template }, member.accessToken)).status, 403, 'explicit target scope checks current membership')
    await configureGroupAdministrators(app.url, 'management', [])
    assert.deepEqual((await workflow(command, owner.accessToken)).body, first.body, 'definition ownership retains its exact receipt')
    assert.equal((await workflow({ ...command, template: { ...command.template, version: '2.0.0' }, operationId: 'owner-after-revocation', expectedRevision: 3 }, owner.accessToken)).status, 200)
    assert.equal((await workflow({ action: 'template.read', teamId, projectId: authoringScope.projectId, template: { id: 'builtin.task.default', version: '1.0.0' } }, owner.accessToken)).status, 200, 'fixed legacy task bases remain readable')
    assert.equal((await workflow({ action: 'definition.validate', source }, owner.accessToken)).body.valid, true, 'pure validation does not require publication authority')
    const edit = await workflow({ action: 'definition.edit', baseRevision: 1, before: compiled.manifest, source: source.replace("'develop', '开发'", "'develop', '实现'") }, owner.accessToken)
    assert.equal(edit.status, 200); assert.equal(edit.body.validation.valid, true)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
    const cleanup = new Pool({ connectionString: pg.url, max: 1 })
    try { await cleanup.query(`DROP DATABASE "${database}" WITH (FORCE)`) } finally { await cleanup.end() }
  }
})
