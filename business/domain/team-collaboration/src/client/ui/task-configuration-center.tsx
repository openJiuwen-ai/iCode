// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ProjectTaskConfigurationDialog, TaskConfigurationBinding } from './assistant-configuration.js'
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Alert, Button, Empty, Select, Tooltip } from 'antd'
import { CodeOutlined, FolderOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { readyUiState, requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { classifyBusinessFailure } from '@icode-teams/plugin-sdk/foundation/identity'
import { teamSelectionState } from '@icode-teams/plugin-sdk/foundation/team-groups'
import { mountReact, Region, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { CommandForm } from '@icode-teams/plugin-sdk/ui/workspace'
import { bindRequestIdentity, contextIdentity, ownerCall, readRequestIdentity, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { projectSelectionState, assertCurrentProjectInput } from '@icode-teams/plugin-sdk/foundation/workspace'

interface Project {id:string;teamId:string;name:string}
export function mountTaskConfigurationCenter(container:HTMLElement,context:UiMountContext) {
  return mountReact(container,context,<TaskConfigurationCenter context={context}/>,{surface:'inherit'})
}
export function mountScopeTaskConfiguration(container:HTMLElement,context:UiMountContext) {
  const input=record(context.regionInput), {teamId,projectId}=input
  if(typeof teamId!=='string'||!teamId||typeof projectId!=='string'||!projectId)throw new Error('任务配置范围无效')
  assertCurrentProjectInput(context,{teamId,projectId})
  return mountReact(container,context,<ScopeConfiguration context={context} teamId={teamId} projectId={projectId}/>,{surface:'inherit'})
}
function ScopeConfiguration({context,teamId,projectId,publishPage=false,headerControls}:{context:UiMountContext;teamId:string;projectId:string;publishPage?:boolean;headerControls?:ReactNode}) {
  const [configurationOpen,setConfigurationOpen]=useState(false),[dirty,setDirty]=useState(false),[templateRefreshVersion,setTemplateRefreshVersion]=useState(0)

  const query=useRead(context,`project-task-config:${teamId}:${projectId}`,async signal=>{
    const input=record(context.regionInput),identity=input.requestIdentity?contextIdentity(context):await readRequestIdentity(context,signal)
    bindRequestIdentity(signal,identity)
    const boundContext={...context,regionInput:{...input,requestIdentity:identity},setDirty(value:boolean){setDirty(value);context.setDirty(value)}}
    const result=versioned(await ownerCall(boundContext,'team-collaboration',{contractVersion:1,action:'task.configuration.effective',projectId},signal))
    if(result.projectId!==projectId||result.teamId!==teamId||result.model!=='project-templates')throw new Error('任务配置响应无效')
    return {boundContext,result}
  })
  return <section aria-label="项目任务配置" style={s.stack}><ReadView state={query.state} retry={query.reload}>{({boundContext,result})=><>
    {headerControls && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-2)', flexWrap: 'wrap', marginBottom: 4 }}>
      <h2 style={{ margin: 0, fontSize: 'var(--ui-font-size-page-title)', fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>任务配置</h2>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {headerControls}
        {record(result.permissions).manage===true && <Button icon={<CodeOutlined aria-hidden="true" />} disabled={dirty} onClick={()=>setConfigurationOpen(true)}>通过 iCode 配置</Button>}
      </div>
    </div>}
    {result.migrationRequired===true&&<Alert type="warning" title="请核对并采用项目模板" description="此项目保存过旧任务配置。采用下方目录后，新任务直接使用项目模板；已有任务、流程和历史保持不变。" action={record(result.permissions).manage===true?<CommandForm context={boundContext} principal={contextIdentity(boundContext).subject} scope={`adopt-project-templates:${projectId}:${String(result.legacyRevision)}:${String(result.catalogDigest)}`} label="采用项目模板" onSaved={query.reload} send={async(_data,operationId,signal)=>ownerCall(boundContext,'team-collaboration',{contractVersion:1,action:'task.configuration.project.adopt',scope:{teamId,projectId},operationId,input:{expectedRevision:result.legacyRevision,catalogDigest:result.catalogDigest}},signal)}>{null}</CommandForm>:undefined}/>}
    {publishPage&&!configurationOpen&&<TaskConfigurationBinding context={boundContext} project={{id:projectId,teamId}} canModify={record(result.permissions).manage===true}/>}
    <Region context={boundContext} target="project.template-library" input={{requestIdentity:contextIdentity(boundContext),teamId,projectId,refreshVersion:templateRefreshVersion,watchExternalChanges:configurationOpen}}/>
    {!headerControls && record(result.permissions).manage===true&&<div style={{display:'flex',justifyContent:'flex-end'}}><Button size="small" icon={<CodeOutlined aria-hidden="true" />} disabled={dirty} onClick={()=>setConfigurationOpen(true)}>通过 iCode 配置</Button></div>}
    {configurationOpen&&<ProjectTaskConfigurationDialog context={boundContext} project={{id:projectId,teamId}} onClose={()=>{setConfigurationOpen(false);setTemplateRefreshVersion(value=>value+1)}}/>}
  </>}</ReadView></section>
}
function TaskConfigurationCenter({context}:{context:UiMountContext}) {
  const state=requireUiState(context)
  const team=useSyncExternalStore(listener=>state.subscribe(teamSelectionState,listener),()=>state.read(teamSelectionState))
  const scope=useSyncExternalStore(listener=>state.subscribe(projectSelectionState,listener),()=>state.read(projectSelectionState))
  const teamKey=team.status==='ready'?JSON.stringify([team.value.identity,team.value.selectionRevision]):team.status
  if (team.status !== 'ready') {
    const retryTeam = <Button onClick={() => {
      void state.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
      })
    }}>重新读取</Button>
    return <main aria-label="任务配置" style={s.stack}>
      {team.status === 'pending'
        ? <Alert type="info" title="正在读取团队…" />
        : classifyBusinessFailure(team).kind === 'offline'
          ? <Alert type="warning" showIcon title="云端服务暂不可达" description={<Tooltip title={team.error}><span>暂无法读取任务配置，请恢复网络后重试。</span></Tooltip>} action={retryTeam} />
          : <Alert type="error" title={team.error || '团队信息不可用'} action={retryTeam} />}
    </main>
  }
  return <TaskConfigurationDirectory context={context} teamKey={teamKey} scope={scope} />
}
function TaskConfigurationDirectory({ context, teamKey, scope }: { context: UiMountContext; teamKey: string; scope: ReturnType<ReturnType<typeof requireUiState>['read']> }) {
  const state = requireUiState(context)
  const [accountEpoch, setAccountEpoch] = useState(0), [selected, setSelected] = useState<string>()
  useEffect(() => { const changed = () => setAccountEpoch(value => value + 1); window.addEventListener('teams-account-state-changed', changed); return () => window.removeEventListener('teams-account-state-changed', changed) }, [])
  const query = useRead(context, `task-configuration-directory:${accountEpoch}:${teamKey}`, async signal => {
    const identity = await readRequestIdentity(context, signal); bindRequestIdentity(signal, identity)
    const selection = readyUiState(state, teamSelectionState), memberTeams = new Set(selection.teams.map(item => item.id))
    const result = versioned(await ownerCall(context, 'project-management', { action: 'project.list' }, signal))
    if (!Array.isArray(result.projects)) throw new Error('项目目录无效')
    const projects: Project[] = result.projects.flatMap(raw => {
      const value = record(raw), project = record(value.project)
      if (value.subject !== identity.subject || typeof project.projectId !== 'string' || typeof project.teamId !== 'string' || typeof project.name !== 'string') throw new Error('项目目录字段无效')
      const isMember = value.access === 'member' || (value.access === undefined && memberTeams.has(project.teamId))
      return isMember ? [{ id: project.projectId, teamId: project.teamId, name: project.name }] : []
    })
    return { identity, projects }
  })
  return <main aria-label="任务配置" style={s.stack}><ReadView state={query.state} retry={query.reload}>{({ identity, projects }) => {
    const project = projects.find(item => item.id === (selected ?? (scope.status === 'ready' ? (scope.value as { scope?: { projectId?: string } }).scope?.projectId : undefined)))
    const projectPicker = <Select aria-label="模板所属项目" showSearch optionFilterProp="label" placeholder="选择项目" prefix={<FolderOutlined aria-hidden="true" style={{ color: 'var(--ui-color-muted)' }} />} style={{ width: 220, maxWidth: '100%' }} value={project?.id} options={projects.map(item => ({ value: item.id, label: item.name }))} onChange={setSelected} />
    return project
      ? <ScopeConfiguration key={JSON.stringify([identity, project.id])} context={{ ...context, regionInput: { requestIdentity: identity } }} projectId={project.id} teamId={project.teamId} publishPage headerControls={projectPicker} />
      : <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-2)', flexWrap: 'wrap', marginBottom: 4 }}>
            <h2 style={{ margin: 0, fontSize: 'var(--ui-font-size-page-title)', fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>任务配置</h2>
            {projectPicker}
          </div>
          <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', padding: '56px 24px' }}><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择项目查看任务模板" /></div>
        </>
  }}</ReadView></main>
}
