// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ProjectHeaderNavigation, ProjectHeaderActions, projectPages as pages, type ProjectHeaderView } from './project-header.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Avatar, Button, Card, Descriptions, Empty, Form, Input, Modal, Popover, Segmented, Select, Space, Spin, Switch, Tag, Tooltip, Typography } from 'antd';
import { PlusOutlined, SearchOutlined, FolderOutlined } from '@ant-design/icons';
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui';
import { colors, Region, s } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ExperienceAccess, ExperienceMember, ExperiencePage, ExperienceProject, ExperienceScene, ProjectExperienceInput, ProjectExperienceIntent, WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { previewRepositories as repositories, repositoryAddress, repositoryIdentity, type PreviewRepository } from './project-repositories.js';

const members: ExperienceMember[] = [{ id: 'demo', name: '示例用户' }, { id: 'lin', name: '林然' }, { id: 'chen', name: '陈默' }];
type Route = { projectId?: string; page: ExperiencePage; taskId?: string; nodeId?: string; templateId?: string; templateVersion?: string };
type Team = { id: string; name: string };
type ProjectDraft = { name: string; description: string; ownerId: string };
type CreateDraft = { name: string; description: string; repository: string; repositoryMode: 'select' | 'address'; repositoryAddress: string; ownerId: string };
const emptyCreateDraft = (ownerId: string): CreateDraft => ({ name: '', description: '', repository: '', repositoryMode: 'select', repositoryAddress: '', ownerId });
type PreviewCommand = { value: NonNullable<ProjectExperienceInput['command']>; projectId: string | undefined; actorId: string; access: ExperienceAccess; navigationId: number };
interface PreviewState {
  pathFocus: number; command?: PreviewCommand;
  projects: ExperienceProject[]; teams: Team[]; teamId: string; actorId: string; publicAccess: boolean;
  scene: ExperienceScene; paths: Record<string, string>; drafts: Record<string, ProjectDraft>; pathDrafts: Record<string, string>;
  createDraft: CreateDraft; connections: Record<string, string[]>; notice: string; route?: Route; navigationId: number; toolsHosts: number;
}
let preview: PreviewState = {
  projects: [
    { id: 'teams', name: 'iCode Teams', description: '面向企业内部 Agent 应用的协作与交付平台', teamId: 'icode', teamName: 'iCode 团队', repository: repositories[0].value, repositoryUrl: repositories[0].url, ownerId: 'demo', isPublic: true, localPath: '' },
    { id: 'chrys', name: 'Example Manager', description: '研发数据与交付分析', teamId: 'icode', teamName: 'iCode 团队', repository: repositories[1].value, repositoryUrl: repositories[1].url, ownerId: 'demo', isPublic: false, localPath: '' },
  ],
  teams: [{ id: 'icode', name: 'iCode 团队' }], teamId: 'icode', actorId: 'demo', publicAccess: false, scene: 'normal',
  navigationId: 0, toolsHosts: 0, pathFocus: 0, paths: { 'demo:teams': '/Users/demo/projects/iCode' }, drafts: {}, pathDrafts: {},
  createDraft: emptyCreateDraft('demo'), connections: { demo: ['github.com'], lin: ['github.com'], chen: [] }, notice: '',
};
let commandSequence = 0;
const listeners = new Set<() => void>();
function change(update: Partial<PreviewState> | ((current: PreviewState) => PreviewState)) {
  preview = typeof update === 'function' ? update(preview) : { ...preview, ...update };
  listeners.forEach(listener => listener());
}
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
function usePreview() { return useSyncExternalStore(subscribe, () => preview); }
function routeUrl(route: Route) {
  const query = new URLSearchParams();
  if (route.projectId) { query.set('project', route.projectId); query.set('tab', route.page); }
  if (route.taskId) query.set('task', route.taskId);
  if (route.nodeId) query.set('node', route.nodeId);
  if (route.templateId) query.set('template', route.templateId);
  if (route.templateVersion) query.set('version', route.templateVersion);
  return `#projects${query.size ? `?${query}` : ''}`;
}
function initialRoute(context: UiMountContext): Route {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const canonical = !location.hash || /^#\/?projects(?:\?|$)/.test(location.hash);
  const projectId = params.get('project') ?? (canonical ? undefined : context.projectId);
  const tab = params.get('tab') ?? (canonical ? undefined : context.tab);
  const oldPages: Record<string, ExperiencePage> = { content: 'overview', management: 'tasks', delivery: 'workspace', release: 'overview' };
  const page: ExperiencePage = pages.some(item => item.key === tab) ? tab as ExperiencePage : oldPages[tab ?? ''] ?? 'overview';
  return { projectId, page, taskId: params.get('task') ?? undefined, nodeId: params.get('node') ?? undefined, templateId: params.get('template') ?? undefined, templateVersion: params.get('version') ?? undefined };
}
function navigate(route: Route) {
  history.pushState(null, '', routeUrl(route));
  change(current => ({ ...current, route, notice: '', navigationId: current.navigationId + 1 }));
}
function projectAccess(project: ExperienceProject, state: PreviewState): ExperienceAccess {
  return state.publicAccess ? 'public' : project.ownerId === state.actorId ? 'owner' : 'member';
}
const compactPanel = { ...s.panel, background: colors.bg };
const responsiveGrid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,450px),1fr))', gap: 'var(--ui-space-block)' };

export function ProjectExperience({ context }: { context: UiMountContext }) {
  const state = usePreview();
  const [initial] = useState(() => initialRoute(context));
  const route = state.route ?? initial;
  const project = state.projects.find(item => item.id === route.projectId);
  const actor = members.find(item => item.id === state.actorId)!;
  const access = project ? projectAccess(project, state) : state.publicAccess ? 'public' : 'owner';
  const pendingCommand = state.command;
  const command = pendingCommand && pendingCommand.projectId === project?.id && pendingCommand.actorId === actor.id && pendingCommand.access === access && pendingCommand.navigationId === state.navigationId ? pendingCommand.value : undefined;
  const pathFocus = state.pathFocus;
  useEffect(() => {
    const updateRoute = () => change(current => ({ ...current, route: initialRoute(context), navigationId: current.navigationId + 1 }));
    window.addEventListener('hashchange', updateRoute);
    window.addEventListener('popstate', updateRoute);
    return () => { window.removeEventListener('hashchange', updateRoute); window.removeEventListener('popstate', updateRoute); };
  }, [context]);
  const projectId = project?.id;
  const onIntent = useCallback((value: unknown) => {
    if (!value || typeof value !== 'object') throw new Error('项目区域意图无效');
    const intent = value as ProjectExperienceIntent;
    if (intent.type === 'experience.navigate') {
      if (!pages.some(item => item.key === intent.page)) throw new Error('项目页签无效');
      navigate({ projectId, page: intent.page, taskId: intent.taskId, nodeId: intent.nodeId, templateId: intent.templateId, templateVersion: intent.templateVersion });
    } else if (intent.type === 'experience.selection') {
      change(current => {
        const currentRoute = current.route ?? initial;
        const next = { ...currentRoute, projectId, taskId: intent.taskId, nodeId: intent.nodeId };
        if (currentRoute.projectId === next.projectId && currentRoute.taskId === next.taskId && currentRoute.nodeId === next.nodeId) return current;
        history.replaceState(null, '', routeUrl(next));
        return { ...current, route: next };
      });
    } else if (intent.type === 'experience.configure-path') {
      navigate({ projectId, page: 'settings' }); change(current => ({ ...current, pathFocus: current.pathFocus + 1 }));
    } else throw new Error('项目区域返回未知意图');
  }, [projectId, initial]);
  const localPath = project && access !== 'public' ? state.paths[`${actor.id}:${project.id}`] ?? '' : '';
  const input = useMemo<ProjectExperienceInput | undefined>(() => project ? {
    schema: 'project-experience-v1', project: { ...project, localPath }, actor, members, access,
    page: route.page, scene: state.scene, taskId: route.taskId, nodeId: route.nodeId, command,
  } : undefined, [project, localPath, actor, access, route.page, route.taskId, route.nodeId, state.scene, command]);
  const regionContext = useMemo(() => ({ ...context, preview: true, projectId, teamId: project?.teamId ?? state.teamId, tab: route.page }), [context, projectId, project?.teamId, state.teamId, route.page]);
  const workflowInput = useMemo<WorkflowLibraryInput | undefined>(() => project ? ({ schema: 'project-workflow-library-v1', projectId: project.id, teamId: project.teamId, taskId: route.taskId, nodeId: route.nodeId, templateId: route.templateId, templateVersion: route.templateVersion, project: { ...project, localPath }, members, scene: state.scene, access, actor, purpose: 'manage' }) : undefined, [project, localPath, state.scene, access, actor, route.taskId, route.nodeId, route.templateId, route.templateVersion]);
  const onWorkflowIntent = useCallback((value: unknown) => {
    if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('模板区域意图无效');
    if (value.type === 'experience.navigate' || value.type === 'experience.selection') { onIntent(value); return; }
    if (value.type === 'workflow.icode') change({ notice: '已记录流程模板作业上下文；请在模板管理中审阅返回稿。' });
    else if (value.type === 'workflow.apply' || value.type === 'workflow.propose') change({ notice: '模板变更已留在模板管理中；已有任务采用的版本保持不变。' });
    else throw new Error('模板区域返回未知意图');
  }, [onIntent]);
  const allowed = !project || access !== 'public' || project.isPublic;
  return <div style={{ ...s.root, display: 'flex', flexDirection: 'column', background: colors.soft }} data-project-experience data-screen={route.projectId ? route.page : 'projects'}>
    <style>{'[data-project-experience]{min-height:calc(100vh - var(--ui-shell-bar, 52px))}[data-project-experience][data-screen="workspace"]:has([data-workspace-split="true"]){height:100%;min-height:0;overflow:hidden}[data-project-experience][data-screen="workspace"]:has([data-workspace-split="true"])>*{flex-shrink:0}'}</style>
    {state.toolsHosts === 0 && <PreviewTools project={project} state={state} access={access} route={route} />}
    {state.notice && <Alert title={state.notice} type="success" closable onClose={() => change({ notice: '' })} style={{ margin: 'var(--ui-space-inner) var(--ui-block-padding-x)' }} />}
    {!route.projectId ? <ProjectIndex state={state} onOpen={id => navigate({ projectId: id, page: route.page })} /> : !project ? <Empty description="项目不存在或已移除"><Button onClick={() => navigate({ page: 'overview' })}>返回项目列表</Button></Empty> : <>

      {!allowed ? <div style={s.pad}><Alert title="这是私有项目" description="当前公开浏览身份无法访问项目内容。切换为团队成员后继续。" type="warning" showIcon /><Button style={{ marginTop: 16 }} onClick={() => navigate({ page: 'overview' })}>浏览公开项目</Button></div> : <>
        {route.page === 'ai-guide' ? <Empty description="预览模式不读取项目目录" />
          : route.page === 'templates' && workflowInput ? <section style={{ minWidth: 0 }}><Region context={regionContext} target="project.workflow-library" input={workflowInput} onIntent={onWorkflowIntent} /></section> : route.page === 'settings' ? <ProjectSettings key={`${project.id}:${actor.id}:${access}`} project={project} state={state} access={access} actor={actor} pathFocus={pathFocus} /> : input && <Region context={regionContext} target="project.experience" input={input} onIntent={onIntent} stretch />}
      </>}
    </>}
  </div>;
}

function ProjectContextHeader({ context, actions = false }: { context: UiMountContext; actions?: boolean }) {
  const state = usePreview(), route = state.route ?? initialRoute(context);
  const project = state.projects.find(item => item.id === route.projectId), actor = members.find(item => item.id === state.actorId)!;
  const access = project ? projectAccess(project, state) : state.publicAccess ? 'public' : 'owner';
  const allowed = !project || access !== 'public' || project.isPublic;
  const localPath = project && access !== 'public' ? state.paths[`${actor.id}:${project.id}`] ?? '' : '';
  const go = (next: Route) => { change({ command: undefined }); navigate(next); };
  const sendCommand = (type: NonNullable<ProjectExperienceInput['command']>['type']) => {
    if (access === 'public' || !project || route.page === 'templates') return;
    if (type === 'icode' && !localPath) { go({ projectId: project.id, page: 'settings' }); change(current => ({ ...current, pathFocus: current.pathFocus + 1, notice: '先配置我的本机目录，再继续 iCode 作业。' })); return; }
    if (route.page === 'settings') go({ projectId: project.id, page: 'workspace', taskId: route.taskId, nodeId: route.nodeId });
    const scope = route.page === 'workspace' && route.taskId ? route.nodeId ? { kind: 'node' as const, taskId: route.taskId, nodeId: route.nodeId } : { kind: 'task' as const, taskId: route.taskId } : { kind: 'project' as const };
    const value: NonNullable<ProjectExperienceInput['command']> = type === 'icode' ? { id: ++commandSequence, type, scope } : { id: ++commandSequence, type };
    change({ command: { value, projectId: project.id, actorId: actor.id, access, navigationId: preview.navigationId } });
  };
  const view: ProjectHeaderView = {
    teams: state.teams, teamId: project?.teamId ?? state.teamId, projects: state.projects.filter(item => (!state.publicAccess || item.isPublic) && (!project || item.teamId === project.teamId || item.id === project.id || !state.teams.some(entry => entry.id === item.teamId))), projectId: project?.id, projectName: project?.name,
    page: route.page, tabs: allowed, readOnly: access === 'public',
    onTeam: teamId => { change({ teamId }); go({ page: route.page }); }, onProject: projectId => go({ projectId, page: route.page }), onBack: () => go({ page: route.page }),
    onPage: page => go({ ...route, page }), onICode: () => sendCommand('icode'), onAssistant: () => sendCommand('sessions'),
  };
  return actions ? <ProjectHeaderActions view={view} /> : <ProjectHeaderNavigation view={view} />;
}
export function ProjectPreviewHeader({ context, actions = false }: { context: UiMountContext; actions?: boolean }) {
  return <ProjectContextHeader context={context} actions={actions} />;
}

export function ProjectPreviewTools({ context }: { context: UiMountContext }) {
  const state = usePreview();
  const [condensed, setCondensed] = useState(() => innerWidth < 1680);
  useEffect(() => { const update = () => setCondensed(innerWidth < 1680); window.addEventListener('resize', update); return () => window.removeEventListener('resize', update); }, []);
  const route = state.route ?? initialRoute(context);
  const project = state.projects.find(item => item.id === route.projectId);
  const access = project ? projectAccess(project, state) : state.publicAccess ? 'public' : 'owner';
  useEffect(() => {
    change(current => ({ ...current, toolsHosts: current.toolsHosts + 1 }));
    return () => change(current => ({ ...current, toolsHosts: current.toolsHosts - 1 }));
  }, []);
  const controls = <PreviewTools project={project} state={state} access={access} route={route} compact />;
  return condensed ? <Popover trigger="click" placement="bottomRight" content={controls}><Button size="small" aria-label="打开 UX 预览工具">UX 预览</Button></Popover> : controls;
}

function PreviewTools({ project, state, access, route, compact = false }: { project?: ExperienceProject; state: PreviewState; access: ExperienceAccess; route: Route; compact?: boolean }) {
  return <div style={{ ...s.row, flexWrap: compact ? 'nowrap' : 'wrap', padding: compact ? 0 : '8px var(--ui-block-padding-x)', background: compact ? 'transparent' : colors.soft, borderBottom: compact ? undefined : `1px solid ${colors.line}`, fontSize: 'var(--ui-font-size-caption)' }} aria-label="UX 预览工具">
    <Tooltip title="仅本次页面内存中的示例，刷新后重置；不调用真实 Agent 或修改外部系统"><Tag color="purple" style={{ marginInlineEnd: 0 }}>UX 预览</Tag></Tooltip>
    <Select aria-label="预览成员" size="small" value={state.actorId} options={members.map(member => ({ value: member.id, label: member.name }))} style={{ width: compact ? 78 : 100 }} onChange={actorId => change({ actorId, publicAccess: false, notice: '' })} />
    <Select aria-label="访问身份" size="small" value={access} style={{ width: compact ? 110 : 135 }} options={[{ value: 'owner', label: '业务 Owner' }, { value: 'member', label: '团队成员' }, { value: 'public', label: '公开浏览' }]} onChange={(next: ExperienceAccess) => {
      const ownerId = project?.ownerId ?? 'demo';
      change({ publicAccess: next === 'public', actorId: next === 'owner' ? ownerId : next === 'member' && state.actorId === ownerId ? members.find(member => member.id !== ownerId)!.id : state.actorId, notice: '' });
    }} />
    <Select aria-label="预览场景" size="small" value={state.scene} style={{ width: compact ? 126 : 160 }} options={[{ value: 'normal', label: '正常' }, { value: 'empty', label: '空数据' }, { value: 'loading', label: '加载中' }, { value: 'error', label: '加载失败' }, { value: 'conflict', label: '编辑冲突' }, { value: 'session-unavailable', label: '原会话不可用' }]} onChange={(scene: ExperienceScene) => change(current => {
      if (current.scene !== 'empty' && scene !== 'empty') return { ...current, scene, notice: '' };
      const nextRoute: Route = { projectId: route.projectId, page: route.page };
      history.replaceState(null, '', routeUrl(nextRoute));
      return { ...current, scene, route: nextRoute, notice: '', navigationId: current.navigationId + 1 };
    })} />
    {!compact && <Typography.Text type="secondary" style={{ marginLeft: 'auto', fontSize: 'inherit' }}>页面刷新后重置</Typography.Text>}
  </div>;
}

function ProjectIndex({ state, onOpen }: { state: PreviewState; onOpen(id: string): void }) {
  const [scope, setScope] = useState('team');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamName, setTeamName] = useState('');
  const [error, setError] = useState('');
  const [repositoryError, setRepositoryError] = useState('');
  const [checkedRepository, setCheckedRepository] = useState<{ actorId: string; url: string; status: 'ready' | 'needs-connection' }>();
  const [connection, setConnection] = useState<{ actorId: string; repository: PreviewRepository }>();
  const [connectionError, setConnectionError] = useState('');
  const effectiveScope = state.publicAccess ? 'public' : scope;
  const items = state.projects.filter(project => (effectiveScope === 'public' ? project.isPublic : (project.teamId === state.teamId || !state.teams.some(entry => entry.id === project.teamId))) && `${project.name} ${project.repository}`.toLowerCase().includes(search.toLowerCase()));
  const draft = state.createDraft;
  const updateDraft = (update: Partial<CreateDraft>) => { setError(''); change({ createDraft: { ...draft, ...update } }); };
  const connectedHosts = state.connections[state.actorId] ?? [];
  const availableRepositories = repositories.filter(repository => connectedHosts.includes(repository.host));
  const parsedAddress = repositoryAddress(draft.repositoryAddress);
  const repository = draft.repositoryMode === 'select' ? availableRepositories.find(item => item.url === draft.repository) : parsedAddress.repository;
  const check = checkedRepository?.actorId === state.actorId && checkedRepository.url === repository?.url ? checkedRepository : undefined;
  const ready = !!repository && (draft.repositoryMode === 'select' || check?.status === 'ready' && connectedHosts.includes(repository.host));
  const existing = repository && state.projects.find(project => project.teamId === state.teamId && repositoryIdentity(project.repositoryUrl) === repositoryIdentity(repository.url));
  const activeConnection = connection?.actorId === state.actorId ? connection : undefined;
  const checkAddress = () => {
    setError('');
    if (!parsedAddress.repository) { setRepositoryError(parsedAddress.error); setCheckedRepository(undefined); return; }
    if (state.scene === 'error') { setRepositoryError('暂时无法检查仓库，请重试。'); setCheckedRepository(undefined); return; }
    setRepositoryError('');
    const next = parsedAddress.repository;
    setCheckedRepository({ actorId: state.actorId, url: next.url, status: connectedHosts.includes(next.host) ? 'ready' : 'needs-connection' });
    if (!draft.name.trim()) updateDraft({ name: next.value.split('/').at(-1)! });
  };
  const changeRepository = (update: Partial<CreateDraft>) => {
    setRepositoryError(''); setCheckedRepository(undefined); setConnection(undefined); setConnectionError(''); updateDraft(update);
  };
  const create = () => {
    if (state.publicAccess) return;
    if (!draft.name.trim() || !repository) { setError('填写项目名称，并选择代码仓库或填写仓库地址。'); return; }
    if (!ready) { setError('请先检查仓库访问权限。'); return; }
    if (existing) { setError(`此仓库已关联「${existing.name}」。`); return; }
    const team = state.teams.find(item => item.id === state.teamId)!;
    const project: ExperienceProject = { id: crypto.randomUUID(), name: draft.name.trim(), description: draft.description.trim(), teamId: team.id, teamName: team.name, repository: repository.value, repositoryUrl: repository.url, ownerId: draft.ownerId, isPublic: false, localPath: '' };
    change(current => ({ ...current, projects: [...current.projects, project], createDraft: emptyCreateDraft(current.actorId), scene: 'normal' }));
    setCheckedRepository(undefined); setRepositoryError('');
    setCreateOpen(false); navigate({ projectId: project.id, page: 'overview' });
  };
  return <main style={{ ...s.stack, padding: 32, margin: 0, gap: 20 }}>
    <Typography.Text type="secondary" style={{ fontSize: 11 }}>{state.teams.find(team => team.id === state.teamId)?.name}</Typography.Text>
    <header style={{ ...s.between, margin: 0 }}><h1 style={{ ...s.h1, fontSize: 24 }}>项目</h1>{!state.publicAccess && <Button type="primary" icon={<PlusOutlined />} onClick={() => { setError(''); setCreateOpen(true); }}>新建项目</Button>}</header>
    <div style={s.row}>
      <Input aria-label="搜索项目" prefix={<SearchOutlined style={{ color: colors.muted }} />} placeholder="搜索项目或仓库" value={search} onChange={event => setSearch(event.target.value)} style={{ width: 360, maxWidth: '100%' }} allowClear />
      <Segmented aria-label="项目范围" value={effectiveScope} options={[{ value: 'team', label: '团队项目', disabled: state.publicAccess }, { value: 'public', label: '公开项目' }]} onChange={setScope} />
    </div>
    {state.scene === 'loading' ? <div style={{ padding: 80, textAlign: 'center' }}><Spin tip="加载项目" /><div style={{ marginTop: 20 }}><Button onClick={() => change({ scene: 'normal' })}>结束加载预览</Button></div></div> : state.scene === 'error' ? <Alert type="error" showIcon title="项目加载失败" description="示例服务暂时不可用，项目内容未被替换。" action={<Button onClick={() => change({ scene: 'normal' })}>重试</Button>} /> : state.scene === 'empty' || !items.length ? <Empty description={search ? '未找到匹配项目' : effectiveScope === 'public' ? '暂无公开项目' : '当前团队暂无项目'}>{!state.publicAccess && <Button type="primary" onClick={() => setCreateOpen(true)}>新建项目</Button>}</Empty> : <div style={responsiveGrid}>
      {items.map(project => <Card key={project.id} hoverable styles={{ body: { display: 'flex', flexDirection: 'column', gap: 14, padding: 20, overflowWrap: 'anywhere' } }}>
        <div style={s.between}><Button type="text" icon={<FolderOutlined />} style={{ padding: 0, color: colors.ink, fontSize: 16, fontWeight: 600, height: 'auto', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => onOpen(project.id)}>{project.name}</Button><Tag color={project.isPublic ? 'purple' : undefined}>{project.isPublic ? '公开' : '团队'}</Tag></div>
        <Typography.Text type="secondary" style={s.longText}>{project.repository}</Typography.Text>
        <Typography.Text type="secondary">{project.description}</Typography.Text>
        <div style={{ ...s.row, gap: 6, fontSize: 12, color: colors.muted }}><Avatar size={18} style={{ background: colors.tint, color: colors.purple, fontSize: 10 }}>{members.find(member => member.id === project.ownerId)?.name.slice(0, 1)}</Avatar><span>{members.find(member => member.id === project.ownerId)?.name} · 业务 Owner</span></div>
        <Space><Button onClick={() => onOpen(project.id)}>项目概览</Button><Button onClick={() => navigate({ projectId: project.id, page: 'tasks' })}>任务管理</Button></Space>
      </Card>)}
    </div>}
    <Modal title="新建团队" open={teamOpen} onCancel={() => setTeamOpen(false)} cancelText="取消" okText="创建团队" onOk={() => {
      if (!teamName.trim()) return;
      const team = { id: crypto.randomUUID(), name: teamName.trim() };
      change(current => ({ ...current, teams: [...current.teams, team], teamId: team.id, scene: 'normal', notice: `已创建「${team.name}」，可以接入项目。` }));
      setTeamOpen(false); setTeamName(''); setScope('team');
    }} okButtonProps={{ disabled: !teamName.trim() }}><Form layout="vertical"><Form.Item label="团队名称" required><Input aria-label="团队名称" value={teamName} onChange={event => setTeamName(event.target.value)} /></Form.Item><Typography.Text type="secondary">初始成员使用当前预览名册。</Typography.Text></Form></Modal>
    <Modal title={activeConnection ? `连接 ${activeConnection.repository.provider}` : '接入已有仓库'} open={createOpen && !state.publicAccess} onCancel={() => { setCreateOpen(false); setConnection(undefined); }} cancelText="取消" footer={activeConnection ? null : undefined} okText="创建项目" onOk={create} okButtonProps={{ disabled: !ready }} width={560}>
      {activeConnection ? <div style={s.stack}>
        <Descriptions size="small" column={1} items={[{ key: 'host', label: '平台地址', children: activeConnection.repository.host }, { key: 'repository', label: '代码仓库', children: activeConnection.repository.value }, { key: 'actor', label: '授权账号', children: members.find(member => member.id === state.actorId)?.name }]} />
        <Tag>预览 · 不发起真实授权</Tag>
        {connectionError && <Alert type="error" title={connectionError} />}
        <Space wrap><Button onClick={() => { setConnection(undefined); setConnectionError(''); }}>返回项目</Button><Button type="primary" onClick={() => {
          if (state.publicAccess || connection?.actorId !== state.actorId) return;
          if (state.scene === 'error') { setConnectionError('平台连接失败，请重试。项目内容已保留。'); return; }
          const host = activeConnection.repository.host;
          change(current => ({ ...current, connections: { ...current.connections, [current.actorId]: [...new Set([...(current.connections[current.actorId] ?? []), host])] } }));
          setCheckedRepository(undefined); setConnection(undefined); setConnectionError('');
        }}>模拟完成授权</Button></Space>
      </div> : <>
      <Form layout="vertical">
        <Form.Item label="所属团队"><Space><Select aria-label="所属团队" value={state.teamId} style={{ width: 260 }} options={state.teams.map(team => ({ value: team.id, label: team.name }))} onChange={teamId => change({ teamId })} /><Button onClick={() => setTeamOpen(true)}>新建团队</Button></Space></Form.Item>
        <Form.Item label="代码仓库" required validateStatus={repositoryError ? 'error' : undefined} help={repositoryError || undefined}>
          <Space orientation="vertical" style={{ width: '100%' }}>
            <Segmented<CreateDraft['repositoryMode']> aria-label="仓库接入方式" value={draft.repositoryMode} options={[{ value: 'select', label: '选择仓库' }, { value: 'address', label: '填写地址' }]} onChange={repositoryMode => changeRepository({ repositoryMode })} />
            {draft.repositoryMode === 'select' ? <Select aria-label="代码仓库" style={{ width: '100%' }} placeholder="选择可访问的仓库" showSearch optionFilterProp="label" value={draft.repository || undefined} options={availableRepositories.map(item => ({ value: item.url, label: `${item.label} · ${item.provider}` }))} notFoundContent="暂无可访问的仓库，可切换为填写地址" onChange={url => { const next = availableRepositories.find(item => item.url === url)!; changeRepository({ repository: url, name: draft.name || next.value.split('/').at(-1)! }); }} /> : <Space.Compact style={{ width: '100%' }}>
              <Input aria-label="仓库地址" value={draft.repositoryAddress} placeholder="https://github.com/owner/repository" onChange={event => changeRepository({ repositoryAddress: event.target.value })} onPressEnter={checkAddress} />
              <Button onClick={checkAddress}>检查仓库</Button>
            </Space.Compact>}
            {draft.repositoryMode === 'address' && repository && check?.status === 'needs-connection' && <Alert type="warning" showIcon title={`尚未连接 ${repository.provider}`} description={repository.host} action={<Button onClick={() => { setConnectionError(''); setConnection({ actorId: state.actorId, repository }); }}>连接平台</Button>} />}
            {draft.repositoryMode === 'address' && ready && <Typography.Text type="success">仓库可访问 <Tooltip title="当前为前端预览验证，未访问真实仓库。"><span aria-label="仓库验证说明">ⓘ</span></Tooltip></Typography.Text>}
          </Space>
        </Form.Item>
        <Form.Item label="项目名称" required><Input aria-label="项目名称" value={draft.name} onChange={event => updateDraft({ name: event.target.value })} maxLength={120} /></Form.Item>
        <Form.Item label="说明"><Input.TextArea aria-label="项目说明" value={draft.description} onChange={event => updateDraft({ description: event.target.value })} rows={2} /></Form.Item>
        <Form.Item label="业务 Owner"><Select aria-label="项目业务 Owner" value={draft.ownerId} options={members.map(member => ({ value: member.id, label: member.name }))} onChange={ownerId => updateDraft({ ownerId })} /></Form.Item>
      </Form>
      {error && <Alert type="warning" title={error} action={existing && <Button onClick={() => { setCreateOpen(false); onOpen(existing.id); }}>进入已有项目</Button>} />}
      </>}
    </Modal>
  </main>;
}

function ProjectSettings({ project, state, access, actor, pathFocus }: { project: ExperienceProject; state: PreviewState; access: ExperienceAccess; actor: ExperienceMember; pathFocus: number }) {
  const repositoryDetails = repositoryAddress(project.repositoryUrl);
  const settingsRoot = useRef<HTMLElement>(null), [settingsWidth, setSettingsWidth] = useState(1200);
  useEffect(() => { const observer = new ResizeObserver(entries => setSettingsWidth(entries[0]!.contentRect.width)); if (settingsRoot.current) observer.observe(settingsRoot.current); return () => observer.disconnect(); }, [state.scene]);
  const key = `${actor.id}:${project.id}`;
  const draft = state.drafts[key] ?? { name: project.name, description: project.description, ownerId: project.ownerId };
  const path = state.pathDrafts[key] ?? state.paths[key] ?? '';
  const [sectionSelection, setSectionSelection] = useState({ section: pathFocus ? 'local' : 'basic', focus: pathFocus });
  const selectedSection = sectionSelection.focus === pathFocus ? sectionSelection.section : 'local';
  const section = access === 'public' && selectedSection === 'local' ? 'basic' : selectedSection;
  const setSection = (next: string) => setSectionSelection({ section: next, focus: pathFocus });
  const [transfer, setTransfer] = useState(false);
  const [publicConfirm, setPublicConfirm] = useState(false);
  const [conflictResolved, setConflictResolved] = useState(false);
  const [pathError, setPathError] = useState('');
  const canEdit = access === 'owner';
  const updateDraft = (update: Partial<ProjectDraft>) => change({ drafts: { ...state.drafts, [key]: { ...draft, ...update } } });
  const dirty = draft.name !== project.name || draft.description !== project.description || draft.ownerId !== project.ownerId;
  useEffect(() => {
    const dirtyPath = access !== 'public' && path !== (state.paths[key] ?? '');
    const warn = (event: BeforeUnloadEvent) => { if (dirty || dirtyPath) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, path, state.paths, key, access]);
  const saveBasic = () => {
    if (!canEdit || !draft.name.trim()) return;
    if (draft.ownerId !== project.ownerId) { setTransfer(true); return; }
    save();
  };
  const save = () => {
    if (!canEdit || !draft.name.trim()) return;
    change(current => {
      const drafts = { ...current.drafts }; delete drafts[key];
      return { ...current, projects: current.projects.map(item => item.id === project.id ? { ...item, ...draft, name: draft.name.trim() } : item), drafts, notice: draft.ownerId !== project.ownerId ? '业务 Owner 已转交；当前操作权限已更新。' : '项目设置已保存。' };
    }); setTransfer(false);
  };
  if (state.scene === 'loading') return <div style={{ ...s.pad, textAlign: 'center' }}><Spin tip="加载项目设置" /><div style={{ marginTop: 20 }}><Button onClick={() => change({ scene: 'normal' })}>结束加载预览</Button></div></div>;
  if (state.scene === 'error') return <div style={s.pad}><Alert type="error" showIcon title="项目设置加载失败" action={<Button onClick={() => change({ scene: 'normal' })}>重试</Button>} /></div>;
  const settingItems = [{ key: 'basic', label: '基本信息' }, { key: 'sources', label: '仓库与来源' }, ...(access !== 'public' ? [{ key: 'local', label: '我的本机配置' }] : [])];
  return <main ref={settingsRoot} style={{ ...s.stack, padding: 32, margin: 0, gap: 24 }}>
    <Typography.Text type="secondary" style={{ fontSize: 11 }}>{project.teamName} / {project.name}</Typography.Text>
    <div style={s.between}><h1 style={{ ...s.h1, fontSize: 24 }}>项目设置</h1></div>
    <div style={{ display: 'grid', gridTemplateColumns: settingsWidth < 720 ? 'minmax(0,1fr)' : '180px minmax(0,900px)', gap: 24, alignItems: 'start' }}>
      <nav role="tablist" aria-label="项目设置分类" style={{ display: 'flex', flexDirection: settingsWidth < 720 ? 'row' : 'column', flexWrap: settingsWidth < 720 ? 'wrap' : 'nowrap', gap: 6 }}>
        {settingItems.map(item => <Button key={item.key} role="tab" aria-selected={section === item.key} type="text" onClick={() => setSection(item.key)} style={{ textAlign: 'left', justifyContent: 'flex-start', height: 38, padding: '0 14px', color: section === item.key ? colors.purple : colors.muted, background: section === item.key ? colors.tint : 'transparent' }}>{item.label}</Button>)}
      </nav><div style={{ minWidth: 0 }}>
    {section === 'basic' && <section style={{ ...compactPanel, maxWidth: 900, padding: 24 }}><h2 style={{ ...s.h2, marginBottom: 24 }}>基本信息</h2>
      {access === 'public' ? <Descriptions column={1} items={[{ key: 'name', label: '项目名称', children: project.name }, { key: 'description', label: '说明', children: project.description }, { key: 'team', label: '团队', children: project.teamName }, { key: 'owner', label: '业务 Owner', children: members.find(member => member.id === project.ownerId)?.name }, { key: 'access', label: '访问范围', children: '登录用户可只读浏览' }]} /> : <>
        {state.scene === 'conflict' && !conflictResolved && <Alert type="warning" title="编辑期间出现新版本" description={<Space orientation="vertical"><span>当前版本：{project.name} · {project.description}</span><span>我的草稿：{draft.name} · {draft.description}</span><Space wrap><Button onClick={() => { change(current => { const drafts = { ...current.drafts }; delete drafts[key]; return { ...current, drafts }; }); setConflictResolved(true); }}>采用当前版本</Button><Button onClick={() => setConflictResolved(true)}>保留草稿，继续编辑</Button></Space></Space>} style={{ marginBottom: 20 }} />}
        <Form layout="vertical" disabled={!canEdit}>
          <Form.Item label="项目名称" required><Input aria-label="设置项目名称" value={draft.name} onChange={event => updateDraft({ name: event.target.value })} maxLength={120} /></Form.Item>
          <Form.Item label="说明"><Input.TextArea aria-label="设置项目说明" value={draft.description} onChange={event => updateDraft({ description: event.target.value })} rows={3} /></Form.Item>
          <Form.Item label="所属团队"><Typography.Text>{project.teamName}</Typography.Text></Form.Item>
          <Form.Item label="业务 Owner"><Select aria-label="转交业务 Owner" value={draft.ownerId} options={members.map(member => ({ value: member.id, label: member.name }))} onChange={ownerId => updateDraft({ ownerId })} /></Form.Item>
          {canEdit && <Space><Button type="primary" disabled={!draft.name.trim() || !dirty || state.scene === 'conflict' && !conflictResolved} onClick={saveBasic}>保存设置</Button>{dirty && <Typography.Text type="secondary">草稿已保留在本次预览</Typography.Text>}</Space>}
        </Form>
        <div style={{ borderTop: `1px solid ${colors.line}`, marginTop: 24, paddingTop: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }}>
          <Space><h2 style={{ ...s.h2, margin: 0 }}>公开访问</h2><Tag color={project.isPublic ? 'purple' : undefined}>{project.isPublic ? '公开可读' : '仅团队成员'}</Tag><Tooltip title="公开后，所有已登录用户均可在「公开项目」中只读查看项目概览、任务与协作过程；成员本机目录与项目会话不会公开。"><Typography.Text type="secondary">ⓘ</Typography.Text></Tooltip></Space>
          {canEdit && <Switch aria-label="公开项目设置" checked={project.isPublic} onChange={next => {
            if (next) { setPublicConfirm(true); return; }
            change(current => ({ ...current, projects: current.projects.map(item => item.id === project.id ? { ...item, isPublic: false } : item), notice: '项目已设为仅团队成员可见。' }));
          }} />}
        </div>
        <div style={{ borderTop: `1px solid ${colors.line}`, marginTop: 24, paddingTop: 20 }}><h2 style={s.h2}>团队成员</h2><Space wrap style={{ marginTop: 14 }}>{members.map(member => <Space key={member.id}><Avatar size="small">{member.name.slice(0, 1)}</Avatar><span>{member.name}</span>{project.ownerId === member.id && <Tag>业务 Owner</Tag>}</Space>)}</Space></div>
      </>}
    </section>}
    {section === 'sources' && <section style={{ ...compactPanel, maxWidth: 900, padding: 24 }}>{repositoryDetails.repository ? <Descriptions title="代码仓库与任务来源" column={1} items={[{ key: 'repository', label: '代码仓库', children: <a href={project.repositoryUrl} target="_blank" rel="noreferrer">{project.repository} ↗</a> }, { key: 'platform', label: '代码平台', children: `${repositoryDetails.repository.provider} · ${repositoryDetails.repository.host}` }, { key: 'sources', label: '任务来源', children: repositoryDetails.repository.host === 'github.com' ? 'GitHub Issues' : repositoryDetails.repository.host === 'codehub.example.com' ? 'CodeHub 工作项' : '尚未配置' }]} /> : <Alert type="error" title="代码仓库地址无效" description={repositoryDetails.error} />}</section>}
    {section === 'local' && access !== 'public' && <section style={{ ...compactPanel, maxWidth: 900, padding: 24 }}><Form layout="vertical">
      <Form.Item label={`${actor.name}的本机目录`} validateStatus={pathError ? 'error' : undefined} help={pathError || undefined}><Input aria-label="我的项目本机目录" autoFocus={pathFocus > 0} placeholder="/Users/me/projects/my-project" value={path} onChange={event => { setPathError(''); change({ pathDrafts: { ...state.pathDrafts, [key]: event.target.value } }); }} /></Form.Item>
      <Space><Button type="primary" onClick={() => {
        const localPath = path.trim();
        if (localPath && !localPath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(localPath)) { setPathError('请输入本机绝对路径。'); return; }
        change(current => { const pathDrafts = { ...current.pathDrafts }; delete pathDrafts[key]; return { ...current, paths: { ...current.paths, [key]: localPath }, pathDrafts, notice: localPath ? '我的本机目录已保存。' : '我的本机目录已清除。' }; });
      }}>保存本机配置</Button>{state.paths[key] && <Tag>已配置</Tag>}</Space>
      <Typography.Paragraph type="secondary" style={{ marginTop: 16, fontSize: 'var(--ui-font-size-caption)' }}>仅 {actor.name} · {project.name}，预览不访问本机目录。</Typography.Paragraph>
    </Form></section>}
      </div>
    </div>
    <Modal title="转交业务 Owner" open={transfer && canEdit} onCancel={() => setTransfer(false)} okText="确认转交并保存" onOk={save}><p>将「{project.name}」的业务 Owner 转交给 {members.find(member => member.id === draft.ownerId)?.name}。转交后，你将以团队成员身份参与项目。</p></Modal>
    <Modal title="确认公开项目" open={publicConfirm && canEdit} onCancel={() => setPublicConfirm(false)} cancelText="取消" okText="确认公开" onOk={() => {
      change(current => ({ ...current, projects: current.projects.map(item => item.id === project.id ? { ...item, isPublic: true } : item), notice: '项目已设为公开可读。' }));
      setPublicConfirm(false);
    }}><Alert type="warning" showIcon title="公开后，所有已登录用户均可只读访问该项目" description="项目概览、任务列表与协作过程将对团队外成员可见；成员本机目录与项目会话不会公开。请确认项目不含敏感信息。" /></Modal>
  </main>;
}

export function ExperienceProjectNavigation({ context }: { context: UiMountContext }) {
  const state = usePreview();
  const current = state.route ?? initialRoute(context);
  return <div role="group" aria-label="项目列表">{state.projects.filter(project => !state.publicAccess || project.isPublic).map(project => <a key={project.id} className={`child${current.projectId === project.id ? ' active' : ''}`} href={routeUrl({ projectId: project.id, page: current.page })} aria-current={current.projectId === project.id ? 'page' : undefined} onClick={event => { event.preventDefault(); navigate({ projectId: project.id, page: current.page }); }}>{project.name}</a>)}</div>;
}
