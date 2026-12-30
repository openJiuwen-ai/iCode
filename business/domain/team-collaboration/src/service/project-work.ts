// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, tableName } from './portable.js'
import type { WorkCommandReference } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { BusinessGuidance } from '../../contracts/contract.js'
import { checkedProjectWorkCommand, type ProjectWork, type ProjectWorkCommand, type ProjectWorkContext, type ProjectWorkSelection, type ProjectWorkLink } from '../../contracts/work.js'
import type { IntakeContext, InputRecord } from '@icode-teams/plugin-sdk/foundation/intake-collaboration'
import { digestOf, now } from './delivery/model.js'
import { projectAccess } from './task-kernel-common.js'
import { fail } from './store.js'

export class ProjectWorkService {
  constructor(
    private readonly database: PluginDatabase,
    private readonly guidance: BusinessGuidance,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {
    if (guidance.componentId !== 'skill-teams-collaboration' || guidance.id !== 'teams-collaboration') throw new Error('Invalid official project work guidance reference')
  }
  async call(raw: unknown, subject: string, peer: CallBusinessPlugin, task: (command: unknown) => Promise<unknown>): Promise<unknown> {
    let c: ProjectWorkCommand
    try { c = checkedProjectWorkCommand(raw) } catch (error) { return fail(400, error instanceof Error ? error.message : 'Invalid project work') }
    const access = await projectAccess(peer, subject, c.projectId)
    if (!access.permissions.loadContext) fail(403,'Project work requires current membership')
    const selection = async (s: ProjectWorkSelection) => {
      await links(s.objects??[])
      for(let offset=0;offset<s.inputs.length;offset+=4){
        const outcomes=await Promise.allSettled(s.inputs.slice(offset,offset+4).map(async ref=>{
          if (this.hasPeerPlugin && !this.hasPeerPlugin('requirement-intake-server')) return fail(503, 'requirement-intake-server is not available')
          const record=await peer('requirement-intake-server',{action:'collaboration.input.get',contractVersion:1,projectId:c.projectId,input:ref}) as InputRecord
          if(record.projectId!==c.projectId||digestOf(record.ref)!==digestOf(ref))fail(409,'Project work fixed input mismatch')
        }))
        for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason
      }
      if (s.sourceIds.length > 0 && this.hasPeerPlugin && !this.hasPeerPlugin('requirement-intake-server')) return fail(503, 'requirement-intake-server is not available')
      for (const sourceId of s.sourceIds) await peer('requirement-intake-server', {action:'collaboration.input.list',contractVersion:1,projectId:c.projectId,sourceId})
    }
    const links = async (refs: ProjectWorkLink[]) => {
      for (const ref of refs) {
        if (ref.kind === 'mission') {
          fail(400, 'Mission work references have been replaced by the unified task contract', 'contract-removed')
        } else if (ref.kind === 'task') {
          const result = await task({contractVersion:1,action:'task.view.get',scope:{projectId:c.projectId,taskId:ref.id}}) as {task:{revision:number}}
          if (!result?.task || result.task.revision < ref.revision) fail(409,'Task link revision is unavailable')
        } else {
          if (this.hasPeerPlugin && !this.hasPeerPlugin('requirement-intake-server')) return fail(503, 'requirement-intake-server is not available')
          const context = await peer('requirement-intake-server',{action:'collaboration.discussion.get',contractVersion:1,projectId:c.projectId,discussionId:ref.id}) as IntakeContext
          if(context.subject !== subject || context.discussion.revision < ref.revision) fail(409,'Discussion link revision is unavailable')
        }
      }
    }
    const authorize = async (work: ProjectWork) => {
      if(work.actorId !== subject || work.projectId !== c.projectId) fail(403,'Project work belongs to another subject')
      await selection(work.selection); await links(work.links)
      return work
    }
    const get = async (id: string) => {
      const row = await runSql<{data:ProjectWork}>(this.database, `SELECT data FROM ${tableName(this.database,'project_works')} WHERE project_id=$1 AND id=$2 AND actor_id=$3`, [c.projectId,id,subject])
      return authorize(row.rows[0]?.data ?? fail(404,'Project work not found for current subject'))
    }
    const context = async (s: ProjectWorkSelection, work?: ProjectWork): Promise<ProjectWorkContext> => {
      const projectView = await peer('project-management-server', { action: 'project.get', projectId: c.projectId }) as { subject?: string; project?: { projectId?: string; name?: string; repositories: Array<{repositoryId:string;identity:string}> } }
      if (projectView.subject !== subject || projectView.project?.projectId !== c.projectId) fail(503, 'Project identity changed while preparing work')
      const repositories = projectView.project.repositories
      if (!Array.isArray(repositories) || repositories.some(r => typeof r.repositoryId !== 'string' || typeof r.identity !== 'string')) fail(503, 'Invalid shared repository collection')
      const labels = repositories.map(r => ({ id:r.repositoryId, identity:r.identity }))
      const summary = JSON.stringify(labels)
      const repositoryContext = summary.length <= 2200 ? summary : `${repositories.length} configured repositories; read business projects get --project ${c.projectId} --json for their complete identities`
      const tasks = await Promise.all((s.objects ?? []).filter(ref => ref.kind === 'task').map(async ref => {
        const view = await task({ contractVersion: 1, action: 'task.context.get', scope: { projectId: c.projectId, taskId: ref.id } }) as { task: { taskId: string; revision: number; title: string; status: string; requirementRevision: number; flowRevision: number }; requirement: { goal?: unknown; scope?: unknown; completionCriteria?: unknown } }
        if (view.task?.taskId !== ref.id || view.task.revision < ref.revision) fail(409, 'Task context identity changed')
        const requirements = Object.fromEntries((['goal', 'scope', 'completionCriteria'] as const).flatMap(key => {
          const value = view.requirement?.[key]
          return typeof value === 'string' && value.length <= 2000 ? [[key, value]] : []
        }))
        let progress: { content: Array<{ id: string; scope: string }>; hasMore: boolean; scanned: number } | undefined
        if (s.objects?.length === 1) {
          const content: Array<{ id: string; scope: string }> = [], cursors = new Set<string>()
          let cursor: string | undefined, hasMore = false
          for (let page = 0; page < 4; page++) {
            const result = await task({ contractVersion: 1, action: 'content.list', scope: { projectId: c.projectId, taskId: ref.id }, input: { kind: 'progress', order: 'oldest', limit: 20, ...(cursor ? { cursor } : {}) } }) as { content: Array<{ id: string; scope: string }>; hasMore: boolean; nextCursor: string | null }
            if (!Array.isArray(result.content) || typeof result.hasMore !== 'boolean') fail(503, 'Task progress listing is invalid')
            content.push(...result.content); hasMore = result.hasMore
            if (!hasMore) break
            if (!result.nextCursor || cursors.has(result.nextCursor)) fail(503, 'Task progress cursor did not advance')
            cursor = result.nextCursor; cursors.add(cursor)
          }
          progress = { content: hasMore ? [] : content.slice(-5), hasMore, scanned: content.length }
        }
        const entries = progress ? await Promise.all(progress.content.map(async item => {
          const value = await task({ contractVersion: 1, action: 'content.get', scope: { projectId: c.projectId, taskId: ref.id }, input: { kind: 'progress', id: item.id, version: 1 } }) as { content: { id: string; scope: string; actorId: string; body: { text?: unknown } } }
          if (value.content?.id !== item.id) fail(409, 'Task progress identity changed')
          const text = value.content.body?.text
          if (typeof text !== 'string') fail(503, 'Task progress content is invalid')
          return { id: item.id, scope: value.content.scope, actorId: value.content.actorId, ...(text.length <= 1000 ? { text } : { textAvailableVia: 'content.get' }) }
        })) : undefined
        return { taskId: view.task.taskId, title: view.task.title, status: view.task.status, revision: view.task.revision, requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision,
          requirements, requirementAvailableVia: 'task.context.get',
          ...(progress ? { progress: { entries, ...(progress.hasMore ? { scanComplete: false, scanned: progress.scanned, latestAvailableVia: 'content.list' } : { scanComplete: true, order: 'latest-five', earlierEntriesOmitted: Math.max(0, progress.scanned - 5) }) } } : {}) }
      }))
      let panorama: { tasks: unknown[]; hasMore: boolean; nextCursor: string | null } | undefined
      if (!s.objects?.length && s.stage === 'content' && !s.inputs.length && !s.sourceIds.length) {
        const page = await task({ contractVersion: 1, action: 'task.list', scope: { projectId: c.projectId }, input: { limit: 20 } }) as { tasks: Array<{ projectId: string; taskId: string; title: string; status: string; revision: number; ownerId: string }>; hasMore: boolean; nextCursor: string | null }
        if (!Array.isArray(page.tasks) || typeof page.hasMore !== 'boolean' || page.hasMore && typeof page.nextCursor !== 'string' || page.tasks.some(item => item.projectId !== c.projectId || typeof item.taskId !== 'string' || typeof item.title !== 'string')) fail(503, 'Project task panorama identity changed')
        panorama = { tasks: page.tasks.map(item => ({ taskId: item.taskId, ...(item.title.length <= 200 ? { title: item.title } : { titleExcerpt: item.title.slice(0, 200), titleAvailableVia: 'task.context.get' }), status: item.status, revision: item.revision, ownerId: item.ownerId })), hasMore: page.hasMore, nextCursor: page.nextCursor }
      }
      if (!(await projectAccess(peer, subject, c.projectId)).permissions.loadContext) fail(403, 'Project membership changed during context preparation')
      const boundedTasks = JSON.stringify(tasks)
      if (Buffer.byteLength(boundedTasks) > 16_000) fail(413, 'Selected task summaries exceed the work context limit; select fewer tasks')
      const scope = {projectId:c.projectId,...(work?{workId:work.workId}:{selection:s})}
      return {contractVersion:1,subject,guidance:this.guidance,context:{
        summary: [
          `项目：${projectView.project.name ?? '当前项目'}`,
          ...tasks.flatMap(item => [`任务：${item.title}`, ...Object.entries(item.requirements).map(([key, value]) => `${({goal:'目标',scope:'范围',completionCriteria:'完成条件'} as Record<string,string>)[key]}：${value}`), ...(item.progress?.entries ?? []).flatMap(entry => 'text' in entry ? [`近期进展：${entry.text}`] : [])]),
          ...(work?.continuation ? [`已有进展：${work.continuation.slice(0, 1000)}`] : []),
          work?.purpose ? `本次目标：${work.purpose}` : '查看项目进展，讨论需求，查找或创建任务。',
          '先了解当前背景，简要说明接下来可推进的事项。',
        ].join('\n\n'),
        details:`Project ${projectView.project.name ?? c.projectId}; repositories ${repositoryContext}. ${tasks.length ? `Task scope (bounded summary; use task.context.get for complete current requirements and flow): ${boundedTasks}.` : panorama ? `Project task panorama (background only; task.list continues any remaining pages): ${JSON.stringify(panorama)}. No task or node was selected.` : 'Project scope; no task or node was selected.'} Project stage: ${s.stage}. Fixed selected objects: ${JSON.stringify(s.objects??[])}. ${work?.purpose ?? 'Inspect current project scope and find actionable matters.'}\n${work?`Project work ${work.workId}; read its current revision and saved continuation through the authorized work get command. Saved continuation: ${work.continuation}`:'Opening this panel does not create a work item, discussion or task.'}\nUse the Teams CLI to inspect or create tasks when the user asks; task.create returns the real task identity and its initial node. Do not invent a task or node, start a node, publish private chat, or attach a node round merely by opening this session. Use task.context.get and content.list/get for task-level inspection; to record work progress, select or create a task, locate an explicitly chosen target node, read node.context.get, and submit progress through progress.append. Use registered business CLI reads to inspect sources, exact inputs, discussions, tasks and versions. Preserve the fixed entry selection and save meaningful progress immediately and before normal exit. A newly opened native session continues saved business context; it does not recover unsaved chat.`,
        sources:s.inputs.map(ref=>({componentId:'requirement-intake',kind:'input',id:`${c.projectId}/${ref.sourceId}/${ref.inputId}`,revision:{kind:'object-revision',value:ref.digest}})),basis:[],
        guidance:[{componentId:this.guidance.componentId,kind:'business-guidance',id:this.guidance.id}],skills:[],
        reads:[...(s.objects??[]).flatMap<WorkCommandReference>(ref=>ref.kind==='discussion'?[{componentId:'requirement-intake',commandId:'intake-discussion-get',values:{'project-id':c.projectId,data:JSON.stringify({discussionId:ref.id})}}]:ref.kind==='task'?[{componentId:'team-collaboration',commandId:'unified-task-read',values:{kind:'task.context.get',input:JSON.stringify({scope:{projectId:c.projectId,taskId:ref.id}})}},{componentId:'team-collaboration',commandId:'unified-task-read',values:{kind:'content.list',input:JSON.stringify({scope:{projectId:c.projectId,taskId:ref.id},input:{kind:'progress',limit:20}})}}]:[]),{componentId:'team-collaboration',commandId:'project-work-read',values:{kind:work?'get':'context',input:JSON.stringify(scope)}},
          ...(!this.hasPeerPlugin || this.hasPeerPlugin('requirement-intake-server')
            ? [
                {componentId:'requirement-intake',commandId:'intake-source-list',values:{'project-id':c.projectId}},
                {componentId:'requirement-intake',commandId:'intake-discussion-list',values:{'project-id':c.projectId}},
              ]
            : []),
          {componentId:'team-collaboration',commandId:'unified-task-read',values:{kind:'task.list',input:JSON.stringify({scope:{projectId:c.projectId},input:{limit:20}})}}],
        returns:work?[{componentId:'team-collaboration',commandId:'project-work-write',values:{kind:'update','operation-id':`work-update:${work.workId}:${work.revision}`,input:JSON.stringify({projectId:c.projectId,workId:work.workId,expectedRevision:work.revision,links:work.links,continuation:work.continuation})}}]:[]}}
    }
    if(c.action==='project.work.context'){await selection(c.selection);return context(c.selection)}
    if(c.action==='project.work.list'){
      const rows=await runSql<{data:ProjectWork}>(this.database, `SELECT data FROM ${tableName(this.database,'project_works')} WHERE project_id=$1 AND actor_id=$2 AND ($3${this.database.dialect==='postgres'?'::uuid':''} IS NULL OR id>$3) ORDER BY id LIMIT $4`, [c.projectId,subject,c.after??null,c.limit+1])
      const items=[];for(const row of rows.rows.slice(0,c.limit))items.push(await authorize({...row.data,attempts:row.data.attempts.slice(-1)}))
      return {contractVersion:1,subject,items,...(rows.rows.length>c.limit?{nextAfter:items.at(-1)!.workId}:{})}
    }
    const existing=c.action==='project.work.reserve'?undefined:await get(c.workId)
    if(c.action==='project.work.get') return {work:existing,...await context(existing!.selection,existing)}
    if(!access.permissions.contribute) fail(403,'Project work contribution permission is required')
    if(c.action==='project.work.reserve') await selection(c.selection)
    if(c.action==='project.work.update') await links(c.links)
    const replay=await runSql<{digest:string;result:{result:ProjectWork}}>(this.database, `SELECT digest,result FROM ${tableName(this.database,'project_work_operations')} WHERE project_id=$1 AND actor_id=$2 AND operation_id=$3`, [c.projectId,subject,c.operationId])
    if(replay.rows[0]) await authorize(replay.rows[0].result.result)
    return this.database.transaction(async tx=>{
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['project-work',subject,c.projectId])])
      const old=await runSql<{digest:string;result:unknown}>(tx, `SELECT digest,result FROM ${tableName(tx,'project_work_operations')} WHERE project_id=$1 AND actor_id=$2 AND operation_id=$3`, [c.projectId,subject,c.operationId])
      if(old.rows[0]){if(old.rows[0].digest!==digestOf(c))fail(409,'Project work operation content changed');return old.rows[0].result}
      const row=await runSql<{data:ProjectWork}>(tx, `SELECT data FROM ${tableName(tx,'project_works')} WHERE project_id=$1 AND id=$2 AND actor_id=$3`, [c.projectId,c.workId,subject])
      let work=row.rows[0]?.data
      if((work?.revision??0)!==c.expectedRevision)fail(409,'Project work revision conflict')
      if(c.action==='project.work.reserve'){
        if(work||c.expectedRevision!==0)fail(409,'Project work identity already exists')
        work={provenance:'client-reported-local-handle',workId:c.workId,projectId:c.projectId,actorId:subject,revision:1,purpose:c.purpose,reservedRequestId:c.requestId,selection:c.selection,links:c.selection.objects??[],continuation:'',attempts:[],bindingDigest:c.bindingDigest,...(c.clientNodeId?{clientNodeId:c.clientNodeId}:{}),createdAt:now(),updatedAt:now()}
        await runSql(tx, `INSERT INTO ${tableName(tx,'project_works')}(project_id,id,actor_id,data) VALUES($1,$2,$3,$4)`, [c.projectId,c.workId,subject,JSON.stringify(work)])
      }else{
        if(!work)fail(404,'Project work not found')
        if(c.action==='project.work.update'){work!.links=c.links;work!.continuation=c.continuation}
        else{
          if(work!.bindingDigest!==c.bindingDigest||work!.clientNodeId!==c.clientNodeId||c.attempt.localReference.clientNodeId!==c.clientNodeId)fail(403,'Project work service or device binding changed')
          const request=c.attempt.requestId
          await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['project-work-request',subject,c.bindingDigest,c.clientNodeId,request])])
          const used=await runSql<{project_id:string;work_id:string}>(tx, `SELECT project_id,work_id FROM ${tableName(tx,'project_work_requests')} WHERE actor_id=$1 AND binding_digest=$2 AND node_id=$3 AND request_id=$4`, [subject,c.bindingDigest,c.clientNodeId??'',request])
          if(used.rows[0]&&(used.rows[0].project_id!==c.projectId||used.rows[0].work_id!==c.workId))fail(409,'Project work request already belongs to another work')
          const prior=work!.attempts.find(a=>a.requestId===request)
          if(prior&&(prior.requestDigest!==c.attempt.requestDigest||digestOf(prior.mode)!==digestOf(c.attempt.mode)||digestOf(prior.localReference)!==digestOf(c.attempt.localReference)))fail(409,'Project work request digest or identity changed')
          if(prior&&(Date.parse(c.attempt.observedAt)<Date.parse(prior.observedAt)||prior.launch==='confirmed'&&c.attempt.launch!=='confirmed'||prior.launch==='failed'&&c.attempt.launch!=='failed'||prior.association.status==='saved'&&digestOf(prior.association)!==digestOf(c.attempt.association)))fail(409,'Project work observation cannot regress')
          if(c.attempt.association.status==='saved'&&(c.attempt.association.id!==work!.workId||c.attempt.launch!=='confirmed'))fail(409,'Project work saved association requires its confirmed identity')
          if(!prior&&work!.attempts.length>=128)fail(413,'Project work attempt capacity exceeded')
          if(c.attempt.mode.kind==='continue'&&(!work!.attempts.some(a=>a.requestId===(c.attempt.mode as {receiptId:string}).receiptId&&a.launch==='confirmed'&&a.association.status==='saved')||c.attempt.mode.associationId!==c.workId))fail(409,'Project work continuation requires original confirmed attempt')
          if(prior)work!.attempts[work!.attempts.indexOf(prior)]=c.attempt;else work!.attempts.push(c.attempt)
          if(!used.rows[0])await runSql(tx, `INSERT INTO ${tableName(tx,'project_work_requests')}(actor_id,binding_digest,node_id,request_id,project_id,work_id) VALUES($1,$2,$3,$4,$5,$6)`, [subject,c.bindingDigest,c.clientNodeId??'',request,c.projectId,c.workId])
        }
        work!.revision++;work!.updatedAt=now()
        await runSql(tx, `UPDATE ${tableName(tx,'project_works')} SET data=$3 WHERE project_id=$1 AND id=$2`, [c.projectId,c.workId,JSON.stringify(work)])
      }
      const result={contractVersion:1,operationId:c.operationId,result:work}
      await runSql(tx, `INSERT INTO ${tableName(tx,'project_work_operations')}(project_id,actor_id,operation_id,digest,result) VALUES($1,$2,$3,$4,$5)`, [c.projectId,subject,c.operationId,digestOf(c),JSON.stringify(result)])
      return result
    })
  }
}

export function registerProjectWorkModule(ctx:import('@deepseek-ai/cordis').Context,database:PluginDatabase,guidance:BusinessGuidance,version:string,hasPeerPlugin?:(componentId:string)=>boolean){
  const service=new ProjectWorkService(database,guidance,hasPeerPlugin)
  return {call:(raw:unknown,subject:string,peer:CallBusinessPlugin,task:(command:unknown)=>Promise<unknown>)=>ctx.observe.run('collab.project-work.call',{componentId:'team-collaboration-server',version,'business.scope':'team-collaboration'},()=>service.call(raw,subject,peer,task))}
}
