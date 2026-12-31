// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { dataPlatformCall, projectDataCall } from './data-platform-call.js';
import { SessionAssociationOperation } from './session-association-operation.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EllipsisOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Collapse, Dropdown, Empty, Select, Space, Tag, Tooltip } from 'antd';
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui';
import { contextIdentity, ownerCall, ProjectRequestError, record } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { Region } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ProjectSessionEntry } from '@icode-teams/internal-session-ui/session-sharing';
import { ux } from './experience-style.js';
import { ScopedICode, type ICodeSessionOpenedDetail } from './experience-icode.js';
import type { TaskSessionLink } from '../../../contracts/task-session.js';
import { taskSessionChangesEvent, type TaskSessionChangesDetail } from './experience-events.js';
import { formatDateTime, formatSessionDisplayTitle, readableCwdTail } from './experience-reading.js';

type Scope = { projectId: string; taskId: string; nodeId?: string };
type Options = { directory: Record<string, unknown> | null; instances: Array<{ owner: Record<string, unknown>; name: string; configuration: Record<string, unknown> }>; sources: Array<{ sessionId: string; workspaceId: string; title: string; owner: Record<string, unknown> }>; nextCursor?: string };
type Link = TaskSessionLink;
type Continuation = { requestId: string; command: Record<string, unknown>; loadAttempted: boolean; receipt?: Record<string, unknown> };
export type LinkSyncDiag = { state: 'synced' | 'syncing' | 'failed' | 'pending'; reason?: string };
export interface LocalSyncDiagnostics {
  jobs: Array<{ bindingId?: string; streamId?: string; lastError?: string; attempts?: number; nextAttemptAt?: number }>;
  sources: Array<{ streamId?: string; identity?: { nativeSessionId?: string }; pending?: string | boolean; dirty?: boolean }>;
  subscriptions?: Array<{ bindingId?: string; streamId?: string; pending?: boolean }>;
  captures: Array<{ streamId?: string; outcome?: string; message?: string; lastError?: string; request?: { identity?: { nativeSessionId?: string } } }>;
  status?: { consent?: { enabled?: boolean }; auth?: string; server?: string; lastError?: string; sync?: { running?: boolean }; queue?: { failed?: number; conflict?: number } };
}
export interface SessionLineageBadge {
  label: string;
  parentSessionId?: string;
  parentStreamId?: string;
  parentSnapshotId?: string;
  parentTitle?: string;
  parentRevision?: number;
}
function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function extractSessionLineage(link: Link, projectSession?: ProjectSessionEntry): SessionLineageBadge | undefined {
  const linkRecord = asPlainRecord(link);
  const projectRecord = asPlainRecord(projectSession);
  const candidates = [
    linkRecord?.continuedFrom,
    linkRecord?.origin,
    asPlainRecord(linkRecord?.lineage)?.continuedFrom,
    asPlainRecord(linkRecord?.lineage)?.parent,
    asPlainRecord(linkRecord?.lineage)?.origin,
    projectRecord?.continuedFrom,
    projectRecord?.origin,
    asPlainRecord(projectRecord?.lineage)?.continuedFrom,
    asPlainRecord(projectRecord?.lineage)?.parent,
    asPlainRecord(projectRecord?.lineage)?.origin,
  ];
  for (const candidate of candidates) {
    if (candidate === 'fork' || candidate === 'import') {
      return { label: 'Fork 派生' };
    }
    const obj = asPlainRecord(candidate);
    if (!obj) continue;
    const parentSessionId = typeof obj.parentSessionId === 'string' ? obj.parentSessionId : typeof obj.sessionId === 'string' ? obj.sessionId : undefined;
    const parentStreamId = typeof obj.streamId === 'string' ? obj.streamId : undefined;
    const parentSnapshotId = typeof obj.parentSnapshotId === 'string' ? obj.parentSnapshotId : typeof obj.snapshotId === 'string' ? obj.snapshotId : undefined;
    const parentTitle = typeof obj.parentTitle === 'string' ? obj.parentTitle : typeof obj.originTitle === 'string' ? obj.originTitle : typeof obj.title === 'string' ? obj.title : undefined;
    const parentRevision = typeof obj.sourceRevision === 'number' ? obj.sourceRevision : typeof obj.parentSourceRevision === 'number' ? obj.parentSourceRevision : undefined;
    const kind = typeof obj.kind === 'string' ? obj.kind : typeof obj.origin === 'string' ? obj.origin : undefined;
    if (parentSessionId || parentStreamId || parentSnapshotId || kind === 'fork' || kind === 'import' || kind === 'stream-register') {
      return { label: 'Fork 派生', parentSessionId, parentStreamId, parentSnapshotId, parentTitle, parentRevision };
    }
  }
  return undefined;
}
export function classifyLinkSync(link: Link, projectSession: ProjectSessionEntry | undefined, currentSubject: string, diag?: LocalSyncDiagnostics): LinkSyncDiag {
  if (link.latestReady) return { state: 'synced' };
  const streamId = projectSession?.streamId;
  const nativeSessionId = link.nativeIdentity?.nativeSessionId;
  const job = diag?.jobs.find(item => (streamId && item.streamId === streamId) || item.bindingId === link.projectSessionId);
  const retryingBackoff = Boolean(job?.lastError && typeof job.nextAttemptAt === 'number' && job.nextAttemptAt > Date.now() && (job.attempts ?? 0) < 3);
  if (job?.lastError && !retryingBackoff) return { state: 'failed', reason: job.lastError };
  const capture = diag?.captures.find(item => (streamId && item.streamId === streamId) || (nativeSessionId && item.request?.identity?.nativeSessionId === nativeSessionId));
  if (capture?.outcome === 'capture-failed' || capture?.lastError) {
    return { state: 'failed', reason: capture.message || capture.lastError || '本地会话抓取失败' };
  }
  const source = diag?.sources.find(item => (streamId && item.streamId === streamId) || (nativeSessionId && item.identity?.nativeSessionId === nativeSessionId));
  if (source?.pending === 'capture-failed' || source?.pending === 'capacity-exceeded') {
    return { state: 'failed', reason: source.pending === 'capacity-exceeded' ? '本地同步队列容量已满，请前往同步管理处理' : '本地会话抓取失败' };
  }
  const isOwner = link.sessionOwnerId === currentSubject;
  if (isOwner && diag?.status) {
    if (diag.status.consent?.enabled === false) return { state: 'failed', reason: '未开启数据采集授权，会话无法上传' };
    if (diag.status.auth && diag.status.auth !== 'ready') return { state: 'failed', reason: '登录状态未就绪，请先重新登录' };
  }
  const subscription = diag?.subscriptions?.find(item => (streamId && item.streamId === streamId) || item.bindingId === link.projectSessionId);
  const sourceActivelyPending = Boolean(source?.pending) && !['capture-failed', 'capacity-exceeded', 'capture-aborted'].includes(String(source?.pending));
  if (projectSession?.pendingPublication?.state === 'pending' || job || capture || subscription?.pending || sourceActivelyPending || source?.dirty || (isOwner && diag?.status?.sync?.running)) {
    return { state: 'syncing' };
  }
  return { state: 'pending' };
}
const names: Record<string, string> = { preparing: '正在准备材料', prepared: '材料已准备', 'not-loaded': '尚未加载上下文', 'awaiting-read': '等待原生会话读取确认', unknown: '结果待核对', loaded: '上下文已读取', unsupported: '实例不支持上下文加载', failed: '失败', 'not-started': '尚未启动', started: '会话已启动', linked: '已关联任务', 'not-linked': '尚未关联任务', capturing: '正在捕获原会话', captured: '已捕获，等待上传', unchanged: '原会话没有新内容', 'create-unknown': '会话创建结果待核对', created: '会话已创建', 'send-unknown': '首轮发送结果待核对', attention: '准备需要处理', 'open-unknown': '终端打开结果待核对', opened: '同一会话已打开' };
const nativeNames: Record<string, string> = { ...names, prepared: '首轮准备已完成' };

export class ContinuationOperation {
  value?: Continuation;
  constructor(private readonly key: string, private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, private readonly call: (command: Record<string, unknown>) => Promise<unknown>, readonly projectId: string) {
    const raw = storage.getItem(key);
    if (raw !== null) { const parsed = record(JSON.parse(raw)); if (typeof parsed.requestId !== 'string' || typeof parsed.loadAttempted !== 'boolean' || !parsed.command) throw new Error('本地接续记录损坏，请核对原请求'); this.value = parsed as unknown as Continuation; this.completeOpenTerminal(this.value.receipt); }
  }
  private completeOpenTerminal(receipt?: Record<string, unknown>) {
    if (receipt?.status !== 'already-open') return false;
    const current = this.value;
    if (!current || current.loadAttempted || current.command.action !== 'task.context.resume.prepare' || receipt.requestId !== current.requestId || record(receipt.native).sessionId !== current.command.sessionId) throw new Error('原终端回执与接续请求不一致');
    const saved = this.storage.getItem(this.key);
    if (saved && record(JSON.parse(saved)).requestId === current.requestId) this.storage.removeItem(this.key);
    this.value = undefined;
    return true;
  }
  private save() { this.storage.setItem(this.key, JSON.stringify(this.value)); }
  private async beforeLaunch(command: Record<string, unknown>) {
    try { return record(await this.call(command)); } catch (error) {
      if (this.value && error instanceof ProjectRequestError && (
        error.status === 409 && error.code === 'task-context-stale' ||
        !this.value.loadAttempted && error.status === 413 && error.code === 'capacity-exceeded'
      )) {
        const saved = this.storage.getItem(this.key);
        if (saved && record(JSON.parse(saved)).requestId === this.value.requestId) this.storage.removeItem(this.key);
        this.value = undefined;
      }
      throw error;
    }
  }
  async prepare(command?: Record<string, unknown>) {
    if (command) { if (this.value || this.storage.getItem(this.key) !== null) throw new Error('已有接续请求，请核对后再新建'); const requestId = crypto.randomUUID(); this.value = { requestId, command: { ...command, requestId }, loadAttempted: false }; this.save(); }
    if (!this.value) throw new Error('尚未选择接续来源');
    const receipt = this.value.loadAttempted ? record(await this.call(this.value.command)) : await this.beforeLaunch(this.value.command);
    if (!this.completeOpenTerminal(receipt)) { this.value.receipt = receipt; this.save(); }
    return receipt;
  }
  async load() {
    if (!this.value || this.value.receipt?.preparation !== 'prepared') throw new Error('材料尚未准备完成');
    const stored = this.storage.getItem(this.key); const current = stored === null ? undefined : record(JSON.parse(stored));
    if (current?.requestId !== this.value.requestId || current.loadAttempted === true || this.value.loadAttempted) throw new Error('已发起过原生加载，请核对原请求');
    this.value.loadAttempted = true; this.save();
    this.value.receipt = await this.beforeLaunch({ action: 'task.context.load', projectId: this.projectId, requestId: this.value.requestId });
    this.save(); return this.value.receipt;
  }
  async observe(action: 'task.context.get' | 'task.context.reconcile' = 'task.context.get') {
    if (!this.value) throw new Error('没有接续请求');
    this.value.receipt = record(await this.call({ action, projectId: this.projectId, requestId: this.value.requestId }));
    if (action === 'task.context.get' && this.value.receipt.preparation === 'prepared' && this.value.receipt.context === 'not-loaded' && this.value.receipt.start === 'not-started') this.value.loadAttempted = false;
    this.save(); return this.value.receipt;
  }
  async review() {
    if (!this.value) throw new Error('没有接续请求');
    this.value.receipt = record(await this.call({ action: 'task.context.review', projectId: this.projectId, requestId: this.value.requestId })); this.save(); return this.value.receipt;
  }
  finish() { if (!this.value?.receipt || record(this.value.receipt.association).status !== 'linked') throw new Error('接续尚未关联，原请求必须保留'); this.storage.removeItem(this.key); this.value = undefined; }
}

const noopSubscribe = () => () => {};
function useRegionPresent(context: UiMountContext, target: string, fallback = true): boolean {
  const regions = context.regions;
  const store = useMemo(() => {
    if (!regions?.has) return { subscribe: noopSubscribe, read: () => fallback };
    if (regions.observe) return regions.observe(target);
    const subscribe = regions.subscribe ? (listener: () => void) => regions.subscribe!(listener) : noopSubscribe;
    return { subscribe, read: () => Boolean(regions.has!(target)) };
  }, [regions, target, fallback]);
  return useSyncExternalStore(store.subscribe, store.read);
}

export function LiveSessionPanel({ context, input, taskId, nodeId, taskTitle, nodeTitle, roundId, hasPrimary = false, onSessionOpened, onSessionCountChange }: { context: UiMountContext; input: ProjectExperienceInput; taskId: string; nodeId?: string; taskTitle?: string; nodeTitle?: string; roundId?: string; hasPrimary?: boolean; onSessionOpened?(detail: ICodeSessionOpenedDetail): void; onSessionCountChange?(count: { total: number; hasMore: boolean }): void }) {
  const hasSessionsRegion = useRegionPresent(context, 'project.sessions', true);
  const hasSyncRegion = useRegionPresent(context, 'page.agent-sessions.actions', true);
  const scope: Scope = useMemo(() => ({ projectId: input.project.id, taskId, ...(nodeId === undefined ? {} : { nodeId }) }), [input.project.id, taskId, nodeId]);
  const taskScope: Scope = useMemo(() => ({ projectId: input.project.id, taskId }), [input.project.id, taskId]);
  const [options, setOptions] = useState<Options>();
  const [links, setLinks] = useState<Link[]>([]), [after, setAfter] = useState<string | null>(null);
  const [taskLinks, setTaskLinks] = useState<Link[]>([]);
  const [hasMoreLinks, setHasMoreLinks] = useState(false);
  const [linksLoaded, setLinksLoaded] = useState(false);
  const skipNextCloseReloadRef = useRef(false);
  const onSessionCountChangeRef = useRef(onSessionCountChange);
  useEffect(() => {
    onSessionCountChangeRef.current = onSessionCountChange;
  }, [onSessionCountChange]);
  const [projectSessions, setProjectSessions] = useState<ProjectSessionEntry[]>([]), [projectAfter, setProjectAfter] = useState<string>(), [projectSessionId, setProjectSessionId] = useState(''), [reading, setReading] = useState<{ sessionId: string; mode: 'read' | 'fork' }>();
  const [syncDiag, setSyncDiag] = useState<LocalSyncDiagnostics>();
  const [sourceId, setSourceId] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [busy, setBusy] = useState(() => input.access !== 'public'), [error, setError] = useState(''), [captureState, setCaptureState] = useState('');
  const [receipt, setReceipt] = useState<Record<string, unknown>>();
  const [continuation, setContinuation] = useState<ContinuationOperation>();
  const [entry, setEntry] = useState<{ mode: 'default' | 'new' }>();
  const identityKey = JSON.stringify(contextIdentity(context));
  const signal = context.signal;
  const callContext = useMemo(
    () => ({ signal, observation: context.observation, regionInput: { requestIdentity: JSON.parse(identityKey) } }) as UiMountContext,
    [signal, context.observation, identityKey],
  );
  const call = useCallback((command: Record<string, unknown>) => ownerCall(callContext, 'team-collaboration', command, signal), [callContext, signal]);
  const associationOperation = useMemo(() => new SessionAssociationOperation(`task-association:${JSON.stringify([JSON.parse(identityKey), scope])}`, localStorage, scope, call), [identityKey, scope, call]);
  const taskAssociationOperation = useMemo(() => nodeId === undefined ? associationOperation : new SessionAssociationOperation(`task-association:${JSON.stringify([JSON.parse(identityKey), taskScope])}`, localStorage, taskScope, call), [nodeId, associationOperation, identityKey, taskScope, call]);
  const pendingAssociation = associationOperation.value ? associationOperation : taskAssociationOperation;
  const run = useCallback(async (work: () => Promise<void>) => { setError(''); setBusy(true); try { await work(); } catch (cause) { if (!signal.aborted) setError(failureMessage(cause)); } finally { setBusy(false); } }, [signal]);
  const loadSyncDiag = useCallback(async (loadedLinks: Link[]) => {
    if (!hasSessionsRegion || !loadedLinks.some(item => !item.latestReady)) {
      setSyncDiag(undefined);
      return;
    }
    if (!hasSyncRegion) {
      setSyncDiag(undefined);
      return;
    }
    const [queueRaw, statusRaw] = await Promise.all([
      dataPlatformCall(callContext, { action: 'shared-session.queue.status' }, signal),
      dataPlatformCall(callContext, { action: 'status' }, signal),
    ]);
    const queue = record(queueRaw);
    const status = record(statusRaw);
    setSyncDiag({
      jobs: Array.isArray(queue.jobs) ? queue.jobs as LocalSyncDiagnostics['jobs'] : [],
      sources: queue.sources && typeof queue.sources === 'object' && !Array.isArray(queue.sources) ? Object.values(queue.sources as Record<string, LocalSyncDiagnostics['sources'][number]>) : [],
      subscriptions: Array.isArray(queue.subscriptions) ? queue.subscriptions as LocalSyncDiagnostics['subscriptions'] : [],
      captures: queue.captures && typeof queue.captures === 'object' && !Array.isArray(queue.captures) ? Object.values(queue.captures as Record<string, LocalSyncDiagnostics['captures'][number]>) : [],
      status: status as LocalSyncDiagnostics['status'],
    });
  }, [callContext, hasSessionsRegion, hasSyncRegion, signal]);
  const loadLinks = useCallback(async (cursor = '') => {
    const [resultRaw, projectListRaw] = await Promise.all([
      call({ action: 'task.session.list', scope, after: cursor }),
      !cursor && hasSessionsRegion ? projectDataCall(callContext, { action: 'project-session.list', projectId: scope.projectId, limit: 50 }, signal) : Promise.resolve(undefined),
    ]);
    const result = record(resultRaw);
    if (!Array.isArray(result.sessions)) throw new Error('共享会话列表无效');
    const fetchedLinks = result.sessions as Link[];
    const primaryHasMore = result.hasMore === true || typeof result.nextCursor === 'string';
    setLinks(previous => cursor ? [...previous, ...fetchedLinks] : fetchedLinks);
    setAfter(typeof result.nextCursor === 'string' ? result.nextCursor : null);
    if (!hasSessionsRegion) {
      setProjectSessions([]);
      setProjectAfter(undefined);
    } else if (projectListRaw !== undefined) {
      const projectList = record(projectListRaw);
      if (!Array.isArray(projectList.sessions)) throw new Error('项目会话列表无效');
      setProjectSessions(projectList.sessions as ProjectSessionEntry[]);
      setProjectAfter(typeof projectList.next === 'string' ? projectList.next : undefined);
    }
    let fetchedTaskLinks: Link[] = [];
    let taskHasMore = false;
    if (!cursor && nodeId !== undefined) {
      const taskResult = record(await call({ action: 'task.session.list', scope: taskScope, after: '' }));
      if (!Array.isArray(taskResult.sessions)) throw new Error('任务级共享会话列表无效');
      fetchedTaskLinks = taskResult.sessions as Link[];
      taskHasMore = taskResult.hasMore === true || typeof taskResult.nextCursor === 'string';
      setTaskLinks(fetchedTaskLinks);
    } else if (!cursor) {
      setTaskLinks([]);
    }
    setHasMoreLinks(previous => cursor ? previous || primaryHasMore : primaryHasMore || taskHasMore);
    setLinksLoaded(true);
    if (!cursor) await loadSyncDiag([...fetchedLinks, ...fetchedTaskLinks]);
  }, [call, callContext, hasSessionsRegion, signal, scope, taskScope, nodeId, loadSyncDiag]);
  useEffect(() => {
    if (input.access === 'public') return;
    void run(async () => {
      const identity = JSON.parse(identityKey) as ReturnType<typeof contextIdentity>;
      const operation = new ContinuationOperation(`task-context:${JSON.stringify([identity, scope])}`, sessionStorage, call, scope.projectId);
      setContinuation(operation); setReceipt(operation.value?.receipt);
      await loadLinks();
    });
  }, [identityKey, input.access, scope, call, loadLinks, run]);
  useEffect(() => {
    if (input.access === 'public') return;
    const identity = JSON.parse(identityKey) as ReturnType<typeof contextIdentity>;
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<TaskSessionChangesDetail>).detail;
      if (!detail || detail.projectId !== scope.projectId || detail.taskId !== scope.taskId || detail.identity?.subject !== identity.subject || detail.identity.serviceBindingId !== identity.serviceBindingId) return;
      void run(() => loadLinks());
    };
    window.addEventListener(taskSessionChangesEvent, changed);
    return () => window.removeEventListener(taskSessionChangesEvent, changed);
  }, [identityKey, input.access, scope, run, loadLinks]);
  const knownTarget = useMemo(() => (taskTitle || nodeTitle ? { taskKey: taskId, taskTitle, nodeTitle } : { taskKey: taskId }), [taskId, taskTitle, nodeTitle]);
  const projectSessionMap = useMemo(() => new Map(projectSessions.map(item => [item.sessionId, item])), [projectSessions]);
  const seenLinkIds = new Set(links.map(item => item.scope.linkId));
  const allLinks = [...links, ...taskLinks.filter(item => !seenLinkIds.has(item.scope.linkId))];
  const allLinksCount = allLinks.length;
  useEffect(() => {
    if (input.access === 'public' || !linksLoaded) return;
    onSessionCountChangeRef.current?.({ total: allLinksCount, hasMore: hasMoreLinks });
  }, [input.access, linksLoaded, allLinksCount, hasMoreLinks]);
  if (input.access === 'public') return <Alert type="info" title="公开只读，不开放原生会话正文或会话加载" />;
  const prepareAndLoad = async (command?: Record<string, unknown>) => {
    if (!continuation) throw new Error('会话请求尚未就绪');
    let result = await continuation.prepare(command); setReceipt(result);
    if (result.status === 'already-open') return;
    for (let page = 0; result.preparation === 'preparing' && page < 513; page++) { result = await continuation.prepare(); setReceipt(result); }
    if (result.preparation === 'preparing') throw new Error('上下文材料尚未全部准备，请继续原请求。');
    if (result.preparation === 'prepared') { setReceipt(await continuation.load()); await loadLinks(); }
  };
  const currentSubject = (JSON.parse(identityKey) as ReturnType<typeof contextIdentity>).subject;
  const displayedLinks = allLinks.map(link => {
    const projectSession = projectSessionMap.get(link.projectSessionId);
    const linkCwd = link.latestReady?.snapshotRef?.descriptor?.source?.cwd
      ?? link.latestSnapshot?.descriptor?.source?.cwd
      ?? projectSession?.latestReadySnapshotRef?.descriptor?.source?.cwd
      ?? (typeof (link as unknown as Record<string, unknown>).cwd === 'string' ? String((link as unknown as Record<string, unknown>).cwd) : undefined);
    const dirLabel = readableCwdTail(linkCwd);
    const displayTitle = formatSessionDisplayTitle(link.title, {
      nodeTitle: link.scope.nodeId ? nodeTitle : undefined,
      cwd: linkCwd,
      timestamp: link.latestReady?.syncedAt ?? link.createdAt,
      idHint: link.nativeIdentity?.nativeSessionId,
      includeTime: !link.latestReady?.syncedAt,
    });
    const showDirTag = Boolean(dirLabel && !displayTitle.includes(dirLabel));
    const member = input.members.find(entry => entry.id === link.sessionOwnerId)?.name ?? '成员';
    const collisionKey = JSON.stringify([Boolean(link.scope.nodeId), displayTitle, showDirTag ? dirLabel : '', member]);
    return { link, projectSession, linkCwd, dirLabel, displayTitle, showDirTag, member, collisionKey };
  });
  const labelCounts = new Map<string, number>();
  for (const item of displayedLinks) labelCounts.set(item.collisionKey, (labelCounts.get(item.collisionKey) ?? 0) + 1);
  const alreadyOpen = receipt?.status === 'already-open';
  const source = options?.sources.find(source => source.sessionId === sourceId);
  const selected = source && allLinks.find(link =>
    link.nativeIdentity.nativeSessionId === source.sessionId &&
    link.nativeIdentity.instanceId === source.owner.instanceId &&
    link.nativeIdentity.adapterId === source.owner.adapterId &&
    link.scope.nodeId === scope.nodeId);
  const showManualControls = manualOpen || Boolean(options) || Boolean(continuation?.value) || Boolean(pendingAssociation.value);
  return <div style={ux.stack}>
    {error && <Alert type="error" title={error} />}
    {pendingAssociation.value && <Alert type="warning" title="关联操作结果待核对" action={<Button disabled={busy} loading={busy} onClick={() => void run(async () => { await pendingAssociation.execute(); await loadLinks(); })}>重试原关联操作</Button>} />}
    <Space wrap align="center">
      <strong>关联会话</strong>
      {!hasPrimary && <Button type="primary" disabled={busy || !!continuation?.value} onClick={() => setEntry({ mode: 'default' })}>用 Agent 处理</Button>}
      <Button disabled={busy || !!continuation?.value} onClick={() => setEntry({ mode: 'new' })}>新建会话</Button>
      <Tooltip title="刷新"><Button type="text" aria-label="刷新" icon={<ReloadOutlined />} loading={busy} onClick={() => { void run(async () => { await loadLinks(); setCaptureState(''); }); }} /></Tooltip>
    </Space>
    {displayedLinks.length ? displayedLinks.map(({ link, projectSession, linkCwd, dirLabel, displayTitle, showDirTag, member, collisionKey }) => {
      const nativeId = link.nativeIdentity?.nativeSessionId;
      const colliding = (labelCounts.get(collisionKey) ?? 0) > 1;
      const lineage = extractSessionLineage(link, projectSession);
      const parentTitle = lineage
        ? lineage.parentTitle
          ?? (lineage.parentSessionId ? allLinks.find(item => item.projectSessionId === lineage.parentSessionId)?.title ?? projectSessionMap.get(lineage.parentSessionId)?.title : undefined)
          ?? (lineage.parentStreamId ? projectSessions.find(item => item.streamId === lineage.parentStreamId)?.title : undefined)
        : undefined;
      const lineageTooltip = lineage
        ? parentTitle
          ? `派生自：${formatSessionDisplayTitle(parentTitle, { nodeTitle: link.scope.nodeId ? nodeTitle : undefined, includeTime: false })}${lineage.parentRevision ? `（v${lineage.parentRevision}）` : ''}`
          : lineage.parentRevision
            ? `基于原会话快照 v${lineage.parentRevision} Fork 派生`
            : '基于已有共享会话 Fork 派生'
        : undefined;
      const diag = classifyLinkSync(link, projectSession, currentSubject, syncDiag);
      const snapshotReady = Boolean(link.latestReady || projectSession?.latestReadySnapshotRef);
      const snapshotTime = link.latestReady?.syncedAt ?? projectSession?.syncedAt;
      const readable = (link.hasTextIndex ?? projectSession?.hasTextIndex) === true && projectSession?.meaningful !== false;
      const syncNode = snapshotReady ? (
        <span>{snapshotTime ? `快照同步于 ${formatDateTime(snapshotTime)}` : '快照已就绪'}</span>
      ) : readable ? (
        <Tag color="blue" style={{ margin: 0 }}>可查阅</Tag>
      ) : diag.state === 'failed' ? (
        <Space size={4} wrap>
          <Tooltip title={diag.reason}>
            <Tag color="error" style={{ margin: 0 }}>同步失败</Tag>
          </Tooltip>
          <a href="#agent-sessions" onClick={event => event.stopPropagation()} style={{ fontSize: 12, color: 'inherit', textDecoration: 'underline' }}>前往同步管理</a>
        </Space>
      ) : diag.state === 'syncing' ? (
        <Tag color="processing" style={{ margin: 0 }}>同步中</Tag>
      ) : (
        <Tooltip title="新会话尚未生成首次云端快照，终端运行并落盘后将自动同步">
          <Tag style={{ margin: 0 }}>待首次同步</Tag>
        </Tooltip>
      );
      const continuable = (link.canContinue ?? projectSession?.canContinue) !== false && (readable || snapshotReady);
      const reason = diag.state === 'failed' ? diag.reason : '历史对话尚未就绪';
      const continueReason = !continuable ? (readable || snapshotReady ? '当前会话不允许接续' : diag.reason || '尚无可接续的历史对话或原生记录')
        : continuation?.value ? '请先完成原接续请求' : undefined;
      return <div role="group" key={link.scope.linkId} aria-label={displayTitle} style={{ ...ux.card, display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: '1 1 280px', minWidth: 0, overflowWrap: 'anywhere', display: 'grid', gap: 5 }}>
          <Space size={6} wrap>
            <Tag style={{ margin: 0, color: 'var(--ui-color-text-secondary)' }}>{link.scope.nodeId ? '节点' : '任务级'}</Tag>
            {lineage && <Tooltip title={lineageTooltip}><Tag color="purple" style={{ margin: 0 }}>{lineage.label}</Tag></Tooltip>}
            <strong>{displayTitle}</strong>
            {showDirTag && <Tag style={{ margin: 0, color: 'var(--ui-color-text-secondary)' }}>{dirLabel}</Tag>}
            {colliding && nativeId && <Tooltip title={<span style={{ whiteSpace: 'pre-wrap' }}>{`会话 ID：${nativeId}${linkCwd ? `\n${linkCwd}` : ''}`}</span>}><Tag style={{ margin: 0 }}>#{nativeId.slice(-8)}</Tag></Tooltip>}
          </Space>
          <Space size={6} wrap style={{ color: 'var(--ui-color-text-secondary)', fontSize: 12 }}>
            <span>{member}</span>
            {syncNode}
            {snapshotReady && !readable && <span>{diag.state === 'failed' ? '问答同步失败' : '问答未就绪'}</span>}
          </Space>
        </div>
        <Space size={6} wrap>
          {hasSessionsRegion && (
            <>
              <Tooltip title={!readable ? reason : undefined}>
                <span><Button type="link" size="small" disabled={busy || !readable} onClick={() => setReading({ sessionId: link.projectSessionId, mode: 'read' })}>查看问答</Button></span>
              </Tooltip>
              <Tooltip title={continueReason}>
                <span><Button size="small" disabled={busy || !continuable || !!continuation?.value} onClick={() => setReading({ sessionId: link.projectSessionId, mode: 'fork' })}>从此会话继续</Button></span>
              </Tooltip>
            </>
          )}
          <Dropdown trigger={['click']} menu={{ items: [
            ...(hasSessionsRegion && hasSyncRegion && diag.state === 'failed' && link.sessionOwnerId === currentSubject ? [{
              key: 'retry', label: '重试同步', disabled: busy, onClick: () => void run(async () => {
                await dataPlatformCall(context, { action: 'shared-session.drain' }, context.signal);
                await loadLinks();
              }),
            }] : []),
            { key: 'unlink', label: '解除任务关联', danger: true, disabled: busy || !!pendingAssociation.value,
              onClick: () => void run(async () => {
                const operation = link.scope.nodeId === undefined ? taskAssociationOperation : associationOperation;
                await operation.execute({ action: 'task.session.unlink', scope: link.scope, operationId: crypto.randomUUID() });
                await loadLinks();
              }) },
          ] }}><Button size="small" aria-label="更多会话操作" icon={<EllipsisOutlined />} /></Dropdown>
        </Space>
      </div>;
    }) : <Empty description="暂无关联会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
    {after && <Button style={{ alignSelf: 'flex-start' }} onClick={() => { void run(() => loadLinks(after)); }}>更多关联会话</Button>}
    {hasSessionsRegion && reading && <Region context={context} target="project.sessions" input={{ projectId: scope.projectId, sessionId: reading.sessionId, initialMode: reading.mode, modal: true, targetScope: scope, members: input.members, requestIdentity: contextIdentity(context) }} onIntent={intent => { if (intent && typeof intent === 'object' && (intent as { type?: unknown }).type === 'project-session.close') setReading(undefined); }} />}
    {hasSessionsRegion ? (
      <Collapse
        size="small"
        activeKey={showManualControls ? ['manual'] : []}
        onChange={keys => setManualOpen(Array.isArray(keys) ? keys.includes('manual') : keys === 'manual')}
        items={[{
          key: 'manual',
          label: '手动关联与本机会话',
          children: <div style={{ ...ux.stack, gap: 10 }}>
            <Space wrap align="center">
              <Select aria-label="关联项目会话" showSearch optionFilterProp="label" placeholder="选择项目会话" value={projectSessionId || undefined} onChange={value => { setProjectSessionId(value); }} style={{ width: 260, maxWidth: '100%' }} options={projectSessions.map(session => ({ value: session.sessionId, label: formatSessionDisplayTitle(session.title || '', { nodeTitle, cwd: session.latestReadySnapshotRef?.descriptor?.source?.cwd, timestamp: session.syncedAt ?? session.claimedAt, idHint: session.identity.nativeSessionId }) }))} />
              <Button disabled={busy || !!pendingAssociation.value || !projectSessionId} onClick={() => void run(async () => { await associationOperation.execute({ action: 'task.session.link', scope: { ...scope, linkId: crypto.randomUUID() }, sessionId: projectSessionId, roundId: roundId ?? null, operationId: crypto.randomUUID() }); setProjectSessionId(''); await loadLinks(); })}>关联已有会话</Button>
              {projectAfter && <Button loading={busy} onClick={() => void run(async () => { const page = record(await projectDataCall(context, { action: 'project-session.list', projectId: scope.projectId, after: projectAfter, limit: 50 }, context.signal)); if (!Array.isArray(page.sessions)) throw new Error('项目会话列表无效'); setProjectSessions(previous => [...previous, ...page.sessions as ProjectSessionEntry[]]); setProjectAfter(typeof page.next === 'string' ? page.next : undefined); })}>更多项目会话</Button>}
            </Space>
            <Space wrap align="center">
              <Button disabled={busy} onClick={() => void run(async () => { const result = record(await call({ action: 'task.session.options', scope })); if (!Array.isArray(result.instances) || !Array.isArray(result.sources)) throw new Error('原生会话选项无效'); setOptions(result as unknown as Options); })}>选择本机会话</Button>
              <Select disabled={busy} aria-label="选择本机会话" showSearch optionFilterProp="label" placeholder="选择本机会话" value={sourceId || undefined} onChange={value => { setSourceId(value); }} style={{ width: 260, maxWidth: '100%' }} options={options?.sources.map(item => ({ value: item.sessionId, label: formatSessionDisplayTitle(item.title || '', { nodeTitle, idHint: item.sessionId }) || '未命名会话' }))} />
              {options?.nextCursor && <Button onClick={() => { void run(async () => { const next = record(await call({ action: 'task.session.options', scope, cursor: options.nextCursor })); if (!Array.isArray(next.sources)) throw new Error('原生会话分页无效'); setOptions({ ...options, sources: [...options.sources, ...next.sources as Options['sources']], nextCursor: typeof next.nextCursor === 'string' ? next.nextCursor : undefined }); }); }}>更多本机会话</Button>}
              <Button disabled={!source || busy || !!pendingAssociation.value} onClick={() => { void run(async () => { if (!source) return; const project = record(await projectDataCall(context, { action: 'project-session.assign', projectId: scope.projectId, sessionId: source.sessionId, nativeOwner: source.owner }, context.signal)); await associationOperation.execute({ action: 'task.session.link', operationId: crypto.randomUUID(), scope: { ...scope, linkId: crypto.randomUUID() }, roundId: roundId ?? null, sessionId: project.bindingId }); setCaptureState('linked'); await loadLinks(); }); }}>关联本机会话</Button>
              <Button disabled={!source || !selected || selected.nativeIdentity.nativeSessionId !== source.sessionId || busy || !!continuation?.value} onClick={() => { void run(async () => { if (!source || !selected) return; if (!continuation || continuation.value) throw new Error('请先完成或核对当前会话请求。');
                await prepareAndLoad({ action: 'task.context.resume.prepare', scope: selected.scope, owner: source.owner, sessionId: source.sessionId }); }); }}>打开本机会话</Button>
            </Space>
            {captureState && <Tag style={{ alignSelf: 'flex-start' }}>{names[captureState] ?? captureState}</Tag>}
          </div>,
        }]}
      />
    ) : (
      <div role="status" style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>
        未启用会话管理插件，暂不支持手动关联云端或本机会话。
      </div>
    )}
    {entry && (
      <ScopedICode
        context={context}
        input={input}
        scope={nodeId === undefined ? { kind: 'task', taskId } : { kind: 'node', taskId, nodeId }}
        knownTarget={knownTarget}
        {...entry}
        onOpened={detail => {
          skipNextCloseReloadRef.current = true;
          onSessionOpened?.(detail);
        }}
        close={() => {
          setEntry(undefined);
          if (skipNextCloseReloadRef.current) {
            skipNextCloseReloadRef.current = false;
            return;
          }
          void run(() => loadLinks());
        }}
      />
    )}
    {alreadyOpen && <Alert type="warning" title="原会话已打开，无法确认是否已加载最新任务进展" description={String(receipt.message)}
      action={<Button disabled={busy} onClick={() => { setReceipt(undefined); setEntry({ mode: 'new' }); }}>新建会话继续</Button>} />}
    {continuation?.value && <div style={ux.card}>
      <div style={ux.row}>{receipt?.preparation !== undefined && <><Tag>{names[String(receipt.preparation)] ?? String(receipt.preparation)}</Tag><Tag>{names[String(receipt.context)] ?? String(receipt.context)}</Tag><Tag>{names[String(receipt.start)] ?? String(receipt.start)}</Tag><Tag>{names[String(record(receipt.association).status)] ?? String(record(receipt.association).status)}</Tag></>}</div>
      {receipt?.nativePreparation !== undefined && <Tag>{nativeNames[String(record(receipt.nativePreparation).stage)] ?? String(record(receipt.nativePreparation).stage)}</Tag>}
      {receipt?.handoff !== undefined && <Alert type="info" title={String(record(receipt.handoff).message)} description={typeof record(receipt.handoff).instructions === 'string' ? String(record(receipt.handoff).instructions) : undefined} />}
      {typeof receipt?.diagnostic === 'string' && <Alert type="warning" title={receipt.diagnostic} />}
      {receipt?.nativeReview !== undefined && record(receipt.nativeReview).status === 'opened' && <Alert type="info" title="已打开原有未完成会话；准备仍未完成。" />}
      <Space wrap style={{ marginTop: 12 }}>
        <Button disabled={busy || continuation.value.loadAttempted || receipt?.preparation === 'prepared'} onClick={() => { void run(() => prepareAndLoad()); }}>继续准备</Button>
        <Button type="primary" disabled={busy || receipt?.preparation !== 'prepared' || continuation.value.loadAttempted} onClick={() => { void run(async () => { setReceipt(await continuation.load()); await loadLinks(); }); }}>启动并加载上下文</Button>
        <Button disabled={busy} onClick={() => { void run(async () => { setReceipt(await continuation.observe()); await loadLinks(); }); }}>核对原请求</Button>
        {receipt?.native !== undefined && receipt.nativePreparation !== undefined && ['send-unknown', 'attention', ...(receipt.context === 'loaded' ? [] : ['prepared'])].includes(String(record(receipt.nativePreparation).stage)) && <Button disabled={busy} onClick={() => { void run(async () => setReceipt(await continuation.review())); }}>查看未完成会话</Button>}
        <Button disabled={busy || receipt?.context !== 'loaded' || receipt?.start !== 'started' || receipt?.association !== undefined && record(receipt.association).status === 'linked'} onClick={() => { void run(async () => { setReceipt(await continuation.observe('task.context.reconcile')); await loadLinks(); }); }}>重试关联</Button>
        {receipt?.association !== undefined && record(receipt.association).status === 'linked' && <Button onClick={() => { continuation.finish(); setReceipt(undefined); }}>完成本次接续</Button>}
      </Space>
    </div>}
  </div>;
}
