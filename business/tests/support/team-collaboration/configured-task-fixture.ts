// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { normalizeFlow } from '../../../domain/team-collaboration/src/service/task-kernel-flow.js'

export async function configuredTaskFixture(database: PluginDatabase, teamId: string) {
  if (database.dialect === 'postgres') await database.query(`CREATE TABLE IF NOT EXISTS task_configuration_project_adoptions (project_id text PRIMARY KEY, legacy_revision integer NOT NULL, catalog_digest text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL, adopted_at timestamptz NOT NULL DEFAULT now())`)
  const versions = new Map<string, any>(), digest = 'a'.repeat(64)
  return {
    prepare(taskId: string, input: any) {
      const {nodeId,nodeTitle,ownerId,flow:requested,typeKey:_typeKey,...rest}=input
      const flow=normalizeFlow(requested?.nodes ?? [{nodeId,title:nodeTitle,required:true,ownerId:ownerId ?? 'owner'}],requested?.edges ?? [])
      const id=`fixture.${taskId}`
      const standards=flow.nodes.map(node=>({id:`standard.${node.nodeId}`,version:'1.0.0',...(node.nodeType?{nodeType:node.nodeType}:{}),purpose:'work',roles:{responsible:[],participants:[],confirmers:[]},inputs:{},outputs:{},configuration:{},guidance:node.instructions?[node.instructions]:[],completion:[],confirmation:[],display:{icon:'',fields:[]}}))
      const manifest={schemaVersion:1,id,title:'Test workflow',taskTypes:['default'],standards,nodes:flow.nodes.map(node=>({id:node.nodeId,title:node.title,standard:{id:`standard.${node.nodeId}`,version:'1.0.0'},configuration:{},join:node.join,inputs:{}})),edges:flow.edges,source:{language:'collaboration-ts-v1',sha256:digest},manifestSha256:digest}
      versions.set(id,{contractVersion:1,template:{id,version:'1.0.0'},revision:1,ownerId:'owner',source:'fixture source',manifest,publishedAt:'2026-01-01T00:00:00Z'})
      return {...rest,flow:{nodes:requested?.nodes ?? [{nodeId,title:nodeTitle,required:true,ownerId:ownerId ?? 'owner'}],edges:requested?.edges ?? []},templateRef:{kind:'project',id,version:'1',manifestSha256:digest,nodeMapping:flow.nodes.map(node=>({templateNodeId:node.nodeId,nodeId:node.nodeId}))}}
    },
    peer(input: any) {
      if (input.action==='project.template.read') {
        const value=versions.get(input.templateId)
        if(!value)throw Object.assign(new Error('project template not found'),{status:404,code:'not-found'})
        return {...value,projectId:input.projectId,id:input.templateId,title:value.manifest.title,revision:1,deletedAt:null}
      }
      if (input.action==='project.template.list') return {contractVersion:1,projectId:input.projectId,templates:[...versions.entries()].map(([id,value])=>({projectId:input.projectId,id,title:value.manifest.title,latestRevision:1,manifestSha256:digest,isDefault:false,deletedAt:null,updatedBy:'owner',updatedAt:'2026-01-01T00:00:00Z'}))}
      if (input.action==='shared.template.read') return versions.get(input.template.id)
      if (input.action==='definition.validate') return {valid:true,diagnostics:[],manifest:input.manifest}
      throw new Error(`unexpected workflow action ${input.action}`)
    },
  }
}
