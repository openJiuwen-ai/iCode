// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, Button, Card, Empty, Form, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { ExperienceWorkflow, WorkflowLibraryInput, WorkflowLibraryIntent, WorkflowTrialInput, WorkflowTrialIntent } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact, Region, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { copyWorkflow, draftKey, libraryFor, validateWorkflow, saveLibraryDraft, clearLibraryDraft, publishLibraryDraft, proposeLibraryDraft, definitionKey, simulateWorkflowChange, updateLibrary } from './library-state.js'
import { ProjectTemplateLibrary } from './project-template-library.js'
import { LiveWorkflowLibrary } from './workflow-live.js'
import { WorkflowEditor } from '@icode-teams/internal-collab-ui/workflow'

const heading = { height: 52, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '0 16px', margin: 0, borderBottom: '1px solid var(--ui-color-border)' }
function WorkflowLibrary({ context, input }: { context: UiMountContext; input: WorkflowLibraryInput }) {
  const root = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(1300)
  useEffect(() => { const observer = new ResizeObserver(entries => setWidth(entries[0]!.contentRect.width)); observer.observe(root.current!); return () => observer.disconnect() }, [])
  const state = libraryFor(input.teamId)
  useSyncExternalStore(listener => { state.listeners.add(listener); return () => { state.listeners.delete(listener) } }, () => state.revision)
  const [query, setQuery] = useState(''), [selectedId, setSelectedId] = useState(input.purpose === 'edit-instance' || state.versions.some(item => item.id === input.current?.id) ? input.current!.id : state.versions[0]!.id)
  const [version, setVersion] = useState(input.current?.version ?? ''), [workspace, setWorkspace] = useState(input.purpose === 'edit-instance')
  const [mode, setMode] = useState<'version' | 'draft'>('version'), [candidate, setCandidate] = useState<ExperienceWorkflow>()
  const [request, setRequest] = useState('按当前需求展开两路并行工作并汇合成果。'), [simulation, setSimulation] = useState<'expand' | 'revise' | 'remove'>('expand')
  const [errors, setErrors] = useState<string[]>([]), [message, setMessage] = useState(''), [proposalId, setProposalId] = useState<string | null>(null)
  const [trialId, setTrialId] = useState(''), [trialForm, setTrialForm] = useState(false), [trialError, setTrialError] = useState('')
  const [pendingRerun, setPendingRerun] = useState<Extract<WorkflowTrialIntent, { type: 'trial.rerun' }>>()
  const [requirement, setRequirement] = useState(''), [materials, setMaterials] = useState(''), [participants, setParticipants] = useState<string[]>([input.actor.id]), [path, setPath] = useState(input.project?.localPath ?? '')
  const owner = input.access === 'owner', readonly = input.access === 'public', instance = input.purpose === 'edit-instance'
  const versions = state.versions.filter(item => item.id === selectedId)
  const selected = instance ? input.current! : versions.find(item => item.version === version) ?? versions.at(-1)
  const key = `${draftKey(input)}:${selectedId}`, draft = state.drafts[key]
  const current = mode === 'draft' && draft ? draft : selected
  const latest = [...new Map(state.versions.map(item => [item.id, item])).values()]
  const rows = latest.filter(item => `${item.title} ${item.taskTypes.join(' ')} ${item.description}`.toLowerCase().includes(query.toLowerCase()))
  const runs = state.trials.filter(item => item.input.templateId === selectedId && item.input.project.id === input.projectId)
  const run = runs.find(item => item.input.trialId === trialId)
  const validated = !!current && runs.some(item => item.definitionKey === definitionKey(current))
  useEffect(() => { context.setDirty(!!draft && !readonly); return () => context.setDirty(false) }, [context, draft, readonly])
  const emit = (intent: WorkflowLibraryIntent) => context.emitIntent?.(intent)
  const changeDraft = (value: ExperienceWorkflow) => { saveLibraryDraft(state, key, value); setMode('draft'); setErrors([]) }
  const edit = () => { if (!readonly && current) { if (!draft) changeDraft(current); else setMode('draft'); setWorkspace(true); setTrialId('') } }
  const newTemplate = () => {
    const base = copyWorkflow(state.versions[0]!), id = `${input.teamId}:custom-${crypto.randomUUID()}`
    const value = { ...base, id, version: '草稿', title: '新任务流', taskTypes: ['通用'] }
    saveLibraryDraft(state, `${draftKey(input)}:${id}`, value); setSelectedId(id); setMode('draft'); setWorkspace(true); setTrialId(''); setCandidate(undefined)
  }
  const save = () => {
    if (!draft || readonly || candidate) return
    const problems = validateWorkflow(draft); if (problems.length) { setErrors(problems); return }
    if (instance) { emit({ type: owner ? 'workflow.apply' : 'workflow.propose', workflow: copyWorkflow(draft) }); setMessage(owner ? '任务内修改已返回。共享模板保持原版本。' : '任务修改提案已返回，等待业务 Owner 确认。') }
    else if (owner) { const published = publishLibraryDraft(state, draft, proposalId); setSelectedId(published.id); setVersion(published.version); setMessage(`已发布 ${published.title} ${published.version}。仅包含定义，已有任务及试运行记录保持原样。`) }
    else { proposeLibraryDraft(state, draft, input.actor.name); setMessage('修改稿已提交给业务 Owner，当前有效版本保持不变。') }
    clearLibraryDraft(state, key); setMode('version'); setProposalId(null)
  }
  const createTrial = () => {
    if (readonly || !current) return
    const workflow = pendingRerun?.workflow ?? current
    const issues = validateWorkflow(workflow)
    if (issues.length) { setErrors(issues); setTrialError('先修正画布中的定义问题。'); return }
    if (!input.project || !input.members) { setTrialError('试运行缺少项目上下文，请从项目设置重新进入。'); return }
    if (!requirement.trim() || !participants.length || !materials.trim()) { setTrialError('请补齐测试需求、输入材料和参与成员。'); return }
    if (!path.trim() || !path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) { setTrialError('请补齐本机绝对工作目录。'); return }
    const trial: WorkflowTrialInput = { schema: 'project-workflow-trial-v1', project: { ...input.project, localPath: path.trim() }, access: input.access, actor: input.actor, members: input.members, scene: input.scene ?? 'normal', workflow: copyWorkflow(workflow), trialId: crypto.randomUUID(), templateId: selectedId, basis: pendingRerun ? `重跑 · ${pendingRerun.trialId}` : mode === 'draft' ? `草稿 · ${new Date().toLocaleTimeString()}` : current.version, requirement: requirement.trim(), materials: materials.split('\n').map(item => item.trim()).filter(Boolean), participantIds: [...participants], localPath: path.trim() }
    if (pendingRerun?.nodeId) trial.restart = { nodeId: pendingRerun.nodeId, sourceTrialId: pendingRerun.trialId, adoptedInputs: pendingRerun.adoptedInputs, adoptedResults: pendingRerun.adoptedResults }
    state.trials.push({ input: structuredClone(trial), status: '待开始', definitionKey: definitionKey(workflow), createdAt: new Date().toLocaleString() }); updateLibrary(state); setTrialId(trial.trialId); setTrialForm(false); setTrialError(''); setPendingRerun(undefined); setMessage('')
  }
  const onTrialIntent = useCallback((value: unknown) => {
    const intent = value as WorkflowTrialIntent
    if (intent.type === 'experience.configure-path') { setTrialError('请在试运行配置中补齐工作目录，然后创建新运行。'); setTrialForm(true); return }
    const record = state.trials.find(item => item.input.trialId === intent.trialId)
    if (!record) throw new Error('试运行记录不存在')
    if (intent.type === 'trial.selected') { setTrialId(intent.trialId) }
    else if (intent.type === 'trial.changed') { if (record.status !== intent.status) { record.status = intent.status; updateLibrary(state) } }
    else if (intent.type === 'trial.adopt') {
      if (input.access !== 'owner') throw new Error('仅业务 Owner 可采纳运行流程')
      const value = { ...copyWorkflow(intent.workflow), id: record.input.templateId, version: '草稿' }
      saveLibraryDraft(state, `${draftKey(input)}:${record.input.templateId}`, value); setMode('draft'); setSelectedId(record.input.templateId); setTrialId(''); setCandidate(undefined); setMessage('运行流程已明确采纳为模板草稿。测试需求、成员、会话与成果仍只在运行记录中。')
    } else if (intent.type === 'trial.rerun') {
      if (input.access === 'public') throw new Error('公开浏览不可重跑')
      const localPath = record.input.actor.id === input.actor.id ? record.input.localPath : input.project?.localPath ?? ''
      if (!localPath) { setPendingRerun(intent); setRequirement(record.input.requirement); setMaterials(record.input.materials.join('\n')); setParticipants([input.actor.id]); setPath(''); setTrialError('请补齐你自己的工作目录，已保留本次重跑依据。'); setTrialForm(true); return }
      const trial: WorkflowTrialInput = { ...structuredClone(record.input), localPath, project: { ...record.input.project, localPath }, access: input.access, actor: input.actor, workflow: copyWorkflow(intent.workflow), trialId: crypto.randomUUID(), basis: `重跑 ${record.input.basis}`, ...(intent.nodeId ? { restart: { nodeId: intent.nodeId, sourceTrialId: record.input.trialId, adoptedInputs: [...intent.adoptedInputs], adoptedResults: structuredClone(intent.adoptedResults) } } : { restart: undefined }) }
      state.trials.push({ input: trial, status: '待开始', definitionKey: definitionKey(trial.workflow), createdAt: new Date().toLocaleString() }); updateLibrary(state); setTrialId(trial.trialId)
    } else throw new Error('未知试运行意图')
  }, [input, state])
  const trialInput = run ? { ...run.input, project: { ...run.input.project, localPath: run.input.actor.id === input.actor.id ? run.input.localPath : input.project?.localPath ?? '' }, access: input.access, actor: input.actor, scene: input.scene ?? 'normal', members: input.members ?? run.input.members } : undefined
  const pick = (id: string, chosenVersion = '') => { setSelectedId(id); setVersion(chosenVersion); setMode('version'); setTrialId(''); setCandidate(undefined); setErrors([]); setProposalId(null) }
  const open = () => { setWorkspace(true); setTrialId('') }
  const visible = candidate ?? current
  const draftTemplates = Object.entries(state.drafts).filter(([draftId]) => draftId.startsWith(`${draftKey(input)}:`)).map(([, value]) => value)
  return <section ref={root} aria-label="任务模板工作区" style={{ minWidth: 0, background: 'var(--ui-color-surface)', fontSize: 13 }}>

    <div style={{ ...s.between, padding: '12px 16px', borderBottom: '1px solid var(--ui-color-border)' }}>
      <Space wrap><Typography.Title level={4} style={{ margin: 0 }}>{workspace ? current?.title ?? '模板工作区' : '任务模板'}</Typography.Title><Tag>预览</Tag><Tag>{readonly ? '公开只读' : owner ? '业务 Owner' : '团队成员'}</Tag></Space>
      <Space wrap>{workspace && !instance && <Button onClick={() => { setWorkspace(false); setTrialId('') }}>{input.purpose === 'select' ? '返回模板选择' : '返回模板库'}</Button>}{!readonly && !instance && <Button onClick={newTemplate}>通过 iCode 新建</Button>}</Space>
    </div>
    {message && <Alert type="info" title={message} closable onClose={() => setMessage('')} />}
    {!workspace ? <div style={{ ...s.stack, padding: 20 }}>
      <Input.Search aria-label="搜索任务模板" placeholder="搜索模板、类型或业务规则" value={query} onChange={event => setQuery(event.target.value)} allowClear />
      <Table<ExperienceWorkflow> size="small" rowKey="id" pagination={false} dataSource={rows} locale={{ emptyText: <Empty description="没有匹配的模板" /> }} columns={[{ title: '模板', dataIndex: 'title', render: (title: string, row) => <Button type="link" onClick={() => { pick(row.id); open() }}>{title}</Button> }, { title: '适用类型', render: (_, row) => row.taskTypes.join('、') }, { title: '最新版本', dataIndex: 'version' }]} />
      {selected && <Card title={selected.title} size="small"><Space orientation="vertical" style={{ width: '100%' }}><Select aria-label="模板版本" value={selected.version} onChange={setVersion} options={versions.map(item => ({ value: item.version, label: `${item.version} · 固定版本` }))} /><Typography.Text>{selected.description}</Typography.Text><Space wrap><Button onClick={open}>打开模板画布</Button>{!readonly && <Button onClick={edit}>{draft ? '继续修改稿' : '通过 iCode 修改'}</Button>}{!readonly && input.purpose === 'select' && <Button type="primary" onClick={() => emit({ type: 'workflow.apply', workflow: copyWorkflow(selected) })}>选择 {selected.version} 应用到任务</Button>}</Space></Space></Card>}
      {draftTemplates.length > 0 && <Card title="我的草稿" size="small">{draftTemplates.map(item => <Button key={item.id} type="link" onClick={() => { setSelectedId(item.id); setMode('draft'); setWorkspace(true) }}>{item.title} · 继续草稿</Button>)}</Card>}
    </div> : run && trialInput ? <div>
      <div style={{ ...s.row, padding: 12 }}><Button onClick={() => setTrialId('')}>返回模板画布</Button><Select aria-label="试运行记录" value={trialId} style={{ width: 280, maxWidth: '100%' }} options={runs.map((item, index) => ({ value: item.input.trialId, label: `运行 ${index + 1} · ${item.input.basis} · ${item.status}` }))} onChange={setTrialId} /><Tag>不可变快照 · {run.input.basis}</Tag></div>
      {readonly ? <Alert title="公开只读不加载模板调试任务或会话" type="info" /> : <TrialRegion context={context} serialized={JSON.stringify(trialInput)} onIntent={onTrialIntent} />}
    </div> : visible ? <div style={{ display: width < 680 ? 'block' : 'grid', gridTemplateColumns: width < 1100 ? '270px minmax(0,1fr)' : width < 1400 ? '270px minmax(0,1fr) 320px' : '292px minmax(0,1fr) 320px', minHeight: 660 }}>
      <aside style={{ minWidth: 0, borderRight: '1px solid var(--ui-color-border)' }}><h2 style={{ ...heading, fontSize: 14 }}>模板与运行</h2><div style={{ ...s.stack, padding: 12 }}>
        {!instance && <><Select aria-label="工作区模板" value={selectedId} style={{ width: '100%' }} options={[...new Map([...latest, ...draftTemplates].map(item => [item.id, { value: item.id, label: item.title }])).values()]} onChange={id => { pick(id); if (!state.versions.some(item => item.id === id)) setMode('draft') }} />
          {versions.map(item => <Button key={item.version} type="text" style={{ textAlign: 'left', background: mode === 'version' && selected?.version === item.version ? 'var(--ui-color-primary-soft)' : undefined, color: mode === 'version' && selected?.version === item.version ? 'var(--ui-color-primary)' : undefined }} onClick={() => pick(item.id, item.version)}>{item.version} · 固定版本</Button>)}
        </>}
        {draft && <Button type={mode === 'draft' ? 'primary' : 'default'} onClick={() => { setMode('draft'); setCandidate(undefined) }}>当前草稿</Button>}
        {!readonly && !draft && <Button onClick={edit}>创建修改草稿</Button>}
        <Typography.Text type="secondary">试运行记录 · {runs.length}</Typography.Text>
        {runs.map((item, index) => <Button key={item.input.trialId} disabled={readonly} style={{ display: 'block', width: '100%', height: 'auto', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => setTrialId(item.input.trialId)}>运行 {index + 1} · {item.status}<br /><small>{item.input.basis} · {item.createdAt}</small></Button>)}
        {!runs.length && <Typography.Text type="secondary">尚无运行</Typography.Text>}
        {!readonly && !instance && input.purpose === 'manage' && <Button onClick={() => { setTrialError(''); setPendingRerun(undefined); setTrialForm(true) }} disabled={!!candidate}>新建试运行</Button>}
      </div></aside>
      <main style={{ minWidth: 0, margin: 0, padding: 0, borderRight: '1px solid var(--ui-color-border)' }}><h2 style={{ ...heading, fontSize: 14 }}><span>{candidate ? 'iCode 结构修改审阅' : mode === 'draft' ? '编辑草稿' : `${current?.version} · 定义快照`}</span><Tag color={validated ? 'blue' : 'orange'}>{validated ? '有同定义试运行' : '尚未验证'}</Tag></h2>
        {candidate && <Alert type="info" title="模拟返回 · 结构差异" description={<Space wrap><Tag color="green">新增</Tag><Tag color="blue">修改</Tag><Tag color="red">删除</Tag><span>关系 {current?.edges.length ?? 0} → {candidate.edges.length} 条</span></Space>} />}
        <WorkflowEditor key={`${selectedId}:${candidate ? 'review' : 'edit'}`} value={visible} readonly={readonly || mode !== 'draft' || !!candidate} comparison={candidate ? current : undefined} onChange={changeDraft} errors={errors.length ? errors : validateWorkflow(visible)} />
        {!readonly && input.purpose === 'select' && mode === 'version' && selected && <Button style={{ margin: 16 }} type="primary" onClick={() => emit({ type: 'workflow.apply', workflow: copyWorkflow(selected) })}>选择 {selected.version} 应用到任务</Button>}
      </main>
      <aside style={{ minWidth: 0, gridColumn: width < 1100 ? '1/-1' : undefined }}><h2 style={{ ...heading, fontSize: 14 }}>iCode / 作业</h2><div style={{ ...s.stack, padding: 16 }}>
        <Tag>模拟返回 · 不启动真实 Agent</Tag>
        {readonly ? <Typography.Text type="secondary">仅查看模板定义</Typography.Text> : <>
          <label>修改要求<Input.TextArea aria-label="iCode 修改要求" rows={4} value={request} onChange={event => setRequest(event.target.value)} /></label>
          <Select aria-label="模拟结构调整" value={simulation} options={[{ value: 'expand', label: '展开并行工作与汇合' }, { value: 'revise', label: '修改节点作业与完成条件' }, { value: 'remove', label: '删除末尾节点与关联关系' }]} onChange={setSimulation} />
          <Button disabled={!request.trim() || !!candidate} onClick={() => { if (!current) return; if (!draft) changeDraft(current); else setMode('draft'); const base = draft ?? current; setCandidate(simulateWorkflowChange(base, request.trim(), simulation)); emit({ type: 'workflow.icode', title: `任务模板 · ${base.title}` }); setErrors([]) }}>模拟返回修改稿</Button>
          {candidate && <><Button type="primary" onClick={() => { const issues = validateWorkflow(candidate); if (issues.length) { setErrors(issues); return }; changeDraft(candidate); setCandidate(undefined); setMessage('结构修改已应用到草稿，固定版本和旧运行均保留。') }}>应用结构修改</Button><Button onClick={() => { setCandidate(undefined); setErrors([]) }}>放弃本次返回</Button></>}
          {draft && mode === 'draft' && <><Button type="primary" disabled={!!candidate} onClick={save}>{instance ? owner ? '返回并应用到本任务' : '提交任务修改提案' : owner ? '确认发布新版本' : '提交 Owner 确认'}</Button><Button danger disabled={!!candidate} onClick={() => { clearLibraryDraft(state, key); setMode('version'); setProposalId(null); if (!selected) { setSelectedId(state.versions[0]!.id); setWorkspace(false) } }}>放弃修改稿</Button></>}
          <Button onClick={() => setErrors(validateWorkflow(visible))}>检查定义</Button>
          {validated && <Typography.Text type="secondary">运行记录仅表示采用过此定义，完成状态见各运行；发布不设默认测试门槛。</Typography.Text>}
        </>}
      </div></aside>
    </div> : <Empty description="请选择模板或创建草稿" />}
    {!instance && state.proposals.length > 0 && <Card size="small" title={`待 Owner 确认 · ${state.proposals.length}`} style={{ margin: 16 }}><Space orientation="vertical">{state.proposals.map(proposal => <Space key={proposal.id}><span>{proposal.workflow.title} · {proposal.actor}</span><Button disabled={!owner} onClick={() => { setSelectedId(proposal.workflow.id); saveLibraryDraft(state, `${draftKey(input)}:${proposal.workflow.id}`, proposal.workflow); setMode('draft'); setProposalId(proposal.id); setWorkspace(true); setTrialId('') }}>审阅并发布</Button></Space>)}</Space></Card>}
    <Modal title="配置模板试运行" open={trialForm && !readonly} onCancel={() => setTrialForm(false)} onOk={createTrial} okText="建立快照并试运行" width={620}>
      <Form layout="vertical"><Form.Item label="测试需求" required><Input.TextArea aria-label="测试需求" rows={3} value={requirement} onChange={event => setRequirement(event.target.value)} /></Form.Item><Form.Item label="输入材料（每行一个引用或内容）" required><Input.TextArea aria-label="试运行输入材料" rows={3} value={materials} onChange={event => setMaterials(event.target.value)} /></Form.Item><Form.Item label="参与成员" required><Select aria-label="试运行参与成员" mode="multiple" value={participants} options={(input.members ?? [input.actor]).map(member => ({ value: member.id, label: member.name }))} onChange={setParticipants} /></Form.Item><Form.Item label="我的工作目录" required><Input aria-label="试运行工作目录" value={path} onChange={event => setPath(event.target.value)} placeholder="本机绝对路径" /></Form.Item></Form>
      <Typography.Text type="secondary">仅建立前端调试任务，不访问目录或启动 Agent。采用 {current?.title} · {mode === 'draft' ? '当前草稿' : current?.version} 的不可变快照。</Typography.Text>{trialError && <Alert type="error" title={trialError} style={{ marginTop: 12 }} />}
    </Modal>
  </section>
}
function TrialRegion({ context, serialized, onIntent }: { context: UiMountContext; serialized: string; onIntent(value: unknown): void }) {
  const input = useMemo(() => JSON.parse(serialized) as WorkflowTrialInput, [serialized])
  return <Region context={context} target="project.workflow-trial" input={input} onIntent={onIntent} />
}
export function mountWorkflowLibrary(container: HTMLElement, context: UiMountContext) {
  const input = context.regionInput as WorkflowLibraryInput
  if (input?.schema !== 'project-workflow-library-v1' || !input.projectId || !input.teamId || !input.actor?.id || !['owner', 'member', 'public'].includes(input.access) || !['manage', 'select', 'edit-instance'].includes(input.purpose) || (input.purpose === 'edit-instance' && (!input.current || !input.taskId))) throw new Error('任务流区域上下文不完整')
  if (!context.preview && input.purpose === 'manage' && !input.taskId) return mountReact(container, context, <ProjectTemplateLibrary context={context} projectId={input.projectId} teamId={input.teamId} />)
  return mountReact(container, context, context.preview ? <WorkflowLibrary key={`${input.teamId}:${input.projectId}:${input.access}:${input.actor.id}:${input.purpose}:${input.taskId ?? ''}:${input.current?.id ?? ''}:${input.current?.version ?? ''}`} context={context} input={input} /> : <LiveWorkflowLibrary context={context} input={input} />, { stretch: !context.preview && input.purpose === "manage" && !!input.taskId })
}
