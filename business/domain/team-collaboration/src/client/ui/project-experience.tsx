// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { WorkflowNodeDetails, effectiveWorkflowNode } from '@icode-teams/internal-collab-ui/workflow';
import { contextIdentity, ownerCall, record, useRead } from '@icode-teams/plugin-sdk/ui/workspace';
import { assertCurrentProjectInput, projectSelectionState, type ProjectBlueprintRead } from '@icode-teams/plugin-sdk/foundation/workspace';
import { collaborationAssistant } from './assistant-page.js';
import { LiveTemplateStandard, TemplateStandardDetails, type FixedNodeTemplate } from './experience-template.js';
import { NodeWorkHeading, NodeWorkRecord } from './experience-node-work.js';
import { groupMaterialVersions, resultMaterialVersions } from './experience-materials.js';
import { LiveApplicabilityPanel } from "./experience-applicability.js";
import { LiveSessionPanel } from "./experience-sessions.js";
import { formatSessionOpenedNotice, ScopedICode, type ICodeSessionOpenedDetail } from "./experience-icode.js";
import { taskSessionChangesEvent, type TaskSessionChangesDetail } from "./experience-events.js";
import type { WorkSessionScope } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Dropdown,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Spin,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import { CheckOutlined, DeleteOutlined, DownloadOutlined, FileMarkdownOutlined, FileOutlined, FilePdfOutlined, FileTextOutlined, LinkOutlined, LockOutlined, MenuFoldOutlined, MenuUnfoldOutlined, MoreOutlined, PlusOutlined, PullRequestOutlined, SearchOutlined, UpOutlined, DownOutlined } from '@ant-design/icons';
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { mountReact, Region } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  normalizeTaskMaterialLinkUrl,
  projectExperienceInput,
  sanitizeTaskMaterialTitle,
  type ProjectExperienceInput,
  type TaskExternalRecordsInput,
  type TaskExternalRecordsIntent,
  type WorkflowTrialInput,
} from "@icode-teams/plugin-sdk/ui/workspace";
import {
  canDecideNode,
  canManageTask,
  experienceController,
  experienceMemberName,
  initialWorkflow,
  taskStatus,
  type PreviewTask,
  type PreviewNode,
  type Submission,
} from "./experience-model.js";
import {
  ExperienceDialogs,
  type DialogState,
  type ExperienceDialog,
} from "./experience-dialogs.js";
import { TaskGraph } from "./experience-graph.js";
import { NodeOwnerControl, NodeStatusControl, nodeStatusActions, type NodeAction } from './experience-node-actions.js';
import { TypeFlowPreview } from './experience-type-change.js';
import { formatExperienceError, LiveExperienceController, liveExperienceController, type ProjectExperienceController } from "./experience-live.js";
import { SyncRequirements } from './experience-sync.js';
import { TaskManagementPanel } from './task-management-panel.js';
import { ProjectOverviewPage } from './project-overview-page.js';
import { blueprintDomainCatalog, TaskDomainBadges, TaskDomainEditorModal, UNASSIGNED_DOMAIN_LABEL } from './task-domain-ui.js';
import { useRegionAvailable } from './region-probe.js';
import { nodeUx, statusColor, ux } from "./experience-style.js";
import { taskDisplayId, TaskIdentifier } from './experience-task-identity.js';
import { CompactReading, compactRecordTime, firstMeaningfulSentence, FormattedResultText, formatDateTime, normalizeNodeDisplayText, readableInput, ReadingDrawer, type ReadingDetail } from './experience-reading.js';
import { Person, RelativeTime } from './experience-person.js';
import { filterPersonOption, personOptions } from '@icode-teams/plugin-sdk/ui/workspace';
import { lastActivity, PhaseBadge, phaseTone, workspacePhase, workspacePrimary } from './experience-workspace-phase.js';

const collaborationAssistantDependencies = [projectSelectionState] as const;

const DEFAULT_WORKSPACE_STATUS = "未完成";
const WORKSPACE_STATUS_OPTIONS = [
  { value: DEFAULT_WORKSPACE_STATUS, label: "未完成" },
  { value: "", label: "全部状态" },
  ...["进行中", "待开始", "已完成", "已取消", "历史需求"].map(value => ({ value, label: value })),
];
const stateLabel = (task: PreviewTask) =>
  task.lifecycle === "cancelled"
      ? "已取消"
      : taskStatus(task);
const workspaceStatusRank = (task: PreviewTask) => {
  const label = stateLabel(task);
  if (label === "进行中") return 0;
  if (label === "待开始") return 1;
  if (label === "已完成") return 2;
  return 3;
};
function Status({ task }: { task: PreviewTask }) {
  const label = stateLabel(task);
  const tone = phaseTone[label];
  return (
    <Tag
      style={{
        margin: 0,
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        borderRadius: 999,
        padding: "0 8px",
        fontSize: 11.5,
        lineHeight: "20px",
        fontWeight: 550,
        color: tone.color,
        background: tone.background,
        borderColor: "transparent",
      }}
    >
      <span aria-hidden="true" style={{ width: 5, height: 5, borderRadius: "50%", background: tone.dot, flexShrink: 0 }} />
      {label}
    </Tag>
  );
}
interface WorkspacePreferences {
  showList: boolean;
  flowClosed: boolean;
  search: string;
  owner: string;
  type: string;
  status: string;
  mine: boolean;
}
const workspacePreferences = new Map<string, WorkspacePreferences>();
interface ExperienceProps {
  context: UiMountContext;
  input: ProjectExperienceInput;
  trial?: WorkflowTrialInput;
}
function ScopedExperience(props: ExperienceProps) {
  const { context, input } = props;
  const [controller] = useState(() => context.preview ? experienceController(input.project.id, input.scene === "empty") : liveExperienceController(context, input));
  useLayoutEffect(() => { if (controller instanceof LiveExperienceController) controller.updateInput(input); }, [controller, input]);
  const active = input.page !== 'settings';
  useEffect(() => active && controller instanceof LiveExperienceController ? controller.start() : undefined, [controller, active]);
  useEffect(() => {
    if (!active || !(controller instanceof LiveExperienceController) || input.page === 'tasks') return;
    void controller.setListQuery({}).catch(cause => {
      if (!context.signal.aborted) controller.change(state => { state.listError = formatExperienceError(cause); });
    });
  }, [controller, active, input.page, context.signal]);
  return active ? <ProjectExperience {...props} controller={controller} /> : null;
}
function scrollChildIntoContainerView(
  container: HTMLElement | null,
  child: HTMLElement | null,
  axes: { vertical?: boolean; horizontal?: boolean },
) {
  if (!container || !child) return;
  const containerRect = container.getBoundingClientRect();
  const childRect = child.getBoundingClientRect();
  if (containerRect.width === 0 || containerRect.height === 0) return;
  if (axes.vertical && container.scrollHeight > container.clientHeight) {
    const topDelta = childRect.top - containerRect.top;
    const bottomDelta = childRect.bottom - containerRect.bottom;
    if (topDelta < 0) container.scrollTop += topDelta;
    else if (bottomDelta > 0) container.scrollTop += bottomDelta;
  }
  if (axes.horizontal && container.scrollWidth > container.clientWidth) {
    const leftDelta = childRect.left - containerRect.left;
    const rightDelta = childRect.right - containerRect.right;
    if (leftDelta < 0) container.scrollLeft += leftDelta;
    else if (rightDelta > 0) container.scrollLeft += rightDelta;
  }
}

function ProjectExperience({ context, input: providedInput, trial, controller }: ExperienceProps & { controller: ProjectExperienceController }) {
  const selectionEpoch = useRef(0);
  useEffect(() => () => { selectionEpoch.current++; }, [controller]);
  useEffect(() => {
    let active = true;
    if (!(controller instanceof LiveExperienceController)) return;
    if (!providedInput.taskId) {
      const current = controller.getSnapshot();
      const brokenSelected = Boolean(current.selectedTask && current.taskReads?.[current.selectedTask] === 'error');
      if (current.error || brokenSelected) {
        controller.change(state => {
          if (brokenSelected) state.selectedTask = '';
          state.error = undefined;
        });
      }
      setError("");
      return;
    }
    const current = controller.getSnapshot();
    if (current.selectedTask === providedInput.taskId && (!providedInput.nodeId || current.selectedNode === providedInput.nodeId) && current.taskReads?.[providedInput.taskId] === 'ready') return;
    void controller.select(providedInput.taskId, providedInput.nodeId).catch(cause => {
      if (active && !context.signal.aborted && controller.getSnapshot().selectedTask === providedInput.taskId) controller.change(state => { state.error = formatExperienceError(cause); });
    });
    return () => { active = false; };
  }, [controller, providedInput.taskId, providedInput.nodeId, context.signal]);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const input: ProjectExperienceInput = state.access === "public" ? { ...providedInput, access: "public" } : providedInput;
  const root = useRef<HTMLDivElement>(null);
  const taskListAsideRef = useRef<HTMLElement>(null);
  const taskListScrollRef = useRef<HTMLDivElement>(null);
  const workspaceMainRef = useRef<HTMLElement>(null);
  const compactStepBarRef = useRef<HTMLDivElement>(null);
  const currentStepRef = useRef<HTMLDivElement>(null);
  const previousSelectedTaskRef = useRef<string | undefined>(undefined);
  const lastNodeTabRef = useRef<"requirements" | "sessions">("requirements");
  const [historyFilter, setHistoryFilter] = useState<{ taskId: string; node: string; kind: "all" | "progress" | "result" | "material"; order: "newest" | "oldest" }>({ taskId: "", node: "all", kind: "all", order: "newest" });
  const [reqHistoryOpen, setReqHistoryOpen] = useState<string>("");
  const [rootSize, setRootSize] = useState({ width: 1300, height: 900 });
  const width = rootSize.width;
  const height = rootSize.height;
  const preferenceScope = JSON.stringify([context.preview, (context.regionInput as { requestIdentity?: unknown }).requestIdentity, input.actor.id, input.access, input.project.id]);
  const preferenceKey = input.templateTrial ? `${preferenceScope}:template-trial` : trial ? `${preferenceScope}:trial:${trial.templateId}` : preferenceScope;
  const saved = workspacePreferences.get(preferenceKey);
  const [trialSelection, setTrialSelection] = useState({ taskId: trial ? `trial:${trial.trialId}` : "", nodeId: trial?.restart?.nodeId ?? trial?.workflow.nodes[0]?.id });
  const [rerun, setRerun] = useState<"" | "all" | "node">("");
  const [adoptedInputs, setAdoptedInputs] = useState<string[]>([]);
  const [adoptedResults, setAdoptedResults] = useState<Array<{ nodeId: string; resultId: string }>>([]);
  const [rerunError, setRerunError] = useState("");
  const [showList, setShowList] = useState(saved?.showList ?? !input.templateTrial),
    [flowClosed, setFlowClosed] = useState(saved?.flowClosed ?? false);
  const [mobileList, setMobileList] = useState(false);
  const [messageApi, messageContextHolder] = message.useMessage({ top: 12, maxCount: 1 });
  const lastNoticeRef = useRef("");
  const lastNoticeAtRef = useRef(0);
  const setNotice = useCallback((text: string) => {
    lastNoticeRef.current = text;
    if (!text) return;
    lastNoticeAtRef.current = Date.now();
    void messageApi.open({
      type: "success",
      content: text,
      key: "project-experience-notice",
      duration: 3,
    });
  }, [messageApi]);
  const handleSessionOpened = useCallback((detail: ICodeSessionOpenedDetail) => {
    setNotice(formatSessionOpenedNotice(detail));
  }, [setNotice]);
  useEffect(() => () => {
    messageApi.destroy("project-experience-notice");
  }, [messageApi]);
  useEffect(() => {
    const onHashChange = () => {
      if (Date.now() - lastNoticeAtRef.current > 150) {
        messageApi.destroy("project-experience-notice");
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [messageApi]);
  useEffect(() => {
    if (Date.now() - lastNoticeAtRef.current > 150) {
      messageApi.destroy("project-experience-notice");
    }
  }, [messageApi, input.page, input.project.id]);
  const [error, setError] = useState("");
  const [consumedFilterRequestId, setConsumedFilterRequestId] = useState(0);
  const [filterProjectId, setFilterProjectId] = useState(input.project.id);
  if (filterProjectId !== input.project.id) {
    setFilterProjectId(input.project.id);
    setConsumedFilterRequestId(0);
  }
  const [icodeScope, setICodeScope] = useState<{ id: number; scope: WorkSessionScope; mode?: 'default' | 'new' }>();
  const headerLaunch = useRef(0);
  const [reading, setReading] = useState<ReadingDetail & { taskId: string; nodeId?: string; selectedTask: string; selectedNode: string; access: string; identity: string; subject: (task: PreviewTask) => unknown }>();
  const readingReturn = useRef<{ trigger?: HTMLElement } | undefined>(undefined);
  const [recovered, setRecovered] = useState(false);
  const [flowGoalAchieved, setFlowGoalAchieved] = useState(false);
  const defaultStatus = trial || input.templateTrial ? "" : DEFAULT_WORKSPACE_STATUS;
  const [search, setSearch] = useState(saved?.search ?? ""),
    [owner, setOwner] = useState(saved?.owner ?? ""),
    [type, setType] = useState(saved?.type ?? ""),
    [status, setStatus] = useState(saved?.status ?? defaultStatus),
    [mine, setMine] = useState(saved?.mine ?? false);
  const [pinnedTaskId, setPinnedTaskId] = useState<string | undefined>(() => providedInput.taskId);
  const [lastEmittedTaskId, setLastEmittedTaskId] = useState<string | undefined>(undefined);
  const [lastInputTaskId, setLastInputTaskId] = useState<string | undefined>(() => providedInput.taskId);
  if (providedInput.taskId !== lastInputTaskId) {
    setLastInputTaskId(providedInput.taskId);
    if (providedInput.taskId && providedInput.taskId !== lastEmittedTaskId) {
      setPinnedTaskId(providedInput.taskId);
    } else if (!providedInput.taskId) {
      setPinnedTaskId(undefined);
    }
  }
  const releasePinnedTask = () => {
    if (pinnedTaskId !== undefined) setPinnedTaskId(undefined);
  };
  const [emptyDialog] = useState<DialogState>({
    dialog: "",
    workflow: initialWorkflow(),
  });
  const [localDialog, setLocalDialog] = useState<DialogState>();
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [domainEditorOpen, setDomainEditorOpen] = useState(false);
  const [savingDomains, setSavingDomains] = useState(false);
  const blueprintRegionAvailable = useRegionAvailable(context, 'project.blueprint');
  const needsBlueprintDomains = blueprintRegionAvailable && !context.preview && !trial && !input.templateTrial && (input.page === 'overview' || input.page === 'tasks' || input.page === 'workspace');
  const blueprintRead = useRead(
    context,
    `project-experience-blueprint:${input.project.id}:${input.access}:${needsBlueprintDomains ? 'active' : 'idle'}`,
    async signal => {
      if (!needsBlueprintDomains) return null;
      return await ownerCall(
        context,
        'project-blueprint',
        { action: 'project.blueprint.get', projectId: input.project.id },
        signal,
      ) as ProjectBlueprintRead;
    },
  );
  const blueprintDomainsStatus: 'idle' | 'loading' | 'ready' | 'error' = !needsBlueprintDomains
    ? 'idle'
    : blueprintRead.state.status === 'loading'
      ? 'loading'
      : blueprintRead.state.status === 'ready'
        ? 'ready'
        : 'error';
  const domainCatalog = useMemo(
    () => blueprintDomainCatalog(blueprintRead.state.status === 'ready' ? blueprintRead.state.value : null),
    [blueprintRead.state],
  );
  const blueprintDomains = domainCatalog.topLevel;
  const domainTitleMap = domainCatalog.titleByKey;
  const readonly = input.access === "public",
    compact = width < 700;
  const nodeCompact = width - (showList && !compact ? (width < 1400 ? 270 : 292) : 0) < 760;
  const previewLoading = context.preview && input.scene === "loading" && !recovered;
  const staleTaskListQuery = controller instanceof LiveExperienceController
    && input.page === "workspace"
    && Boolean(state.listQuery && Object.keys(state.listQuery).length > 0);
  const listLoading = state.loading || previewLoading;
  const listUnavailable = listLoading || !!state.listError;
  const visibleTasks = listUnavailable ? [] : state.tasks.filter((entry) => input.templateTrial ? entry.id === input.taskId && entry.purpose === "template-trial" : trial ? entry.trial?.input.templateId === trial.templateId : !entry.trial && entry.purpose !== "template-trial" && (status === "历史需求" ? !!entry.sourceHistory : !entry.sourceHistory));
  const matchesStatus = (entry: PreviewTask) => {
    if (!status || status === "历史需求") return true;
    if (status === DEFAULT_WORKSPACE_STATUS) return entry.lifecycle === "active" && taskStatus(entry) !== "已完成";
    return stateLabel(entry) === status;
  };
  const filtered = visibleTasks
    .filter((entry) => {
      const text =
        `${entry.id} ${taskDisplayId(entry)} ${entry.title} ${entry.nodes.flatMap((n) => n.submissions.map((result) => result.text)).join(" ")}`.toLowerCase();
      return (
        (!search || text.includes(search.toLowerCase())) &&
        (!owner ||
          entry.owner === owner ||
          Boolean(entry.activeNodeOwnerIds?.includes(owner)) ||
          entry.nodes.some((n) => n.owner === owner)) &&
        (!type || (entry.typeKey ?? entry.type) === type) &&
        matchesStatus(entry) &&
        (!mine ||
          entry.owner === input.actor.id ||
          Boolean(entry.activeNodeOwnerIds?.includes(input.actor.id)) ||
          entry.nodes.some(
            (n) =>
              n.owner === input.actor.id ||
              n.submissions.some((result) => result.author === input.actor.id),
          ))
      );
    })
    .sort((left, right) => workspaceStatusRank(left) - workspaceStatusRank(right));
  const taskId = trial ? trialSelection.taskId : input.taskId || state.selectedTask;
  const allowDirectOutsideFilter = Boolean(
    input.taskId
    && !input.templateTrial
    && !trial
    && pinnedTaskId === input.taskId,
  );
  const effectiveTaskId = allowDirectOutsideFilter || trial || input.templateTrial
    ? taskId
    : (filtered.some(entry => entry.id === taskId) ? taskId : "");
  const taskRead = effectiveTaskId ? state.taskReads?.[effectiveTaskId] : undefined;
  const waitingForTask = state.live && input.page === "workspace" && !!effectiveTaskId &&
    (taskRead === "loading" || (!taskRead && !state.error));
  const candidates = trial || input.templateTrial
    ? visibleTasks
    : allowDirectOutsideFilter
      ? state.tasks
      : filtered;
  const task = state.listError || taskRead === "error" ? undefined : candidates.find(entry => entry.id === effectiveTaskId);
  const nodeId =
    (trial ? trialSelection.nodeId : input.nodeId) ||
    (state.selectedTask === task?.id ? state.selectedNode : task?.nodes[0]?.id);
  const node =
    task?.nodes.find((node) => node.id === nodeId) ??
    (!input.nodeId ? task?.nodes[0] : undefined);
  const requirement = task?.requirements.at(-1);
  const currentTaskId = task?.id;
  useEffect(() => {
    if (task && controller instanceof LiveExperienceController) controller.materials?.reconcilePreview(task.materials);
  }, [controller, task]);
  useEffect(() => () => {
    if (controller instanceof LiveExperienceController) controller.materials?.closePreview();
  }, [controller, currentTaskId, node?.id, input.page]);
  const currentRequirementVersion = requirement?.version;
  const observedRequirementRef = useRef<{ taskId?: string; version?: number }>({});
  useEffect(() => {
    if (!currentTaskId || currentRequirementVersion === undefined) return;
    const previous = observedRequirementRef.current;
    if (previous.taskId === currentTaskId && previous.version === currentRequirementVersion) return;
    const advanced = previous.taskId === currentTaskId
      && previous.version !== undefined
      && currentRequirementVersion > previous.version;
    observedRequirementRef.current = { taskId: currentTaskId, version: currentRequirementVersion };
    if (advanced && !lastNoticeRef.current.includes(`v${currentRequirementVersion}`)) {
      setNotice(`任务要求已更新至 v${currentRequirementVersion}`);
    }
  }, [currentTaskId, currentRequirementVersion, setNotice]);
  const previousPageRef = useRef(input.page);
  const refreshedMissingRelationsRef = useRef<Set<string>>(new Set());
  useEffect(() => { refreshedMissingRelationsRef.current.clear(); }, [controller]);
  useEffect(() => {
    const previousPage = previousPageRef.current;
    previousPageRef.current = input.page;
    if (previousPage !== 'workspace' && input.page === 'workspace' && controller instanceof LiveExperienceController && state.taskPage && !state.loading) {
      let active = true;
      void controller.list().catch(cause => {
        if (active && !context.signal.aborted) controller.change(current => { current.listError = formatExperienceError(cause); });
      });
      return () => { active = false; };
    }
  }, [controller, input.page, state.taskPage, state.loading, context.signal]);
  const missingRelationIdsKey = useMemo(() => {
    if (!task?.relations?.length) return '';
    const known = new Set(state.tasks.map(entry => entry.id));
    return task.relations.map(relation => relation.taskId).filter(id => id && !known.has(id)).sort().join(',');
  }, [task?.relations, state.tasks]);
  useEffect(() => {
    if (!missingRelationIdsKey || !(controller instanceof LiveExperienceController) || state.loading) return;
    const missing = missingRelationIdsKey.split(',').filter(id => !refreshedMissingRelationsRef.current.has(id));
    if (!missing.length) return;
    for (const id of missing) refreshedMissingRelationsRef.current.add(id);
    let active = true;
    void controller.list().catch(cause => {
      if (active && !context.signal.aborted) controller.change(current => { current.listError = formatExperienceError(cause); });
    });
    return () => { active = false; };
  }, [controller, missingRelationIdsKey, state.loading, context.signal]);
  const editing = controller instanceof LiveExperienceController ? controller.editing : undefined;
  const canRestoreEditor = !taskId || !!task && !!node && taskRead === 'ready' && state.access === (providedInput.access === 'public' ? 'public' : 'member');
  const dialogState = localDialog ?? (canRestoreEditor ? editing?.dialog(task?.id, node?.id) : undefined) ?? emptyDialog;
  useEffect(() => {
    if (dialogState.dialog !== 'create' || !(controller instanceof LiveExperienceController)) return;
    let active = true;
    void controller.list().catch(cause => { if (active) setError(formatExperienceError(cause)); });
    return () => { active = false; };
  }, [controller, dialogState.dialog]);
  const setDialogState = (update: DialogState | ((previous: DialogState) => DialogState)) => {
    const next = typeof update === 'function' ? update(dialogState) : update;
    editing?.rememberDialog(next.nodeTarget?.taskId ?? task?.id, next.nodeTarget?.nodeId ?? node?.id, next);
    setLocalDialog(next.dialog ? next : { ...next, nodeTarget: undefined });
  };
  const nodeDefinition = task?.workflow.nodes.find(
    (definition) => definition.id === node?.id,
  );
  const taskStopped = !!task && (task.lifecycle !== "active" || taskStatus(task) === "已完成");
  const taskManageable = !readonly && canManageTask(input, task);
  const canDecide = !readonly && canDecideNode(input, task, node);
  const explicitTask = input.taskId ? task : undefined;
  const explicitNode = input.taskId && input.nodeId ? explicitTask?.nodes.find(item => item.id === input.nodeId) : undefined;
  collaborationAssistant.usePage(context, {
    capability: 'team-collaboration.task-work',
    key: JSON.stringify(['project', input.project.id, input.taskId ?? null, input.taskId ? input.nodeId ?? null : null]),
    title: explicitNode ? `${explicitNode.title} · ${explicitTask!.title}` : explicitTask?.title ?? input.project.name,
    kind: input.taskId ? input.nodeId ? 'node' : 'task' : 'project', region: 'assistant.project',
    input: { projectId: input.project.id, projectName: input.project.name, access: input.access,
      ...(input.taskId ? { taskId: input.taskId, taskKey: input.taskId, ...(explicitTask?.title ? { taskTitle: explicitTask.title } : {}), ...(input.nodeId ? { nodeId: input.nodeId, ...(explicitNode?.title ? { nodeTitle: explicitNode.title } : {}) } : {}) } : {}),
      experience: { ...input, command: undefined, taskId: input.taskId, nodeId: input.taskId ? input.nodeId : undefined } },
    access: { view: true, modify: !readonly, sessions: !readonly, records: true, launch: !context.preview && !readonly && (!input.taskId || !!explicitTask && (!input.nodeId || !!explicitNode) && state.taskReads?.[input.taskId] === 'ready') },
    reason: readonly ? '公开只读不开放原生会话或执行' : context.preview ? '预览不启动真实会话' : input.taskId && !explicitTask ? '正在核对当前任务' : undefined,
  }, undefined, collaborationAssistantDependencies);
  const visibleReading = reading && task?.id === reading.taskId && nodeId === reading.nodeId && state.selectedTask === reading.selectedTask && state.selectedNode === reading.selectedNode && input.access === reading.access && !(readonly && reading.private) && JSON.stringify(reading.subject(task)) === reading.identity ? reading : undefined;
  useEffect(() => { if (reading && !visibleReading) setReading(undefined); }, [reading, visibleReading]);
  const openReading = (detail: ReadingDetail, subject: (current: PreviewTask) => unknown = current => current) => {
    if (!task) return;
    setFlowGoalAchieved(false);
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    readingReturn.current = { trigger };
    setReading({ ...detail, taskId: task.id, nodeId, selectedTask: state.selectedTask, selectedNode: state.selectedNode, access: input.access, identity: JSON.stringify(subject(task)), subject });
  };
  const closeReading = () => {
    setFlowGoalAchieved(false);
    setReading(undefined);
    readingReturn.current?.trigger?.focus({ preventScroll: true });
  };
  const setDialog = (patch: Partial<DialogState>) =>
    setDialogState((previous) => ({ ...previous, ...patch }));
  const run = async (action: () => unknown | Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(formatExperienceError(cause));
    }
  };
  const select = (
    taskId: string,
    nextNodeId?: string,
    resetFilters = false,
  ) => {
    const epoch = ++selectionEpoch.current;
    setError("");
    controller.change(state => { state.error = undefined; });
    if (resetFilters) {
      setSearch("");
      setOwner("");
      setType("");
      setStatus(defaultStatus);
      setMine(false);
      workspacePreferences.set(preferenceKey, {
        showList, flowClosed, search: "", owner: "", type: "", status: defaultStatus, mine: false,
      });
    }
    if (!trial && !input.templateTrial) {
      const inCurrentFiltered = !resetFilters && filtered.some(entry => entry.id === taskId);
      setPinnedTaskId(inCurrentFiltered ? undefined : taskId);
    }
    const pending = controller.select(taskId, nextNodeId);
    if (!trial) context.emitIntent?.({
      type: "experience.navigate",
      page: input.templateTrial ? "templates" : "workspace",
      taskId,
      nodeId: nextNodeId,
    });
    void Promise.resolve(pending).then(() => {
      if (!trial || context.signal.aborted || selectionEpoch.current !== epoch) return;
      const selected = controller.getSnapshot().tasks.find(task => task.id === taskId);
      if (!selected) throw new Error("所选任务不存在");
      setTrialSelection({ taskId, nodeId: nextNodeId ?? selected.nodes[0]?.id });
      if (selected.trial && selected.trial.input.trialId !== trial.trialId)
        context.emitIntent?.({ type: "trial.selected", trialId: selected.trial.input.trialId });
    }).catch(cause => {
      if (!context.signal.aborted && selectionEpoch.current === epoch && controller.getSnapshot().selectedTask === taskId && (!nextNodeId || controller.getSnapshot().selectedNode === nextNodeId))
        controller.change(state => { state.error = formatExperienceError(cause); });
    });
  };
  const open = (dialog: ExperienceDialog) => {
    if (taskStopped && (dialog === "assign" || dialog === "complete" || dialog === "requirements" && !readonly)) { setError("请先重开任务后再推进或调整要求"); return; }
    if (dialog === "create") setDialog({ dialog, related: undefined });
    else setDialog({ dialog, nodeTarget: undefined });
  };
  const people = useMemo<Readonly<Record<string, string>>>(() => ({ ...state.people, ...task?.people }), [state.people, task?.people]);
  const memberName = (id: string, role = '负责人') => id ? experienceMemberName(input.members, id, role, people) : role === '负责人' ? '待分派' : role;
  const personDetails = (id: string) => { const member = input.members.find(entry => entry.id === id); return member ? { username: member.username, employeeNumber: member.employeeNumber, department: member.department } : {}; }
  const defaultTaskId = (filtered.find(entry => entry.id === taskId) ?? filtered[0])?.id;
  const defaultTaskRead = defaultTaskId ? state.taskReads?.[defaultTaskId] : undefined;
  const needsFilterSelectionSync = !context.preview
    && input.page === 'workspace'
    && !trial
    && !input.templateTrial
    && !allowDirectOutsideFilter
    && !listLoading
    && !staleTaskListQuery
    && !state.listError
    && !state.error;
  const resolvingDefault = needsFilterSelectionSync
    && defaultTaskRead !== 'error'
    && !!defaultTaskId
    && (!task || task.id !== defaultTaskId || defaultTaskRead !== 'ready');
  const hasAnySelection = Boolean(input.taskId || state.selectedTask);
  useEffect(() => {
    if (!needsFilterSelectionSync) return;
    if (!defaultTaskId) {
      if (hasAnySelection) {
        selectionEpoch.current++;
        setLastEmittedTaskId(undefined);
        const snapshot = controller.getSnapshot();
        if (snapshot.selectedTask || snapshot.selectedNode) {
          controller.change(current => {
            current.selectedTask = '';
            current.selectedNode = '';
            current.error = undefined;
          });
        }
        if (input.taskId) {
          context.emitIntent?.({ type: 'experience.selection', taskId: undefined, nodeId: undefined });
        }
      }
      return;
    }
    if (defaultTaskRead === 'loading' || defaultTaskRead === 'error') return;
    const currentSnapshot = controller.getSnapshot();
    if (input.taskId === defaultTaskId && currentSnapshot.selectedTask === defaultTaskId && defaultTaskRead === 'ready') return;
    let current = true;
    const epoch = ++selectionEpoch.current;
    void (async () => {
      try {
        const before = controller.getSnapshot(), selectedBefore = before.tasks.find(entry => entry.id === defaultTaskId);
        if (defaultTaskRead !== 'ready' || before.selectedTask !== defaultTaskId || !selectedBefore?.nodes.some(node => node.id === before.selectedNode)) await controller.select(defaultTaskId);
        if (!current || context.signal.aborted || selectionEpoch.current !== epoch) return;
        const selected = controller.getSnapshot().tasks.find(entry => entry.id === defaultTaskId);
        const selectedNode = controller.getSnapshot().selectedNode || selected?.nodes[0]?.id;
        setLastEmittedTaskId(defaultTaskId);
        context.emitIntent?.({ type: 'experience.selection', taskId: defaultTaskId, nodeId: selectedNode });
      } catch (cause) {
        if (!context.signal.aborted && selectionEpoch.current === epoch && controller.getSnapshot().selectedTask === defaultTaskId) controller.change(state => { state.error = formatExperienceError(cause); });
      }
    })();
    return () => { current = false; };
  }, [context, controller, needsFilterSelectionSync, hasAnySelection, input.taskId, defaultTaskId, defaultTaskRead]);
  useEffect(() => {
    if (!context.preview || input.page !== 'workspace' || trial || input.templateTrial || allowDirectOutsideFilter || listLoading) return;
    if (!defaultTaskId) {
      if (state.selectedTask) controller.change(current => { current.selectedTask = ''; current.selectedNode = ''; });
      return;
    }
    if (state.selectedTask !== defaultTaskId) void controller.select(defaultTaskId);
  }, [context.preview, controller, input.page, trial, input.templateTrial, allowDirectOutsideFilter, listLoading, defaultTaskId, state.selectedTask]);
  useEffect(() => {
    workspacePreferences.set(preferenceKey, {
      showList,
      flowClosed,
      search,
      owner,
      type,
      status,
      mine,
    });
  }, [
    preferenceKey,
    showList,
    flowClosed,
    search,
    owner,
    type,
    status,
    mine,
  ]);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      setRootSize((previous) =>
        previous.width === rect.width && previous.height === rect.height
          ? previous
          : { width: rect.width, height: rect.height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const command = input.command;
    if (!command || command.id <= controller.getSnapshot().lastCommand) return;
    controller.change((state) => {
      state.lastCommand = command.id;
    });
    if (command.type === "create-task") {
      if (!readonly)
        setDialogState((previous) => ({
          ...previous,
          dialog: "create",
          related: undefined,
        }));
    } else if (command.type === "sessions") {
      setDialog({ dialog: "sessions" });
    } else if (readonly) setError("公开访问只读，不提供会话加载或作业操作");
    else if (command.type === "icode" && context.preview) {
      if (!task || !node) setError("预览中请选择任务节点查看会话示例");
      else { setDialogState((previous) => ({ ...previous, dialog: "sessions" }));  }
    } else if (command.type === "icode") setICodeScope(command);
  }, [
    input.command,
    input.project.localPath,
    readonly,
    controller,
    context,
    task,
    node,
  ]);
  useEffect(() => {
    const actorDrafts = Object.entries(state.drafts).some(
      ([key, draft]) =>
        key.startsWith(`${input.actor.id}:`) &&
        Object.values(draft).some(
          (value) => value !== undefined && value !== "",
        ),
    );
    context.setDirty(actorDrafts);
    return () => context.setDirty(false);
  }, [context, input.actor.id, state.drafts]);
  const trialTaskJson = task?.trial ? JSON.stringify(task) : "";
  useEffect(() => {
    if (!trialTaskJson) return;
    const snapshot = JSON.parse(trialTaskJson) as PreviewTask;
    context.emitIntent?.({ type: "trial.changed", trialId: snapshot.trial!.input.trialId,
      status: stateLabel(snapshot), workflow: structuredClone(snapshot.workflow) });
  }, [context, trialTaskJson]);
  const trialPrerequisites = task?.trial && node && rerun === "node"
    ? controller.trialPrerequisites(task.id, node.id) : [];
  const trialInputs = task?.trial ? [task.trial.input.requirement, ...task.trial.input.materials] : [];
  const startRerun = (mode: "all" | "node") => {
    setAdoptedInputs([]);
    setAdoptedResults([]);
    setRerunError("");
    setRerun(mode);
  };
  const scopeMode: 'all' | 'mine' | 'member' = owner ? 'member' : mine ? 'mine' : 'all';
  const hasActiveSidebarFilters = Boolean(mine || owner || status !== defaultStatus || type || search.trim());
  const resetSidebarFilters = () => {
    releasePinnedTask();
    setMine(false);
    setOwner('');
    setStatus(defaultStatus);
    setType('');
    setSearch('');
  };
  const scopeTabStyle = (active: boolean) => ({
    flex: 1,
    minWidth: 0,
    height: 24,
    padding: '0 8px',
    border: 'none',
    borderRadius: 6,
    fontSize: 12,
    fontWeight: active ? 600 : 500,
    cursor: 'pointer',
    background: active ? 'var(--ui-color-surface)' : 'transparent',
    color: active ? 'var(--ui-color-primary)' : 'var(--ui-color-text-secondary)',
    boxShadow: active ? '0 1px 2px var(--ui-color-divider)' : 'none',
    transition: 'background-color 140ms ease, color 140ms ease',
  });
  const filters = (sidebar = false, actions?: ReactNode) => (
    <div style={{ ...(sidebar ? ux.stack : ux.row), gap: sidebar ? 7 : 8, padding: sidebar ? "10px 10px 8px" : 0, alignItems: sidebar ? undefined : "center", ...(sidebar ? { flexShrink: 0, borderBottom: "1px solid var(--ui-color-divider)" } : {}) }}>
      {sidebar ? <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: 2, background: 'var(--ui-color-surface-sunken)', borderRadius: 8, border: '1px solid var(--ui-color-border)' }}>
        <div role="radiogroup" aria-label="任务范围" style={{ display: 'flex', flex: 1, minWidth: 0, gap: 2 }}>
          <button
            type="button"
            role="radio"
            aria-checked={scopeMode === 'all'}
            style={scopeTabStyle(scopeMode === 'all')}
            onClick={() => { releasePinnedTask(); setMine(false); setOwner(''); }}
          >
            全部
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={scopeMode === 'mine'}
            title="与我有关的任务"
            style={scopeTabStyle(scopeMode === 'mine')}
            onClick={() => { releasePinnedTask(); setMine(true); setOwner(''); }}
          >
            我的
          </button>
        </div>
        <div style={{
          borderRadius: 6,
          background: scopeMode === 'member' ? 'var(--ui-color-surface)' : 'transparent',
          boxShadow: scopeMode === 'member' ? '0 1px 2px var(--ui-color-divider)' : 'none',
          flexShrink: 0,
        }}>
          <Select aria-label="按负责人筛选" size="small" variant="borderless" allowClear showSearch filterOption={filterPersonOption} placeholder="成员" style={{ width: 86 }} value={owner || undefined} options={personOptions(input.members)} onChange={value => { releasePinnedTask(); setOwner(value ?? ''); setMine(false); }} />
        </div>
      </div> : null}
      <Input size={sidebar ? 'small' : 'middle'} style={sidebar ? undefined : { flex: '1 1 200px', maxWidth: 280 }} aria-label="搜索任务" prefix={<SearchOutlined style={{ color: 'var(--ui-color-placeholder)' }} />} allowClear placeholder="搜索标题、任务 ID 或成果" value={search} onChange={event => { releasePinnedTask(); setSearch(event.target.value); }} />
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: sidebar ? 'nowrap' : 'wrap', gap: 6 }}>
        <Select aria-label="按状态筛选" size={sidebar ? 'small' : 'middle'} allowClear={status !== defaultStatus} placeholder="全部状态" style={{ minWidth: 96, flex: sidebar ? 1 : undefined }} value={status} options={WORKSPACE_STATUS_OPTIONS} onChange={value => { releasePinnedTask(); setStatus(value ?? defaultStatus); }} />
        {!sidebar && <Select aria-label="按负责人筛选" allowClear showSearch filterOption={filterPersonOption} placeholder="全部负责人" style={{ minWidth: 128 }} value={owner || undefined} options={personOptions(input.members)} onChange={value => { releasePinnedTask(); setOwner(value ?? ''); }} />}
        <Select aria-label="按类型筛选" size={sidebar ? 'small' : 'middle'} allowClear placeholder="全部类型" style={{ minWidth: sidebar ? 92 : 128, flex: sidebar ? 1 : undefined }} value={type || undefined} options={[...new Map([...visibleTasks.map(entry => [entry.typeKey ?? entry.type, entry.type] as const), ...(state.configurationTypes ?? []).map(item => [item.id, item.name] as const)]).entries()].map(([value, label]) => ({ value, label }))} onChange={value => { releasePinnedTask(); setType(value ?? ''); }} />
        {!sidebar && <Checkbox checked={mine} onChange={event => { releasePinnedTask(); setMine(event.target.checked); }}>与我有关</Checkbox>}
      </div>
      {actions && <div style={{ marginLeft: 'auto', flexShrink: 0 }}>{actions}</div>}
      {sidebar && !listUnavailable && hasActiveSidebarFilters && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <span style={{ ...ux.muted, fontSize: 11 }}>{`已筛选 · ${filtered.length} / ${visibleTasks.length} 项`}</span>
          <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 11 }} onClick={resetSidebarFilters}>
            重置筛选
          </Button>
        </div>
      )}
    </div>
  );
  const loadingStatus = <div role="status" aria-label="任务加载中" aria-busy="true" style={{ ...ux.row, justifyContent: "center", padding: 24 }}>
    <Spin size="small" /><span>正在读取任务…</span>
    {previewLoading && <Button onClick={() => setRecovered(true)}>完成加载预览</Button>}
  </div>;
  const createActions = (
    <Space wrap>
      {controller instanceof LiveExperienceController && <SyncRequirements controller={controller} disabled={readonly || listUnavailable} />}
      <Button type="primary" disabled={readonly || listUnavailable} onClick={() => open("create")}>
        创建任务
      </Button>
    </Space>
  );
  const empty = listLoading ? loadingStatus : listUnavailable ? null : (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={visibleTasks.length ? "没有匹配的任务" : "还没有项目任务"}
      style={{ padding: "40px 12px" }}
    >
      <Space wrap>
        {visibleTasks.length > 0 && hasActiveSidebarFilters && (
          <Button type="primary" onClick={resetSidebarFilters}>
            重置筛选
          </Button>
        )}
        {visibleTasks.length > 0 && status === DEFAULT_WORKSPACE_STATUS && (
          <Button onClick={() => { releasePinnedTask(); setStatus(""); }}>
            查看全部状态
          </Button>
        )}
        {!readonly && !trial && (
          <Button onClick={() => open("create")}>
            创建任务
          </Button>
        )}
      </Space>
    </Empty>
  );
  const taskPages = !listUnavailable && controller instanceof LiveExperienceController && state.taskPage && (state.taskPage.hasPrevious || state.taskPage.hasMore) ? <Space>
    <Button disabled={!state.taskPage.hasPrevious} onClick={() => { void run(() => controller.taskPage('previous')) }}>上一批</Button>
    <Button disabled={!state.taskPage.hasMore} onClick={() => { void run(() => controller.taskPage('next')) }}>下一批</Button>
  </Space> : null;
  const splitWorkspace =
    input.page === "workspace" &&
    !compact &&
    !trial &&
    !input.templateTrial &&
    dialogState.dialog !== "workflow" &&
    !(context.preview && input.scene === "error" && !recovered);
  const shortSidebar = splitWorkspace && height > 0 && height < 460;
  const fixedSidebarChrome = splitWorkspace && !shortSidebar;
  const showGraph = Boolean(task && task.nodes.length > 1);
  const currentNodeId = node?.id;
  useEffect(() => {
    if (input.page !== "workspace" || listUnavailable || !currentTaskId) return;
    if (!compact && !showList) return;
    if (compact && !mobileList) return;
    const container = fixedSidebarChrome
      ? taskListScrollRef.current
      : compact
        ? (taskListAsideRef.current?.closest<HTMLElement>(".ant-drawer-body") ?? taskListAsideRef.current)
        : taskListAsideRef.current;
    const selectedElement = container?.querySelector<HTMLElement>('[data-workspace-task-selected="true"]') ?? null;
    scrollChildIntoContainerView(container, selectedElement, { vertical: true });
  }, [currentTaskId, input.page, listUnavailable, showList, compact, mobileList, fixedSidebarChrome]);
  useEffect(() => {
    const previous = previousSelectedTaskRef.current;
    previousSelectedTaskRef.current = currentTaskId;
    if (previous && currentTaskId && previous !== currentTaskId && workspaceMainRef.current) {
      workspaceMainRef.current.scrollTop = 0;
    }
  }, [currentTaskId]);
  useEffect(() => {
    if (input.page !== "workspace" || !showGraph || !flowClosed || !currentNodeId) return;
    scrollChildIntoContainerView(compactStepBarRef.current, currentStepRef.current, { horizontal: true });
  }, [currentNodeId, flowClosed, input.page, showGraph]);
  const taskList = (
    <aside
      ref={taskListAsideRef}
      style={{
        background: "var(--ui-color-surface)",
        borderRight: ux.line,
        minWidth: 0,
        ...(splitWorkspace
          ? {
              height: "100%",
              minHeight: 0,
              overflowY: fixedSidebarChrome ? "hidden" : "auto",
              overflowX: "hidden",
            }
          : { overflow: "auto" }),
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div style={{ ...ux.head, flexShrink: 0 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <strong style={{ fontSize: 13.5, fontWeight: 650 }}>{trial ? "模板试运行记录" : "项目任务"}</strong>
          {!listUnavailable && visibleTasks.length > 0 && (
            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 20, height: 19, padding: "0 6px", borderRadius: 999, background: "var(--ui-color-fill)", color: "var(--ui-color-text-secondary)", fontSize: 11, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
              {filtered.length}
            </span>
          )}
        </span>
        <Space size={2}>{!trial && !readonly && !listUnavailable && <Tooltip title="创建任务"><Button size="small" type="text" icon={<PlusOutlined />} aria-label="创建工作区任务" onClick={() => open('create')} /></Tooltip>}
        <Tooltip title="收起任务列表">
          <Button
            size="small"
            type="text"
            aria-label="收起任务列表"
            onClick={() => setShowList(false)}
          >
            <MenuFoldOutlined />
          </Button>
        </Tooltip></Space>
      </div>
      {filters(true)}
      <div
        ref={taskListScrollRef}
        data-workspace-task-list
        style={
          fixedSidebarChrome
            ? {
                flex: "1 1 auto",
                minHeight: 0,
                overflowY: "auto",
                padding: "8px 9px 20px",
              }
            : { padding: "8px 9px 20px", ...(splitWorkspace ? { flex: "1 0 auto" } : {}) }
        }
      >
        {filtered.length
          ? filtered.map((entry) => (
              <Button
                key={entry.id}
                data-workspace-task-selected={entry.id === task?.id ? "true" : undefined}
                onClick={() => select(entry.id)}
                style={{
                  height: "auto",
                  minHeight: 58,
                  boxShadow: entry.id === task?.id ? "inset 0 0 0 1px var(--ui-color-ring)" : "none",
                  borderRadius: 10,
                  padding: "9px 10px",
                  textAlign: "left",
                  width: "100%",
                  display: "block",
                  marginBottom: 4,
                  borderColor: "transparent",
                  background:
                    entry.id === task?.id
                      ? "var(--ui-color-primary-faint)"
                      : "transparent",
                }}
              >
                <div
                  style={{
                    ...ux.row,
                    justifyContent: "space-between",
                    flexWrap: "nowrap",
                    gap: 6,
                  }}
                >
                  <strong
                    style={{
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      fontSize: 13,
                    }}
                  >
                    {entry.title}
                  </strong>
                  <span style={{ flexShrink: 0 }}><Status task={entry} /></span>
                </div>
                <div
                  style={{
                    ...ux.row,
                    justifyContent: 'space-between',
                    flexWrap: 'nowrap',
                    gap: 8,
                    marginTop: 8,
                    fontSize: 12,
                    color: "var(--ui-color-muted)",
                  }}
                >
                  {entry.trial
                    ? <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }} title={entry.trial.input.basis}>{entry.trial.input.basis}</span>
                    : <span style={{ minWidth: 0, overflow: 'hidden', display: 'flex' }}><Person id={entry.owner} name={memberName(entry.owner)} size={18} {...personDetails(entry.owner)} /></span>}
                  {!entry.trial && <span style={{ flexShrink: 0, fontSize: 11 }}><TaskIdentifier task={entry} /></span>}
                </div>
                {blueprintRegionAvailable && !entry.trial && (entry.primaryDomain || entry.relatedDomains?.length || blueprintDomains.length > 0) ? (
                  <div style={{ marginTop: 6 }}>
                    {entry.primaryDomain || entry.relatedDomains?.length ? (
                      <TaskDomainBadges
                        compact
                        primaryDomain={entry.primaryDomain}
                        relatedDomains={entry.relatedDomains}
                        domainTitleMap={domainTitleMap}
                      />
                    ) : (
                      <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
                        {UNASSIGNED_DOMAIN_LABEL}
                      </Tag>
                    )}
                  </div>
                ) : null}
                {entry.nodes.some((node) => node.requested) && <div style={{ marginTop: 4, fontSize: 11, color: 'var(--ui-color-warning)' }}>待确认</div>}
              </Button>
            ))
          : listUnavailable ? null : listLoading ? loadingStatus : visibleTasks.length ? empty : (
            <div style={{ padding: '28px 12px', textAlign: 'center', ...ux.muted }}>暂无任务</div>
          )}
        {taskPages}
      </div>
    </aside>
  );
  const liveTaskReady = controller instanceof LiveExperienceController
    && input.page === "workspace"
    && !!task
    && (!input.taskId || input.taskId === task.id)
    && state.taskReads?.[task.id] === 'ready';
  const liveSessionReady = liveTaskReady
    && !!node
    && (!input.nodeId || input.nodeId === node.id);
  const liveSessionRoundId = liveSessionReady
    ? controller.view(task.id).nodes.find(n => n.nodeId === node.id)?.round.roundId
    : undefined;
  const activeNodeTab: "requirements" | "sessions" = state.tab === "sessions" ? "sessions" : "requirements";
  const sessionSummaryTaskId = liveTaskReady ? task.id : undefined;
  const sessionSummaryNodeId = liveSessionReady && liveSessionRoundId !== undefined ? node.id : undefined;
  const sessionSummaryKey = sessionSummaryTaskId ? `${input.project.id}:${sessionSummaryTaskId}:${sessionSummaryNodeId ?? ''}` : '';
  const sessionIdentityKey = liveTaskReady && !readonly ? JSON.stringify(contextIdentity(context)) : '';
  const [panelSessionCount, setPanelSessionCount] = useState<{ key: string; total: number; hasMore: boolean }>();
  const needsSessionSummaryRead = Boolean(
    sessionSummaryKey
    && sessionIdentityKey
    && !readonly
    && activeNodeTab !== "sessions"
    && panelSessionCount?.key !== sessionSummaryKey,
  );
  const sessionSummaryRead = useRead(
    context,
    `project-experience-sessions:${sessionIdentityKey}:${sessionSummaryKey}:${needsSessionSummaryRead ? 'active' : 'idle'}`,
    async signal => {
      if (!needsSessionSummaryRead || !sessionSummaryTaskId) return null;
      const callContext = {
        signal,
        observation: context.observation,
        regionInput: { requestIdentity: JSON.parse(sessionIdentityKey) },
      } as UiMountContext;
      const nodeScope = {
        projectId: input.project.id,
        taskId: sessionSummaryTaskId,
        ...(sessionSummaryNodeId === undefined ? {} : { nodeId: sessionSummaryNodeId }),
      };
      const taskScope = { projectId: input.project.id, taskId: sessionSummaryTaskId };
      const [primaryRaw, taskRaw] = await Promise.all([
        ownerCall(callContext, 'team-collaboration', { action: 'task.session.list', scope: nodeScope, after: '' }, signal),
        sessionSummaryNodeId === undefined
          ? Promise.resolve(undefined)
          : ownerCall(callContext, 'team-collaboration', { action: 'task.session.list', scope: taskScope, after: '' }, signal),
      ]);
      const primary = record(primaryRaw);
      if (!Array.isArray(primary.sessions)) throw new Error('共享会话列表无效');
      const seen = new Set<string>();
      for (const item of primary.sessions as Array<{ scope?: { linkId?: string } }>) {
        if (item?.scope?.linkId) seen.add(item.scope.linkId);
      }
      let hasMore = primary.hasMore === true || typeof primary.nextCursor === 'string';
      if (taskRaw !== undefined) {
        const taskResult = record(taskRaw);
        if (!Array.isArray(taskResult.sessions)) throw new Error('任务级共享会话列表无效');
        for (const item of taskResult.sessions as Array<{ scope?: { linkId?: string } }>) {
          if (item?.scope?.linkId) seen.add(item.scope.linkId);
        }
        if (taskResult.hasMore === true || typeof taskResult.nextCursor === 'string') hasMore = true;
      }
      return { key: sessionSummaryKey, total: seen.size, hasMore };
    },
  );
  const sessionSummaryReloadRef = useRef(sessionSummaryRead.reload);
  useEffect(() => {
    sessionSummaryReloadRef.current = sessionSummaryRead.reload;
  }, [sessionSummaryRead.reload]);
  useEffect(() => {
    if (!sessionSummaryKey || !sessionSummaryTaskId || !sessionIdentityKey || readonly || activeNodeTab === "sessions") return;
    const identity = JSON.parse(sessionIdentityKey) as ReturnType<typeof contextIdentity>;
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<TaskSessionChangesDetail>).detail;
      if (!detail || detail.projectId !== input.project.id || detail.taskId !== sessionSummaryTaskId || detail.identity?.subject !== identity.subject || detail.identity.serviceBindingId !== identity.serviceBindingId) return;
      setPanelSessionCount(previous => previous?.key === sessionSummaryKey ? undefined : previous);
      sessionSummaryReloadRef.current();
    };
    window.addEventListener(taskSessionChangesEvent, changed);
    return () => window.removeEventListener(taskSessionChangesEvent, changed);
  }, [activeNodeTab, input.project.id, readonly, sessionIdentityKey, sessionSummaryKey, sessionSummaryTaskId]);
  const effectiveSessionSummary = !task || !node || readonly
    ? undefined
    : controller instanceof LiveExperienceController
      ? panelSessionCount?.key === sessionSummaryKey
        ? panelSessionCount
        : sessionSummaryRead.state.status === 'ready' && sessionSummaryRead.state.value?.key === sessionSummaryKey
          ? sessionSummaryRead.state.value
          : undefined
      : { key: `${task.id}:${node.id}`, total: node.sessions.length, hasMore: false };
  const sessionCountLabel = effectiveSessionSummary && effectiveSessionSummary.total > 0
    ? effectiveSessionSummary.hasMore ? `${effectiveSessionSummary.total}+` : String(effectiveSessionSummary.total)
    : undefined;
  const sessionCards = (publicView = false) =>
    publicView ? (
      <Alert type="info" title="公开只读，不开放原生会话正文或会话加载" />
    ) : controller instanceof LiveExperienceController ? (
      liveTaskReady
        ? liveSessionReady && liveSessionRoundId !== undefined
          ? <LiveSessionPanel key={`${task.id}:${node.id}`} context={context} input={input} taskId={task.id} nodeId={node.id} taskTitle={task.title} nodeTitle={node.title} roundId={liveSessionRoundId} hasPrimary={primaryAction?.kind === 'icode'} onSessionOpened={handleSessionOpened} onSessionCountChange={count => setPanelSessionCount({ key: sessionSummaryKey, ...count })} />
          : <LiveSessionPanel key={`${task.id}:task`} context={context} input={input} taskId={task.id} taskTitle={task.title} onSessionOpened={handleSessionOpened} onSessionCountChange={count => setPanelSessionCount({ key: sessionSummaryKey, ...count })} />
        : <Empty description="选择任务以查看共享会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />
    ) : node?.sessions.length ? (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {node.sessions.map((session, index) => {
          const stale = session.basis !== requirement?.version;
          return (
            <article key={session.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '14px 0', borderTop: index ? ux.line : undefined, minWidth: 0 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <div style={{ ...ux.row, gap: 8 }}>
                  <strong style={{ fontSize: 13.5, fontWeight: 600 }}>{session.title}</strong>
                  {input.scene === "session-unavailable" && <Tag color="warning" style={{ margin: 0 }}>不可恢复</Tag>}
                  {stale && (
                    <Tooltip title={`依据要求 v${session.basis}，当前 v${requirement?.version}`}>
                      <Tag style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>要求已更新</Tag>
                    </Tooltip>
                  )}
                </div>
                <span style={{ ...ux.muted, fontSize: 12.5 }}>
                  {memberName(session.owner, '会话所有者')} · <time dateTime={session.at} title={session.at}>{compactRecordTime(session.at)}</time>
                </span>
              </div>
              <Button size="small" onClick={() => open("sessions")}>
                {session.owner === input.actor.id ? "选择接续方式" : "加载共享上下文并新开"}
              </Button>
            </article>
          );
        })}
      </div>
    ) : (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此节点尚无关联会话" />
    );
  const openNodeDialog = (target: PreviewNode, dialog: 'assign' | 'complete' | 'progress') => {
    if (!task || readonly || taskStopped) return;
    setDialog({ dialog, nodeTarget: { taskId: task.id, nodeId: target.id }, completionResultId: undefined });
  };
  const handleNodeAction = (target: PreviewNode, action: NodeAction) => {
    if (!task || !nodeStatusActions(input, task, target).some(item => item.key === action && !item.disabled)) return;
    if (action === 'complete' || action === 'progress') { openNodeDialog(target, action); return; }
    void run(async () => {
      await controller.status(input, task.id, target.id, action === 'start' ? '进行中' : '待开始');
      setNotice(canDecideNode(input, task, target) ? `「${target.title}」${action === 'start' ? '已开始' : '已重开'}` : '状态调整申请已提交');
    });
  };
  const renderNodeOwner = (target: PreviewNode, content: ReactNode) => task && <NodeOwnerControl key={`${task.id}:${target.id}`} input={input} task={task} node={target} controller={controller} onHandoff={entry => openNodeDialog(entry, 'assign')} notice={setNotice}>{content}</NodeOwnerControl>;
  const renderNodeStatus = (target: PreviewNode, content: ReactNode) => task && <NodeStatusControl input={input} task={task} node={target} onAction={handleNodeAction}>{content}</NodeStatusControl>;
  const taskTerminal = !!task && (task.lifecycle === 'cancelled' || taskStatus(task) === '已完成');
  const liveTaskMenu = !!task && state.live && !trial && !input.templateTrial;
  const taskMenu = task
    ? [
        ...(!readonly ? [{ key: 'requirements', label: '修改任务要求', disabled: taskStopped }] : []),
        ...(liveTaskMenu ? [{ key: 'type', label: '修改任务类型', disabled: readonly || taskTerminal }] : []),
        ...(liveTaskMenu && blueprintDomains.length > 0 ? [{ key: 'domains', label: '设置所属领域', disabled: readonly || task.lifecycle !== 'active' }] : []),
        ...(controller instanceof LiveExperienceController && taskManageable
          ? [{ key: 'transfer-owner', label: '转派任务负责人', disabled: state.taskReads?.[task.id] !== 'ready' || taskTerminal }] : []),
        { key: "workflow", label: readonly ? "查看任务流程" : "调整任务流程" },
        ...(!trial && !input.templateTrial ? [
          { type: "divider" as const },
          { key: "share", label: "分享定位链接" },
          ...(!readonly ? [{ key: "related", label: "新建关联任务" }] : []),
        ] : []),
        ...(!readonly && (taskTerminal || !taskStopped) ? [
          { type: "divider" as const },
          taskTerminal ? { key: "reopen", label: "重开任务" } : { key: "cancel", label: "取消任务", danger: true },
        ] : []),
      ]
    : [];
  const handleTaskMenu = (key: string) => {
    setTaskMenuOpen(false);
    if (!task) return;
    if (key === 'assign') open('assign');
    else if (key === 'requirements') open('requirements');
    else if (key.startsWith('node:') && node) handleNodeAction(node, key.slice('node:'.length) as NodeAction);
    else if (key === 'type') open('type');
    else if (key === 'domains') setDomainEditorOpen(true);
    else if (key === 'transfer-owner' && controller instanceof LiveExperienceController) {
      const { taskId, ownerId, revision } = controller.view(task.id).task;
      setDialog({ dialog: 'transfer-owner', ownerTransfer: { taskId, ownerId, taskRevision: revision } });
    }
    else if (key === "workflow")
      setDialog({ dialog: "workflow", workflowPurpose: "edit-instance" });
    else if (key === "related") {
      const draftKey = `${input.actor.id}:create`;
      controller.draft(draftKey, {
        title: `后续：${task.title}`,
        goal: "",
        scope: `关联 ${task.id}；引用既有成果与过程`,
        criteria: "",
        related: task.id,
      });
      setDialog({
        dialog: "create",
        related: task.id,
        workflow: initialWorkflow(),
      });
    } else if (key === "share") open("share");
    else if (key === "expand" || key === "rework") {
      if (!node) return;
      if (controller instanceof LiveExperienceController) setDialog({ dialog: "workflow", workflowPurpose: "edit-instance" });
      else { const previewController = controller; run(() => previewController.expand(input, task.id, node.id, key === "rework")); }
    }
    else if (key === "cancel" || key === "reopen") open(key);
  };
  const activeNodeIds = new Set(task?.nodes.map(entry => entry.id));
  const deliverableNameMap = new Map<string, string>();
  for (const workflowNode of task?.workflow.nodes ?? []) {
    for (const item of workflowNode.deliverables ?? []) {
      deliverableNameMap.set(`${workflowNode.id}:${item.key}`, item.name);
      if (!deliverableNameMap.has(item.key)) deliverableNameMap.set(item.key, item.name);
    }
  }
  const groupedMaterials = task ? groupMaterialVersions(task.materials) : [];
  const removableMaterialIds = new Set<string>();
  if (task && controller instanceof LiveExperienceController && !readonly && !taskStopped && !task.trial) {
    for (const versions of groupedMaterials) {
      const unlinkedTaskMaterial = versions.every(
        (entry) => !entry.nodeId && !entry.submissionId && !entry.deliverableKey && !entry.links?.length,
      );
      if (unlinkedTaskMaterial && (taskManageable || versions.every((entry) => entry.author === input.actor.id))) {
        removableMaterialIds.add(versions[0].id);
      }
    }
  }
  const nodeOrderMap = new Map((task?.nodes ?? []).map((entry, idx) => [entry.id, idx]));
  const materialIcon = (material: PreviewTask['materials'][number]) => material.kind === 'PR'
    ? <PullRequestOutlined />
    : /\.pdf$/i.test(material.title)
      ? <FilePdfOutlined />
      : /\.(md|markdown)$/i.test(material.title)
        ? <FileMarkdownOutlined />
        : material.kind === '链接'
          ? <LinkOutlined />
          : material.kind === '文件' ? <FileTextOutlined /> : <FileOutlined />;
  const materialCards = task && groupedMaterials
    .sort((leftVersions, rightVersions) => {
      const left = leftVersions[0], right = rightVersions[0];
      const rank = (material: typeof left) =>
        !material.nodeId ? 0 : activeNodeIds.has(material.nodeId) ? 1 + (nodeOrderMap.get(material.nodeId) ?? 0) : 1000;
      return rank(left) - rank(right);
    })
    .map((versions, index) => {
      const material = versions[0];
      const ownerNode = material.nodeId && activeNodeIds.has(material.nodeId)
        ? task.nodes.find((entry) => entry.id === material.nodeId)
        : undefined;
      const deliverableName = material.deliverableKey
        ? deliverableNameMap.get(`${material.nodeId ?? ''}:${material.deliverableKey}`) ?? deliverableNameMap.get(material.deliverableKey)
        : undefined;
      const canRemoveMaterial =
        controller instanceof LiveExperienceController && removableMaterialIds.has(material.id);
      const previewFile = material.kind === '文件' && controller instanceof LiveExperienceController
        ? () => { void run(() => controller.previewMaterial(task.id, material, groupedMaterials)); }
        : undefined;
      const meta = [
        ...(deliverableName ? [deliverableName] : []),
        memberName(material.author, '材料提供者'),
        compactRecordTime(material.at),
        ...(material.size ? [`${Math.ceil(material.size / 1024)} KB`] : []),
      ];
      return (
        <article
          key={material.id}
          style={{ display: 'grid', gridTemplateColumns: '30px minmax(0,1fr) auto', alignItems: 'center', columnGap: 10, padding: '10px 0', borderTop: index > 0 ? ux.line : undefined, minWidth: 0 }}
        >
          <span aria-hidden="true" style={{ width: 30, height: 30, borderRadius: 7, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--ui-color-fill)', color: 'var(--ui-color-text-secondary)', fontSize: 14 }}>{materialIcon(material)}</span>
          <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Button
              type="link"
              title={material.title}
              href={material.kind !== '文件' && material.url ? material.url : undefined}
              target={material.kind !== '文件' && material.url ? '_blank' : undefined}
              rel="noreferrer"
              onClick={previewFile}
              style={{ padding: 0, height: 'auto', justifyContent: 'flex-start', fontSize: 13.5, fontWeight: 500, color: 'var(--ui-color-text)', maxWidth: '100%', minWidth: 0 }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{material.title}</span>
            </Button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ui-color-muted)', flexWrap: 'wrap', minWidth: 0 }}>
              {ownerNode ? (
                <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 12, color: 'var(--ui-color-text-secondary)' }} onClick={() => { select(task.id, ownerNode.id); switchTab(lastNodeTabRef.current); }}>{ownerNode.title}</Button>
              ) : material.nodeId ? <span>历史节点</span> : null}
              {meta.map((entry, metaIndex) => (
                <Fragment key={metaIndex}>
                  {(metaIndex > 0 || material.nodeId) && <span aria-hidden="true">·</span>}
                  <span>{entry}</span>
                </Fragment>
              ))}
            </div>
          </div>
          <Space size={0} style={{ flexShrink: 0 }}>
            {versions.length > 1 && (
              <Dropdown trigger={['click']} menu={{ items: versions.map(version => ({
                key: String(version.version),
                label: `v${version.version}`,
                onClick: () => {
                  if (version.kind === '文件' && controller instanceof LiveExperienceController) void run(() => controller.previewMaterial(task.id, version, groupedMaterials));
                  else if (version.url) window.open(version.url, '_blank', 'noopener,noreferrer');
                },
              })) }}>
                <Button type="text" size="small" aria-label={`版本 (${versions.length})`} style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>v{material.version}<DownOutlined style={{ fontSize: 9 }} /></Button>
              </Dropdown>
            )}
            {material.kind === '文件' && (
              <Tooltip title="下载">
                <Button
                  type="text"
                  size="small"
                  aria-label={`下载 ${material.title}`}
                  icon={<DownloadOutlined />}
                  href={material.url || undefined}
                  download={material.title}
                  onClick={controller instanceof LiveExperienceController ? () => { void run(() => controller.download(task!.id, material)); } : undefined}
                />
              </Tooltip>
            )}
            {canRemoveMaterial && (
              <Popconfirm
                title={`移除材料「${material.title}」？`}
                okText="移除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => {
                  void run(async () => {
                    const removed = await controller.removeMaterial(
                      task.id,
                      versions.map((entry) => ({ materialId: entry.id, version: entry.version ?? 1 })),
                    );
                    if (removed > 0) setNotice('已移除材料');
                  });
                }}
              >
                <Button type="text" size="small" icon={<DeleteOutlined />} aria-label={`移除材料 ${material.title}`} />
              </Popconfirm>
            )}
          </Space>
        </article>
      );
    });
  const proposalCards = task && <>
    {task.typeProposal && controller instanceof LiveExperienceController && <CompactReading title="类型变更" preview={task.typeProposal.typeName}
      status={<Tag color="warning" style={{ margin: 0 }}>待决定</Tag>}
      onOpen={() => openReading({ key: `type-proposal:${task.id}`, title: '类型变更', private: !readonly, content: <>
        <p>修改为「{task.typeProposal!.typeName}」</p>
        <p style={ux.copy}>{task.typeProposal!.reason}</p>
        {task.typeProposal!.flow ? <><p>停用现有节点并保留历史：{task.nodes.map(item => item.title).join('、')}</p><strong>新流程</strong><TypeFlowPreview flow={task.typeProposal!.flow} /></> : <p>保留当前任务流程</p>}
        {taskManageable && <Space wrap><Button type="primary" disabled={taskStopped} onClick={() => { closeReading(); void run(() => controller.confirmType(task.id, true, task.typeProposal!.requestId)); }}>确认变更</Button><Button onClick={() => { closeReading(); void run(() => controller.confirmType(task.id, false, task.typeProposal!.requestId)); }}>退回</Button></Space>}
      </> }, current => current.typeProposal)} />}
    {task.requirementProposal && <CompactReading title="要求变更" preview={firstMeaningfulSentence(task.requirementProposal.goal)}
      status={<Tag color="warning" style={{ margin: 0 }}>待决定</Tag>}
      onOpen={() => {
        const proposal = task.requirementProposal!;
        const currentVersion = requirement?.version ?? proposal.version - 1;
        const impactLabel = (impact: 'keep' | 'recheck' | 'new-round') => impact === 'keep' ? '保持当前结论' : impact === 'recheck' ? '重新核对' : '新开一轮返工';
        const diffFields: Array<{ label: string; before: string; after: string }> = [
          { label: '目标', before: requirement?.goal ?? '', after: proposal.goal },
          { label: '范围', before: requirement?.scope ?? '', after: proposal.scope },
          { label: '完成标准', before: requirement?.criteria ?? '', after: proposal.criteria },
        ];
        openReading({ key: `requirement-proposal:${task.id}`, title: '要求变更', private: !readonly, content: <div style={ux.stack}>
          <Alert type="warning" title={`待确认 v${proposal.version}（当前生效 v${currentVersion}）`} />
          <div style={ux.card}>
            <div style={ux.stack}>
              {diffFields.map(({ label, before, after }) => {
                const changed = before.trim() !== after.trim();
                return (
                  <div key={label}>
                    <div style={{ ...ux.row, justifyContent: 'space-between', marginBottom: 6 }}>
                      <div style={{ ...nodeUx.sectionLabel, marginBottom: 0 }}>{label}</div>
                      <Tag color={changed ? 'warning' : undefined} style={{ margin: 0 }}>{changed ? '已变更' : '未变更'}</Tag>
                    </div>
                    {changed && requirement ? (
                      <div style={{ display: 'grid', gap: 6 }}>
                        <div style={{ padding: '8px 10px', borderRadius: 6, border: ux.line, background: 'var(--ui-color-surface-sunken)' }}>
                          <div style={{ ...ux.muted, fontSize: 11, marginBottom: 2 }}>当前生效 v{currentVersion}</div>
                          <p style={{ ...ux.copy, margin: 0, color: 'var(--ui-color-text-secondary)' }}>{before || '—'}</p>
                        </div>
                        <div style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid var(--ui-color-ring)', background: 'var(--ui-color-primary-ghost)' }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ui-color-primary-deep)', marginBottom: 2 }}>提案 v{proposal.version}</div>
                          <p style={{ ...ux.copy, margin: 0 }}>{after || '—'}</p>
                        </div>
                      </div>
                    ) : (
                      <p style={{ ...ux.copy, margin: 0 }}>{after || '—'}</p>
                    )}
                  </div>
                );
              })}
              {proposal.reason && <div><div style={nodeUx.sectionLabel}>变更原因</div><p style={{ ...ux.copy, margin: 0 }}>{proposal.reason}</p></div>}
              {proposal.impacts?.length ? <div><div style={nodeUx.sectionLabel}>已完成节点影响策略</div><div style={{ ...ux.stack, gap: 4 }}>{proposal.impacts.map(item => <div key={item.nodeId} style={ux.row}><span>{task.nodes.find(entry => entry.id === item.nodeId)?.title ?? item.nodeId}</span><Tag style={{ margin: 0 }}>{impactLabel(item.impact)}</Tag></div>)}</div></div> : null}
            </div>
          </div>
          <p style={ux.muted}>{memberName(proposal.author, '提出者')} · <time dateTime={proposal.at} title={proposal.at}>{formatDateTime(proposal.at)}</time></p>
          {taskManageable && <Space wrap>
            <Button type="primary" disabled={taskStopped} onClick={() => { closeReading(); void run(async () => { await controller.confirmRequirements(input, task.id, true, proposal.requestId); setNotice(`要求变更已生效（v${proposal.version}）`); }); }}>确认生效</Button>
            <Button onClick={() => { closeReading(); void run(async () => { await controller.confirmRequirements(input, task.id, false, proposal.requestId); setNotice('已退回要求变更提案'); }); }}>退回</Button>
          </Space>}
        </div> }, current => [current.requirementProposal, current.requirements.at(-1)]);
      }} />}
    {task.workflowProposal && <CompactReading title="任务流调整" preview={task.workflowProposal.nodes.map(item => item.title).join('、')}
      status={<Tag color="warning" style={{ margin: 0 }}>待决定</Tag>}
      onOpen={() => openReading({ key: `flow-proposal:${task.id}`, title: '任务流调整', private: !readonly, content: <>
        <Alert type="warning" title="任务流调整待确认" />
        <p style={ux.copy}>{task.workflowProposal!.nodes.map(item => item.title).join('、')}</p>
        {task.workflowProposal!.nodes.map(item => <div key={item.id}><strong>{item.title}</strong><p style={ux.copy}>{item.instructions}</p>{item.inputs && <p style={ux.copy}>输入：{item.inputs}</p>}{item.outputs && <p style={ux.copy}>交付：{item.outputs}</p>}{item.completion && <p style={ux.copy}>完成条件：{item.completion}</p>}{item.confirmation && <p style={ux.copy}>确认方式：{item.confirmation}</p>}</div>)}
        {task.workflowProposal!.edges.map((edge, index) => <p key={edge.id ?? index} style={ux.copy}>
          {task.workflowProposal!.nodes.find(item => item.id === edge.from)?.title ?? edge.from} → {task.workflowProposal!.nodes.find(item => item.id === edge.to)?.title ?? edge.to}
          {' · '}{({ dependency: '依赖', information: '信息', conditional: '条件', rework: '返工' } as const)[edge.kind]}{edge.label ? ` · ${edge.label}` : ''}
          {edge.condition && ` · ${edge.condition.output} = ${JSON.stringify(edge.condition.equals)}`}
        </p>)}
        {taskManageable && <Space wrap>
          {state.live && <Checkbox checked={flowGoalAchieved} onChange={event => setFlowGoalAchieved(event.target.checked)}>如应用后直接结束任务，我确认任务目标已达成</Checkbox>}
          <Button type="primary" disabled={taskStopped} onClick={() => { closeReading(); void run(() => controller.confirmWorkflow(input, task.id, true, task.workflowProposal!.requestId, flowGoalAchieved)); setFlowGoalAchieved(false); }}>确认应用</Button>
          <Button onClick={() => { closeReading(); void run(() => controller.confirmWorkflow(input, task.id, false, task.workflowProposal!.requestId)); }}>退回</Button>
        </Space>}
      </> }, current => current.workflowProposal)} />}
  </>;
  const nodeProgress = task && node ? task.events.filter(event => event.kind === '进展' && event.nodeId === node.id && (!state.live || Boolean(node.roundId && event.roundId === node.roundId)))
    .sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime()) : [];
  const readProgress = (event: NonNullable<typeof task>['events'][number]) => {
    if (!task) return;
    const eventNode = event.nodeId ? task.nodes.find(item => item.id === event.nodeId) : undefined;
    const customTitle = event.title?.trim() && event.title.trim() !== '进展' ? event.title.trim() : '';
    openReading({ key: `node-progress:${task.id}:${event.id}`, title: customTitle || `${eventNode ? `${eventNode.title} · ` : ''}进展`, content: <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ ...ux.row, gap: 8, fontSize: 12.5, color: 'var(--ui-color-muted)' }}>
        <Person id={event.author} name={memberName(event.author, '记录作者')} size={22} {...personDetails(event.author)} />
        <span aria-hidden="true">·</span>
        <time dateTime={event.at} title={event.at}>{formatDateTime(event.at)}</time>
      </div>
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--ui-color-text)' }}>{event.text}</p>
      <Collapse ghost size="small" items={[{ key: 'basis', label: '记录依据', children: <><p style={ux.muted}>作者标识：{event.author}</p>{event.roundId && <p style={ux.muted}>记录轮次：{event.roundId}</p>}</> }]} />
      {eventNode && eventNode.id !== node?.id && <Button style={{ alignSelf: 'flex-start' }} onClick={() => { closeReading(); select(task.id, eventNode.id); }}>前往{eventNode.title}</Button>}
    </div> }, current => current.events.find(item => item.id === event.id));
  };
  const renderMaterialVersions = (materials: PreviewTask['materials'], adopted: Array<{ materialId: string; version: number }> = []) =>
    groupMaterialVersions(materials).map(versions => {
      const selected = versions.filter(material => adopted.some(ref => ref.materialId === material.id && ref.version === material.version));
      const current = versions.filter(material => material.links?.some(link => link.current));
      const primary = selected.length === 1 ? selected[0] : current.length === 1 && !selected.length ? current[0] : undefined;
      const open = (material: PreviewTask['materials'][number]) => {
        if (task && material.kind === '文件' && controller instanceof LiveExperienceController) void run(() => controller.previewMaterial(task.id, material, groupMaterialVersions(materials), adopted));
        else if (material.url) window.open(material.url, '_blank', 'noopener,noreferrer');
      };
      const items = versions.map(material => ({ key: String(material.version ?? 1), label: `v${material.version ?? 1}${selected.includes(material) ? ' · 已采用' : material.links?.some(link => link.current) ? ' · 当前提交' : ''}`, onClick: () => open(material) }));
      return <Space key={versions[0].id} size={4}>
        {primary ? <Button type="link" style={{ padding: 0 }} onClick={() => open(primary)}>{primary.title} · v{primary.version ?? 1}</Button>
          : <Dropdown menu={{ items }} trigger={['click']}><Button type="link" style={{ padding: 0 }}>{versions[0].title}{selected.length > 1 ? ` · 已采用 ${selected.map(item => 'v' + item.version).join('、')}` : ''}</Button></Dropdown>}
        {primary && versions.length > 1 && <Dropdown menu={{ items }} trigger={['click']}><Button size="small" type="text">版本历史（{versions.length}）</Button></Dropdown>}
      </Space>;
    });
  const readResult = (recordNode: PreviewNode, result: Submission) => {
    if (!task) return;
    const decisions = recordNode.completions?.filter(item => item.resultId === result.id) ?? [];
    const materials = resultMaterialVersions(task.materials, recordNode.id, result.id);
    openReading({ key: `result:${task.id}:${result.id}`, title: '成果详情', content: <div style={ux.stack}>
      <Space wrap><Tag color={recordNode.adopted === result.id ? 'success' : undefined}>{recordNode.adopted === result.id ? '已采用' : '已提交'}</Tag><span style={{ ...ux.muted, fontVariantNumeric: 'tabular-nums' }}>{memberName(result.author, '提交者')} · <time dateTime={result.at} title={result.at}>{formatDateTime(result.at)}</time></span></Space>
      <FormattedResultText text={result.text} />
      {result.basis !== requirement?.version && <Alert type="warning" title="依据有变化，待核对" />}
      {renderMaterialVersions(materials, decisions.flatMap(decision => decision.materials ?? []))}
      {decisions.map((decision, index) => <div key={index} style={{ ...ux.stack, gap: 4 }}>
        <p style={{ ...ux.muted, margin: 0, fontVariantNumeric: 'tabular-nums' }}>采用记录：{memberName(decision.confirmedBy, '确认人')} · <time dateTime={decision.at} title={decision.at}>{formatDateTime(decision.at)}</time></p>
        {decision.waivedDeliverables?.length ? <Alert type="warning" showIcon title={`已豁免 ${decision.waivedDeliverables.length} 项必需交付物`} description={<ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{decision.waivedDeliverables.map(item => <li key={item.key}><strong>{deliverableNameMap.get(`${recordNode.id}:${item.key}`) ?? deliverableNameMap.get(item.key) ?? item.key}</strong>（<code>{item.key}</code>）：{item.reason}</li>)}</ul>} /> : null}
      </div>)}
      <Collapse ghost size="small" items={[{ key: 'basis', label: '成果依据', children: <><p style={ux.muted}>任务要求 v{result.basis}</p><p style={ux.muted}>提交方式：{result.kind}</p>{!readonly && result.sessionId && <p style={ux.muted}>关联会话：{result.sessionId}</p>}</> }]} />
      {recordNode.id === node?.id && canDecide && recordNode.adopted !== result.id && <Button disabled={taskStopped} style={{ alignSelf: 'flex-start' }} onClick={() => { closeReading(); setDialog({ dialog: 'complete', completionResultId: result.id }); }}>以此成果完成节点</Button>}
      {recordNode.id !== node?.id && <Button onClick={() => { closeReading(); select(task.id, recordNode.id); }}>前往{recordNode.title}</Button>}
    </div> }, current => [current.nodes.find(item => item.id === recordNode.id), current.requirements.at(-1), current.materials.filter(item => item.submissionId === result.id)]);
  };
  const sourceReferences = task?.sources.map((source, index) => <Tooltip key={`${source.id}:${index}`} title={source.title}>
    <Button aria-label={`查看详情：${source.title}`} size="small" type="text" icon={<LinkOutlined />} style={{ width: '100%', justifyContent: 'flex-start', padding: '2px 0', height: 'auto', color: 'var(--ui-color-primary)', fontSize: 12.5, overflow: 'hidden' }}
      onClick={() => {
        const live = controller instanceof LiveExperienceController ? controller : undefined;
        openReading({ key: `source:${task.id}:${source.id}:${index}`, title: source.title, private: !!(source.adopted || source.synchronized), content: <>
          <p style={ux.muted}>{source.provider} · {source.kind} · {source.state}</p>
          {source.body && <p style={ux.copy}>{source.body}</p>}
          {source.url && <p><Button type="link" href={source.url} target="_blank" rel="noreferrer" style={{ padding: 0 }}>打开来源</Button></p>}
        </>, ...(!readonly && live && (source.adopted || source.synchronized) ? { load: async () => {
          const requests = [
            ...(source.adopted ? [{ label: '固定采用依据', read: () => live.sourceEvidence(task.id, source.adopted!.linkId) }] : []),
            ...(source.synchronized ? [{ label: '同步来源正文', read: () => live.synchronizedSource(task.id) }] : []),
          ];
          const results = await Promise.allSettled(requests.map(request => request.read()));
          return <>{results.map((result, i) => <section key={requests[i].label} style={{ marginTop: 16 }}>
            <h3 style={ux.title}>{requests[i].label}</h3>
            {result.status === 'rejected' ? <Alert type="error" title={result.reason instanceof Error ? result.reason.message : String(result.reason)} /> : <>
              {result.value.scope && <p style={ux.copy}>采用范围：{result.value.scope}</p>}
              {result.value.reason && <p style={ux.copy}>采用理由：{result.value.reason}</p>}
              <p style={ux.copy}>{result.value.text}</p>
              <Collapse ghost size="small" items={[{ key: 'evidence', label: '来源信息', children: <><p>来源标识：{result.value.version}</p><p>内容指纹：{result.value.digest}</p></> }]} />
            </>}
          </section>)}</>;
        } } : {}) }, current => current.sources[index]);
      }}><span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{source.title}</span></Button>
  </Tooltip>);
  const requirementsCard = (fixed?: FixedNodeTemplate) => {
    if(!task||!node||!requirement||!nodeDefinition)return null;
    const rawDetails = effectiveWorkflowNode(nodeDefinition, fixed?.standard);
    const details = {
      ...rawDetails,
      node: {
        ...rawDetails.node,
        ...(rawDetails.node.completion ? { completion: normalizeNodeDisplayText(rawDetails.node.completion) } : {}),
      },
    };
    const editRequirementsAction = !readonly && !taskStopped ? (
      <Button size="small" onClick={() => { closeReading(); open("requirements"); }}>修改任务要求</Button>
    ) : undefined;
    return <section aria-label="节点工作要求" style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
      <div style={{ ...ux.row, justifyContent: 'space-between', gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--ui-color-text)' }}>节点要求</h3>
        <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 12.5 }} onClick={() => openReading({ key: `node-requirements:${task.id}:${node.id}`, title: '完整工作要求', extra: editRequirementsAction, content: <div style={ux.stack}>
          <strong>{node.title}</strong>
          <h3 style={ux.title}>固定要求与采用依据</h3>
          <WorkflowNodeDetails {...details} structured={false} readonly full onChange={()=>{}} />
          {fixed && <TemplateStandardDetails value={fixed} shown={[]} provenanceOnly />}
          <section><h3 style={ux.title}>任务验收</h3><p style={ux.copy}>{requirement.criteria}</p><p style={ux.muted}>任务要求 v{requirement.version}</p></section>
        </div> }, current => [current.workflow, current.requirements.at(-1)])}>完整要求 ↗</Button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
        {details.node.instructions && (
          <section aria-label="工作要求" style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--ui-color-muted)', marginBottom: 4 }}>工作要求</div>
            <Typography.Paragraph style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--ui-color-text-secondary)', whiteSpace: 'pre-wrap' }} ellipsis={{ rows: 4, expandable: true, symbol: '展开' }}>{details.node.instructions}</Typography.Paragraph>
          </section>
        )}
        {details.node.completion && (
          <section aria-label="完成条件" style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--ui-color-muted)', marginBottom: 4 }}>完成条件</div>
            <Typography.Paragraph style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--ui-color-text-secondary)', whiteSpace: 'pre-wrap' }} ellipsis={{ rows: 4, expandable: true, symbol: '展开' }}>{details.node.completion}</Typography.Paragraph>
          </section>
        )}
      </div>
      <div style={{ borderTop: ux.line, paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
        <div style={{ fontSize: 12, color: 'var(--ui-color-muted)', marginBottom: 2 }}>参考依据</div>
        {readableInput(details.node.inputs) && (
          <Button aria-label="查看详情：节点输入" size="small" type="text" icon={<LinkOutlined />} style={{ width: '100%', justifyContent: 'flex-start', padding: '2px 0', height: 'auto', color: 'var(--ui-color-primary)', fontSize: 12.5 }} onClick={() => openReading({ key: `node-inputs:${task.id}:${node.id}`, title: '节点输入', content: <p style={{ ...ux.copy, margin: 0 }}>{details.node.inputs}</p> }, current => current.workflow)}>节点输入</Button>
        )}
        <Button aria-label="查看详情：任务要求" size="small" type="text" icon={<LinkOutlined />} style={{ width: '100%', justifyContent: 'flex-start', padding: '2px 0', height: 'auto', color: 'var(--ui-color-primary)', fontSize: 12.5 }} onClick={() => openReading({ key: `requirement:${task.id}`, title: '任务要求', extra: editRequirementsAction, content: <div style={ux.stack}>
          <div style={ux.row}>
            <Tag style={{ margin: 0 }}>当前 v{requirement.version}</Tag>
            <span style={ux.muted}><time dateTime={requirement.at} title={requirement.at}>{formatDateTime(requirement.at)}</time></span>
          </div>
          <div style={ux.card}>
            <div style={ux.stack}>
              <div><div style={nodeUx.sectionLabel}>目标</div><p style={{ ...ux.copy, margin: 0 }}>{requirement.goal}</p></div>
              <div><div style={nodeUx.sectionLabel}>范围</div><p style={{ ...ux.copy, margin: 0 }}>{requirement.scope || '—'}</p></div>
              <div><div style={nodeUx.sectionLabel}>完成标准</div><p style={{ ...ux.copy, margin: 0 }}>{requirement.criteria}</p></div>
            </div>
          </div>
        </div> }, current => current.requirements.at(-1))}>任务要求 v{requirement.version}</Button>
        {sourceReferences}
      </div>
    </section>;
  };
  const historyItems = task ? [
    ...task.events.map(event => ({
      id: `event:${event.id}`,
      at: event.at,
      verb: event.kind === '进展' ? '记录了进展' : (event.title?.trim() || event.kind || '更新了记录'),
      title: event.title?.trim() || event.kind || '操作记录',
      text: event.text,
      author: event.author,
      nodeId: event.nodeId,
      category: 'progress' as const,
      kind: event.kind,
      read: () => readProgress(event),
    })),
    ...task.materials.map(material => ({
      id: `material:${material.id}:v${material.version ?? 1}`,
      at: material.at,
      verb: (material.version ?? 1) > 1 ? `更新了材料 v${material.version}` : '上传了材料',
      title: material.title,
      text: `${material.title}${material.kind ? `（${material.kind}）` : ''}`,
      author: material.author,
      nodeId: material.nodeId,
      category: 'material' as const,
      kind: '材料',
      read: () => {
        if (material.kind === '文件' && controller instanceof LiveExperienceController) {
          void run(() => controller.previewMaterial(task.id, material, groupedMaterials));
        } else if (material.url) {
          window.open(material.url, '_blank', 'noopener,noreferrer');
        } else {
          openReading({
            key: `material:${task.id}:${material.id}:v${material.version ?? 1}`,
            title: material.title,
            content: <div style={ux.stack}>
              <p style={{ ...ux.copy, margin: 0 }}>{material.title}</p>
              <small style={ux.muted}>{memberName(material.author, '材料提供者')} · {formatDateTime(material.at)}</small>
            </div>,
          });
        }
      },
    })),
    ...task.nodes.flatMap(recordNode => recordNode.submissions.map(result => ({
      id: `result:${result.id}`,
      at: result.at,
      verb: '提交了成果',
      title: '成果提交',
      text: result.text,
      author: result.author,
      nodeId: recordNode.id,
      category: 'result' as const,
      kind: '成果',
      read: () => readResult(recordNode, result),
    }))),
    ...task.nodes.flatMap(recordNode => (recordNode.completions ?? []).flatMap(decision => {
      const result = recordNode.submissions.find(item => item.id === decision.resultId);
      return result ? [{
        id: `adoption:${recordNode.id}:${result.id}:${decision.at}`,
        at: decision.at,
        verb: decision.waivedDeliverables?.length
          ? `采纳了 ${memberName(result.author, '成员')} 的成果（豁免 ${decision.waivedDeliverables.length} 项交付物）`
          : `采纳了 ${memberName(result.author, '成员')} 的成果`,
        title: decision.waivedDeliverables?.length ? `成果采用（豁免 ${decision.waivedDeliverables.length} 项交付物）` : '成果采用',
        text: decision.waivedDeliverables?.length ? `豁免交付物：${decision.waivedDeliverables.map(item => `${item.key}（${item.reason}）`).join('；')}` : '',
        author: decision.confirmedBy,
        nodeId: recordNode.id,
        category: 'result' as const,
        kind: '成果采用',
        read: () => readResult(recordNode, result),
      }] : [];
    })),
  ].sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime()) : [];
  const activeHistoryNodeFilter = task && historyFilter.taskId === task.id ? historyFilter.node : 'all';
  const activeHistoryKindFilter = task && historyFilter.taskId === task.id ? historyFilter.kind : 'all';
  const activeHistoryOrder = task && historyFilter.taskId === task.id ? historyFilter.order : 'newest';
  const historyNodeOptions = task ? (() => {
    const knownIds = new Set(task.nodes.map(current => current.id));
    const options: Array<{ value: string; label: string }> = [{ value: 'all', label: '全部节点' }];
    for (const current of task.nodes) options.push({ value: current.id, label: current.title });
    if (historyItems.some(item => item.nodeId && !knownIds.has(item.nodeId))) options.push({ value: '__deleted__', label: '历史节点' });
    if (historyItems.some(item => !item.nodeId)) options.push({ value: '__task__', label: '整个任务' });
    return options;
  })() : [];
  const filteredHistoryItems = task ? (() => {
    const knownIds = new Set(task.nodes.map(current => current.id));
    const matched = historyItems.filter(item => {
      if (activeHistoryNodeFilter === '__deleted__' && (!item.nodeId || knownIds.has(item.nodeId))) return false;
      if (activeHistoryNodeFilter === '__task__' && item.nodeId) return false;
      if (activeHistoryNodeFilter !== 'all' && activeHistoryNodeFilter !== '__deleted__' && activeHistoryNodeFilter !== '__task__' && item.nodeId !== activeHistoryNodeFilter) return false;
      if (activeHistoryKindFilter !== 'all' && item.category !== activeHistoryKindFilter) return false;
      return true;
    });
    return activeHistoryOrder === 'oldest' ? matched.slice().reverse() : matched;
  })() : [];
  const historyGroups = (() => {
    const groups: Array<{ key: string; author: string; nodeId?: string; at: string; items: typeof filteredHistoryItems }> = [];
    for (const item of filteredHistoryItems) {
      const last = groups.at(-1);
      const lastItem = last?.items.at(-1);
      if (last && lastItem && last.author === item.author && (last.nodeId ?? '') === (item.nodeId ?? '') && Math.abs(Date.parse(lastItem.at) - Date.parse(item.at)) <= 30 * 60 * 1000) last.items.push(item);
      else groups.push({ key: item.id, author: item.author, nodeId: item.nodeId, at: item.at, items: [item] });
    }
    return groups;
  })();
  const records = historyItems.length ? (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {historyItems.length >= 8 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
          {historyNodeOptions.length > 2 && (
            <Select
              size="small"
              aria-label="按节点筛选协作动态"
              style={{ minWidth: 132 }}
              value={activeHistoryNodeFilter}
              options={historyNodeOptions}
              onChange={value => task && setHistoryFilter({ taskId: task.id, node: value, kind: activeHistoryKindFilter, order: activeHistoryOrder })}
            />
          )}
          <Segmented
            size="small"
            aria-label="按类型筛选协作动态"
            value={activeHistoryKindFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'progress', label: '进展' },
              { value: 'result', label: '成果' },
              { value: 'material', label: '材料' },
            ]}
            onChange={value => task && setHistoryFilter({ taskId: task.id, node: activeHistoryNodeFilter, kind: value as 'all' | 'progress' | 'result' | 'material', order: activeHistoryOrder })}
          />
        </div>
      )}
      {historyGroups.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', position: 'relative' }}>
          {historyGroups.map((group, index) => {
            const activeTargetNode = group.nodeId ? task!.nodes.find(current => current.id === group.nodeId) : undefined;
            const nodeLabel = group.nodeId ? (activeTargetNode?.title ?? '历史节点') : '';
            const isLast = index === historyGroups.length - 1;
            return (
              <div key={group.key} style={{ display: 'grid', gridTemplateColumns: '24px minmax(0,1fr)', gap: 12, paddingBottom: isLast ? 4 : 16, minWidth: 0, position: 'relative' }}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: 2 }}>
                  <span style={{ flex: 'none' }}><Person id={group.author} name={memberName(group.author, '团队成员')} size={24} showName={false} {...personDetails(group.author)} /></span>
                  {!isLast && <span aria-hidden="true" style={{ width: 1.5, flex: 1, minHeight: 16, marginTop: 6, background: 'var(--ui-color-divider)', borderRadius: 999 }} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 13, lineHeight: '24px' }}>
                    <strong style={{ fontWeight: 600, color: 'var(--ui-color-text)' }}>{memberName(group.author, '团队成员')}</strong>
                    {nodeLabel && (activeTargetNode ? (
                      <Button type="link" size="small" style={{ padding: '0 7px', height: 20, borderRadius: 999, background: 'var(--ui-color-fill)', fontSize: 11.5, color: 'var(--ui-color-text-secondary)' }} onClick={() => { select(task!.id, activeTargetNode.id); switchTab(lastNodeTabRef.current); }}>{nodeLabel}</Button>
                    ) : <span style={{ padding: '0 7px', height: 20, lineHeight: '20px', borderRadius: 999, background: 'var(--ui-color-fill)', fontSize: 11.5, color: 'var(--ui-color-muted)' }}>{nodeLabel}</span>)}
                    <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{compactRecordTime(group.at)}</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, minWidth: 0 }}>
                    {group.items.map(item => {
                      const previewText = item.category === 'material' ? item.title : item.text ? firstMeaningfulSentence(item.text) : '';
                      const adopted = item.kind === '成果采用';
                      return (
                        <Button
                          key={item.id}
                          type="text"
                          onClick={item.read}
                          aria-label={`查看详情：${item.title}`}
                          data-reading-id={`history:${task!.id}:${item.id}`}
                          style={{ width: '100%', height: 'auto', padding: '7px 10px', justifyContent: 'flex-start', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, whiteSpace: 'normal', fontSize: 13, borderRadius: 8, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}
                        >
                          <span style={{ flexShrink: 0, fontSize: 11.5, fontWeight: 550, padding: '1px 7px', borderRadius: 999, background: adopted ? 'var(--ui-color-success-soft)' : 'var(--ui-color-surface)', color: adopted ? 'var(--ui-color-success)' : 'var(--ui-color-text-secondary)', border: adopted ? 'none' : '1px solid var(--ui-color-border)' }}>{item.verb}</span>
                          {previewText && <span style={{ color: 'var(--ui-color-text)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{previewText}</span>}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配动态" />
      )}
    </div>
  ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无协作动态" />;
  const stageGroups = (() => {
    if (!task) return [];
    const ids = new Set(task.nodes.map(item => item.id)), ranks = new Map(task.nodes.map(item => [item.id, 0]));
    const valid = task.workflow.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to) && (edge.kind === 'dependency' || edge.kind === 'conditional'));
    const indegrees = new Map(task.nodes.map(item => [item.id, valid.filter(edge => edge.to === item.id).length]));
    const queue = task.nodes.filter(item => indegrees.get(item.id) === 0).map(item => item.id);
    for (let at = 0; at < queue.length; at++) for (const edge of valid.filter(item => item.from === queue[at])) {
      ranks.set(edge.to, Math.max(ranks.get(edge.to)!, ranks.get(edge.from)! + 1));
      indegrees.set(edge.to, indegrees.get(edge.to)! - 1);
      if (indegrees.get(edge.to) === 0) queue.push(edge.to);
    }
    const grouped = new Map<number, PreviewNode[]>();
    task.nodes.forEach(item => { const rank = ranks.get(item.id) ?? 0; grouped.set(rank, [...grouped.get(rank) ?? [], item]); });
    return [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([, items]) => items);
  })();
  const incomingEdges = task && node ? task.workflow.edges.filter(edge => edge.to === node.id && activeNodeIds.has(edge.from)) : [];
  const outgoingEdges = task && node ? task.workflow.edges.filter(edge => edge.from === node.id && activeNodeIds.has(edge.to)) : [];
  const incomingDeps = incomingEdges.filter(edge => edge.kind === 'dependency' || edge.kind === 'conditional');
  const showTopologyBar = !!(task && node && !flowClosed && (incomingEdges.some(edge => edge.kind !== 'dependency') || outgoingEdges.some(edge => edge.kind !== 'dependency')));
  const edgeKindTag = (kind: string) => kind === 'conditional' ? '◇ 条件 · ' : kind === 'information' ? '⇢ 信息 · ' : kind === 'rework' ? '↺ 返工 · ' : '';
  const neighborChip = (targetId: string, kind: string) => {
    const target = task!.nodes.find(item => item.id === targetId);
    if (!target) return null;
    return <Button key={`${kind}:${targetId}`} size="small" type="text" onClick={() => select(task!.id, target.id)} style={{ height: 24, padding: '0 8px', borderRadius: 999, fontSize: 11.5, border: '1px solid var(--ui-color-divider)', background: 'var(--ui-color-surface)', color: 'var(--ui-color-text-secondary)' }}>
      <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: statusColor(target.status), marginRight: 4 }} />
      {edgeKindTag(kind)}{target.title}
    </Button>;
  };
  const upstreamHandoffItems = (() => {
    if (!task || !node) return [];
    const incomingByNode = new Map<string, string[]>();
    for (const edge of task.workflow.edges) {
      if (edge.kind === 'rework') continue;
      const list = incomingByNode.get(edge.to) ?? [];
      list.push(edge.from);
      incomingByNode.set(edge.to, list);
    }
    const direct = new Set(incomingByNode.get(node.id) ?? []);
    const ancestors = new Set<string>();
    const queue = [...direct];
    while (queue.length) {
      const id = queue.shift()!;
      if (id === node.id || ancestors.has(id)) continue;
      ancestors.add(id);
      for (const prev of incomingByNode.get(id) ?? []) {
        if (prev !== node.id && !ancestors.has(prev)) queue.push(prev);
      }
    }
    return task.nodes
      .filter(item => ancestors.has(item.id) && item.status === '已完成' && item.adopted)
      .map(item => {
        const adoptedResult = item.submissions.find(entry => entry.id === item.adopted);
        const adoptedMaterials = item.completions?.filter(entry => entry.resultId === item.adopted).flatMap(entry => entry.materials ?? []) ?? [];
        const linkedMaterials = task.materials.filter(m => adoptedMaterials.some(ref => ref.materialId === m.id && ref.version === m.version));
        const unavailable = adoptedMaterials.some(ref => !linkedMaterials.some(m => ref.materialId === m.id && ref.version === m.version));
        return adoptedResult ? { node: item, result: adoptedResult, adoptedMaterials, unavailable, materials: linkedMaterials, direct: direct.has(item.id) } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => Number(b.direct) - Number(a.direct));
  })();
  const divided = (rows: ReactNode[]) => rows.map((row, index) => <div key={index} style={{ borderTop: index ? ux.line : undefined, minWidth: 0 }}>{row}</div>);
  const countLabel = (count: number) => count > 0 ? <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--ui-color-muted)' }}>{count}</span> : null;
  const sidebarHeading = { margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--ui-color-text)' } as const;
  const nodeStage: 'pending' | 'active' | 'done' = !node ? 'active' : node.status === '已完成' ? 'done' : node.status === '待开始' && !nodeProgress.length && !node.submissions.length ? 'pending' : 'active';
  const sortedSubmissions = node ? [...node.submissions].sort((left, right) => Number(right.id === node.adopted) - Number(left.id === node.adopted) || new Date(right.at).getTime() - new Date(left.at).getTime()) : [];
  const renderResult = (result: Submission) => {
    if (!task || !node || !requirement) return null;
    const linkedMaterials = resultMaterialVersions(task.materials, node.id, result.id);
    const adoptedMaterialRefs = (node.completions ?? []).filter(entry => entry.resultId === result.id).flatMap(entry => entry.materials ?? []);
    const adopted = node.adopted === result.id;
    const roundTag = node.round !== undefined && node.round > 1 && result.roundId
      ? <Tag style={{ margin: 0 }}>{result.roundId === node.roundId ? `第 ${node.round} 轮` : '历史轮次'}</Tag>
      : null;
    return (
      <NodeWorkRecord
        identity={`node-result:${task.id}:${result.id}`}
        text={result.text}
        author={memberName(result.author, '提交者')}
        at={result.at}
        actionLabel="查看成果"
        status={adopted || roundTag ? <Space size={4}>{roundTag}{adopted && <Tag icon={<CheckOutlined />} color="success" style={{ margin: 0 }}>已采用</Tag>}</Space> : undefined}
        onOpen={() => readResult(node, result)}
      >
        {result.basis !== requirement.version && (
          <div style={{ marginTop: 8 }}>
            <Tag style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>依据有变化，待核对</Tag>
          </div>
        )}
        {linkedMaterials.length > 0 && (
          <div style={{ ...ux.row, gap: 12, marginTop: 8, fontSize: 12.5 }}>
            {renderMaterialVersions(linkedMaterials, adoptedMaterialRefs)}
          </div>
        )}
      </NodeWorkRecord>
    );
  };
  const progressRows = task ? nodeProgress.map(event => (
    <NodeWorkRecord
      key={event.id}
      identity={`node-progress:${task.id}:${event.id}`}
      title={event.title?.trim() === '进展' ? undefined : event.title}
      text={event.text}
      author={memberName(event.author, '记录作者')}
      at={event.at}
      actionLabel="查看全文"
      onOpen={() => readProgress(event)}
    />
  )) : [];
  const collapseStyles = { header: { padding: '6px 0', fontSize: 12.5, color: 'var(--ui-color-muted)' }, body: { padding: 0 } } as const;
  const progressSection = task && node && (
    <section aria-label="当前节点进展" style={{ minWidth: 0 }}>
      <NodeWorkHeading><Space size={6}>进展{countLabel(nodeProgress.length)}</Space></NodeWorkHeading>
      {nodeProgress.length ? (
        <>
          {progressRows[0]}
          {nodeProgress.length > 1 && (
            <Collapse key={`${task.id}:${node.id}:${node.roundId ?? ''}`} size="small" ghost styles={collapseStyles} items={[{ key: 'earlier', label: `较早进展 · ${nodeProgress.length - 1} 条`, children: <div style={{ borderTop: ux.line }}>{divided(progressRows.slice(1))}</div> }]} />
          )}
        </>
      ) : <p style={{ ...ux.muted, fontSize: 13, margin: '6px 0 0' }}>暂无进展</p>}
    </section>
  );
  const resultsSection = task && node && (
    <section aria-label="节点成果" style={{ minWidth: 0 }}>
      <NodeWorkHeading><Space size={6}>成果<span aria-label={`成果数 ${node.submissions.length}`} style={{ fontSize: 12, fontWeight: 400, color: 'var(--ui-color-muted)' }}>{node.submissions.length > 0 ? node.submissions.length : ''}</span></Space></NodeWorkHeading>
      {sortedSubmissions.length ? divided(sortedSubmissions.map(renderResult)) : <p style={{ ...ux.muted, fontSize: 13, margin: '6px 0 0' }}>尚无成果</p>}
    </section>
  );
  const adoptedResult = node?.adopted ? node.submissions.find(entry => entry.id === node.adopted) : undefined;
  const otherResults = adoptedResult ? sortedSubmissions.filter(entry => entry.id !== adoptedResult.id) : [];
  const processCount = otherResults.length + nodeProgress.length;
  const doneSection = task && node && (
    <>
      <section aria-label="节点成果" style={{ minWidth: 0 }}>
        <NodeWorkHeading>{adoptedResult ? '已采用成果' : <Space size={6}>成果{countLabel(node.submissions.length)}</Space>}</NodeWorkHeading>
        {adoptedResult ? renderResult(adoptedResult) : sortedSubmissions.length ? divided(sortedSubmissions.map(renderResult)) : <p style={{ ...ux.muted, fontSize: 13, margin: '6px 0 0' }}>尚无成果</p>}
      </section>
      {processCount > 0 && (
        <section aria-label="当前节点进展" style={{ minWidth: 0, borderTop: ux.line }}>
          <Collapse key={`${task.id}:${node.id}:done`} size="small" ghost styles={collapseStyles} items={[{
            key: 'process',
            label: `过程记录 · ${processCount} 条`,
            children: <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {otherResults.length > 0 && <div><div style={{ fontSize: 12, color: 'var(--ui-color-muted)' }}>其他成果</div>{divided(otherResults.map(renderResult))}</div>}
              {nodeProgress.length > 0 && <div><div style={{ fontSize: 12, color: 'var(--ui-color-muted)' }}>进展</div>{divided(progressRows)}</div>}
            </div>,
          }]} />
        </section>
      )}
    </>
  );
  const upstreamNodes = task ? incomingDeps.map(edge => task.nodes.find(item => item.id === edge.from)).filter((item): item is PreviewNode => !!item) : [];
  const pendingSection = task && node && (
    <section aria-label="当前节点进展" style={{ minWidth: 0 }}>
      {upstreamNodes.length ? (
        <>
          <NodeWorkHeading><Space size={6}>前置节点<span style={{ fontSize: 12, fontWeight: 400, color: 'var(--ui-color-muted)' }}>{upstreamNodes.filter(item => item.status === '已完成').length}/{upstreamNodes.length}</span></Space></NodeWorkHeading>
          {divided(upstreamNodes.map(item => (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '11px 0', minWidth: 0 }}>
              <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: statusColor(item.status), flexShrink: 0 }} />
              <Button type="link" size="small" onClick={() => select(task.id, item.id)} style={{ padding: 0, height: 'auto', fontSize: 13.5, fontWeight: 500, color: 'var(--ui-color-text)' }}>{item.title}</Button>
              <span style={{ fontSize: 12.5, color: 'var(--ui-color-muted)' }}>{memberName(item.owner)}</span>
              <span style={{ marginLeft: 'auto', fontSize: 12.5, color: item.status === '已完成' ? 'var(--ui-color-success)' : 'var(--ui-color-muted)' }}>{item.status}</span>
            </div>
          )))}
        </>
      ) : (
        <>
          <NodeWorkHeading>进展</NodeWorkHeading>
          <p style={{ ...ux.muted, fontSize: 13, margin: '6px 0 0' }}>尚未开始</p>
        </>
      )}
    </section>
  );
  const renderUpstreamItem = (item: (typeof upstreamHandoffItems)[number]) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '10px 0', minWidth: 0 }}>
      <div style={{ ...ux.row, justifyContent: 'space-between', gap: 6, flexWrap: 'nowrap' }}>
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ui-color-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
          {item.node.title}{!item.direct && <span style={{ fontWeight: 400, color: 'var(--ui-color-muted)' }}> · 跨跳</span>}
        </span>
        <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 12.5, flexShrink: 0 }} onClick={() => readResult(item.node, item.result)}>查看成果</Button>
      </div>
      <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: 'var(--ui-color-text-secondary)', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}>
        {firstMeaningfulSentence(item.result.text)}
      </p>
      {item.unavailable && <Typography.Text type="secondary" style={{ fontSize: 12 }}>部分已采用的材料版本不可用</Typography.Text>}
      {item.materials.length > 0 && (
        <div style={{ ...ux.row, gap: 10, fontSize: 12.5 }}>
          {renderMaterialVersions(item.materials, item.adoptedMaterials)}
        </div>
      )}
    </div>
  );
  const nodeContent = task && node && requirement && <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', background: 'var(--ui-color-bg)' }}>
    {showTopologyBar && <div aria-label="节点上下游脉络" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '6px 28px', background: 'var(--ui-color-surface-sunken)', borderBottom: '1px solid var(--ui-color-divider)', fontSize: 11.5 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--ui-color-muted)', fontWeight: 500 }}>上游：</span>
        {incomingEdges.length ? incomingEdges.map(edge => neighborChip(edge.from, edge.kind)) : <span style={ux.muted}>起始环节</span>}
        {incomingDeps.length >= 2 && <Tag style={{ margin: 0, fontSize: 11 }}>{nodeDefinition?.join === 'any' ? '任一前置完成后可推进' : `汇聚：需全部 ${incomingDeps.length} 项前置完成`}</Tag>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--ui-color-muted)', fontWeight: 500 }}>下游：</span>
        {outgoingEdges.length ? outgoingEdges.map(edge => neighborChip(edge.to, edge.kind)) : <span style={ux.muted}>终点环节</span>}
      </div>
    </div>}
    <div style={{ display: 'grid', gridTemplateColumns: nodeCompact ? 'minmax(0,1fr)' : width < 1260 ? 'minmax(0,1fr) 280px' : 'minmax(0,1fr) 320px', alignItems: 'stretch', minWidth: 0, flex: '1 1 auto' }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24, minWidth: 0, padding: compact ? '16px' : '18px 28px 40px' }}>
      {proposalCards}
      {controller instanceof LiveExperienceController && <LiveApplicabilityPanel key={`applicability:${task.id}:${node.id}`} controller={controller} input={input} taskId={task.id} node={node} />}
      {node.requested && (
        <Alert
          type="warning"
          title={`${memberName(node.requested.author, '申请人')} 申请：${node.requested.status}`}
          description={
            canDecide && (
              <Space>
                <Button
                  size="small"
                  disabled={taskStopped}
                  onClick={() =>
                    node.requested!.status === "已完成" ? setDialog({ dialog: "complete", completionResultId: node.requested!.resultId }) : run(() =>
                      controller.status(
                        input,
                        task.id,
                        node.id,
                        node.requested!.status,
                        true,
                      ),
                    )
                  }
                >
                  {node.requested.status === "已完成" ? "核对成果并完成" : "确认状态"}
                </Button>
                <Button
                  size="small"
                  onClick={() =>
                    run(() =>
                      controller.rejectRequest(input, task.id, node.id),
                    )
                  }
                >
                  退回
                </Button>
              </Space>
            )
          }
        />
      )}
      {node.feedback && <Alert type="warning" title="接手反馈" description={node.feedback} />}
      <section aria-label="当前节点进展与成果" style={{ display: 'flex', flexDirection: 'column', gap: 24, minWidth: 0 }}>
        {nodeStage === 'pending' ? pendingSection : nodeStage === 'done' ? doneSection : <>{progressSection}{resultsSection}</>}
      </section>
      {node.handoff && (
        <section style={{ borderTop: ux.line, paddingTop: 16 }}>
          <NodeWorkHeading>交接记录</NodeWorkHeading>
          <p style={{ ...ux.muted, margin: '4px 0 0' }}>{memberName(node.handoff.author, '交接人')} → {memberName(node.owner)}</p>
          <p style={ux.copy}>已交付：{node.handoff.delivered || '—'}<br />未决：{node.handoff.unresolved || '—'}<br />下一步：{node.handoff.next || '—'}</p>
        </section>
      )}
    </div>
    <aside aria-label="节点参考信息" style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0, padding: compact ? '16px' : '20px 24px 32px', background: 'var(--ui-color-surface)', borderLeft: nodeCompact ? undefined : '1px solid var(--ui-color-divider)', borderTop: nodeCompact ? '1px solid var(--ui-color-divider)' : undefined }}>
      {controller instanceof LiveExperienceController ? <LiveTemplateStandard key={`standard:${task.id}:${node.id}`} controller={controller} taskId={task.id} nodeId={node.id} render={requirementsCard} /> : requirementsCard()}
      {upstreamHandoffItems.length > 0 && (
        <section aria-label="上游交接" style={{ borderTop: ux.line, paddingTop: 16, minWidth: 0 }}>
          <div style={{ ...ux.row, justifyContent: 'space-between', gap: 8 }}>
            <h3 style={sidebarHeading}>上游交接</h3>
            {countLabel(upstreamHandoffItems.length)}
          </div>
          {divided(upstreamHandoffItems.slice(0, 3).map(renderUpstreamItem))}
          {upstreamHandoffItems.length > 3 && (
            <Collapse size="small" ghost styles={collapseStyles} items={[{
              key: 'more-upstream',
              label: `其余 ${upstreamHandoffItems.length - 3} 项`,
              children: <div style={{ borderTop: ux.line }}>{divided(upstreamHandoffItems.slice(3).map(renderUpstreamItem))}</div>,
            }]} />
          )}
        </section>
      )}
    </aside>
  </div>
  </div>;
  const detailLoading = previewLoading || (taskRead !== "error" && (waitingForTask || resolvingDefault || (!allowDirectOutsideFilter && listLoading)));
  const phase = task && node ? workspacePhase(task, node) : undefined;
  const primaryAction = task && node && phase && !readonly && !taskStopped
    ? workspacePrimary(phase, {
        assignee: node.owner === input.actor.id,
        decider: input.access === 'owner' || (canDecideNode(input, task, node) && node.requested?.author !== input.actor.id),
      })
    : undefined;
  const nodeWritable = !!node && !readonly && node.status !== '已完成' && node.status !== '不适用';
  const updatedAt = task ? lastActivity(task) : undefined;
  const taskView: "flow" | "detail" = state.tab === "task" || state.tab === "process" ? "detail" : "flow";
  const switchTab = (nextTab: string) => {
    if (nextTab === "requirements" || nextTab === "sessions") lastNodeTabRef.current = nextTab;
    controller.change((current) => {
      current.tab = nextTab;
    });
    if (controller instanceof LiveExperienceController && task && state.taskReads?.[task.id] === "ready") {
      void controller.poll(task.id).catch(cause => {
        if (!context.signal.aborted && controller.getSnapshot().selectedTask === task.id) {
          controller.change(s => { s.error = formatExperienceError(cause); });
        }
      });
    }
  };
  const workspace = (
    <div
      data-workspace-grid
      style={{
        display: "grid",
        gridTemplateColumns: `${showList && !compact ? (width < 1400 ? "270px " : "292px ") : ""}minmax(0,1fr)`,
        ...(splitWorkspace
          ? {
              gridTemplateRows: "minmax(0,1fr)",
              flex: "1 1 auto",
              minHeight: 0,
              overflow: "hidden",
            }
          : { flex: "1 0 auto" }),
        alignItems: "stretch",
      }}
    >
      {showList && !compact && taskList}
      <main
        ref={workspaceMainRef}
        style={{
          minWidth: 0,
          margin: 0,
          padding: 0,
          background: "var(--ui-color-surface)",
          ...(splitWorkspace
            ? { height: "100%", minHeight: 0, overflowY: "auto", overflowX: "hidden" }
            : { overflow: "hidden" }),
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", minHeight: "100%" }}>
        <div
          style={{
            position: "sticky",
            top: 0,
            zIndex: 4,
            display: "flex",
            flexDirection: "column",
            flexShrink: 0,
            gap: 8,
            padding: compact ? "12px 16px 10px" : "14px 24px 12px",
            borderBottom: ux.line,
            background: "var(--ui-color-surface)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", rowGap: 8, columnGap: 12, minWidth: 0 }}>
            <div style={{ ...ux.row, flexWrap: "nowrap", minWidth: 140, flex: "1 1 200px" }}>
              {!input.templateTrial && (!showList || compact) && (
                <Button
                  type="text"
                  size="small"
                  aria-label="展开任务列表"
                  onClick={() =>
                    compact ? setMobileList(true) : setShowList(true)
                  }
                >
                  <MenuUnfoldOutlined />
                </Button>
              )}
              <h2
                style={{
                  margin: 0,
                  fontSize: 20,
                  fontWeight: 600,
                  lineHeight: 1.35,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  minWidth: 0,
                }}
              >
                {task?.title || "任务协作"}
              </h2>
            </div>
            <Space size={8} wrap style={{ flexShrink: 0, maxWidth: "100%" }}>
              {task && (
                <div role="tablist" aria-label="任务视图" style={{ display: "inline-flex", alignItems: "center", gap: 2, padding: 2, borderRadius: 8, background: "var(--ui-color-fill)", border: ux.line }}>
                  {(
                    [
                      { key: "flow", label: "流程", target: lastNodeTabRef.current },
                      { key: "detail", label: "详情", target: "task" },
                    ] as const
                  ).map((item) => {
                    const selected = taskView === item.key;
                    return (
                      <Button
                        key={item.key}
                        role="tab"
                        aria-selected={selected}
                        size="small"
                        type="text"
                        onClick={() => switchTab(item.target)}
                        style={{
                          height: 26,
                          padding: "0 12px",
                          borderRadius: 6,
                          fontSize: 13,
                          fontWeight: selected ? 600 : 500,
                          color: selected ? "var(--ui-color-primary-deep)" : "var(--ui-color-text-secondary)",
                          background: selected ? "var(--ui-color-primary-soft)" : "transparent",
                          borderColor: selected ? "var(--ui-color-primary)" : "transparent",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <span>{item.label}</span>
                      </Button>
                    );
                  })}
                </div>
              )}
              {task && (
                <Dropdown
                  trigger={["click"]}
                  placement="bottomRight"
                  open={taskMenuOpen}
                  onOpenChange={setTaskMenuOpen}
                  menu={{
                    items: taskMenu,
                    onClick: ({ key }) => handleTaskMenu(key),
                  }}
                >
                  <Button size="small" type="text" aria-label="任务更多操作" title="任务更多操作">
                    <MoreOutlined />
                  </Button>
                </Dropdown>
              )}
            </Space>
          </div>
          {task && (
            <div style={{ ...ux.row, gap: 10, fontSize: 12, color: "var(--ui-color-muted)", minWidth: 0 }}>
              <TaskIdentifier task={task} details />
              {blueprintRegionAvailable && (task.primaryDomain || task.relatedDomains?.length || (!task.trial && blueprintDomains.length > 0)) && (
                <>
                  <span aria-hidden="true">·</span>
                  {!readonly && task.lifecycle === 'active' && !task.trial && controller instanceof LiveExperienceController && blueprintDomains.length > 0 ? (
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label="设置所属领域"
                      style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}
                      onClick={() => setDomainEditorOpen(true)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setDomainEditorOpen(true);
                        }
                      }}
                    >
                      {task.primaryDomain || task.relatedDomains?.length ? (
                        <TaskDomainBadges
                          compact
                          primaryDomain={task.primaryDomain}
                          relatedDomains={task.relatedDomains}
                          domainTitleMap={domainTitleMap}
                        />
                      ) : (
                        <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
                          {UNASSIGNED_DOMAIN_LABEL}
                        </Tag>
                      )}
                    </span>
                  ) : task.primaryDomain || task.relatedDomains?.length ? (
                    <TaskDomainBadges
                      compact
                      primaryDomain={task.primaryDomain}
                      relatedDomains={task.relatedDomains}
                      domainTitleMap={domainTitleMap}
                    />
                  ) : (
                    <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
                      {UNASSIGNED_DOMAIN_LABEL}
                    </Tag>
                  )}
                </>
              )}
              {task.owner && (
                <>
                  <span aria-hidden="true">·</span>
                  <Person id={task.owner} name={memberName(task.owner)} role="负责" size={20} {...personDetails(task.owner)} />
                </>
              )}
              {updatedAt !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <RelativeTime at={updatedAt} suffix="更新" />
                </>
              )}
            </div>
          )}
        </div>
        {state.listError ? null : detailLoading ? loadingStatus : task && node ? (
          <>
            {task.lifecycle !== "active" && (
              <Alert
                type="warning"
                title={`任务已取消，进展、分工与成果保留；不表示其他设备上的 Agent 已停止`}
                banner
                action={!readonly ? <Button size="small" onClick={() => open("reopen")}>重开任务</Button> : undefined}
              />
            )}
            {taskView === "flow" ? (
              <>
                {showGraph && (<div style={{ flexShrink: 0, position: 'relative' }}>{!flowClosed ? (
                  <>
                    <TaskGraph
                      members={input.members}
                      people={people}
                      task={task}
                      selected={node.id}
                      onSelect={(nodeId) => select(task.id, nodeId)}
                    />
                    <Tooltip title="收起任务流">
                      <Button
                        size="small"
                        type="text"
                        aria-label="收起任务流"
                        onClick={() => setFlowClosed(true)}
                        style={{ position: 'absolute', right: 10, top: 8, zIndex: 2, background: 'var(--ui-color-surface)', border: ux.line, borderRadius: 7 }}
                      >
                        <UpOutlined />
                      </Button>
                    </Tooltip>
                  </>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 16px', borderBottom: ux.line, background: 'var(--ui-color-surface-sunken)' }}>
                    <div ref={compactStepBarRef} aria-label="紧凑任务流步骤" style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto', flex: '1 1 auto', minWidth: 0 }}>
                      {stageGroups.map((group, stageIdx) => (
                        <div key={`stage:${stageIdx}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          {stageIdx > 0 && <span aria-hidden="true" style={{ color: 'var(--ui-color-disabled)', fontSize: 11 }}>→</span>}
                          <div style={group.length > 1 ? { display: 'inline-flex', alignItems: 'center', gap: 2, padding: '2px 5px', borderRadius: 999, border: '1px solid var(--ui-color-divider)', background: 'var(--ui-color-surface)' } : { display: 'inline-flex', alignItems: 'center' }}>
                            {group.length > 1 && <span title={`阶段 ${stageIdx + 1} 并行 ${group.length} 个节点`} style={{ fontSize: 10.5, color: 'var(--ui-color-faint)', padding: '0 4px' }}>并行</span>}
                            {group.map((step, itemIdx) => {
                              const currentStep = step.id === node.id;
                              const compactStep = stageGroups.length >= 4 && group.length > 1;
                              return <div key={step.id} ref={currentStep ? currentStepRef : undefined} style={{ display: 'inline-flex', alignItems: 'center' }}>
                                {itemIdx > 0 && <span aria-hidden="true" style={{ color: 'var(--ui-color-divider)', fontSize: 10, padding: '0 2px' }}>|</span>}
                                <Button title={step.title} size="small" type={currentStep ? 'default' : 'text'} onClick={() => select(task.id, step.id)} style={{ height: 24, padding: '0 8px', borderRadius: 999, fontSize: 12, fontWeight: currentStep ? 600 : 400, borderColor: currentStep ? 'var(--ui-color-primary)' : 'transparent', background: currentStep ? 'var(--ui-color-primary-soft)' : 'transparent', color: currentStep ? 'var(--ui-color-primary)' : step.status === '不适用' ? 'var(--ui-color-muted)' : 'var(--ui-color-text-secondary)' }}>
                                  <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: statusColor(step.status), marginRight: 4 }} />
                                  <span style={{ maxWidth: compactStep ? 104 : 168, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: step.status === '不适用' ? 'line-through' : undefined }}>{step.title}</span>
                                </Button>
                              </div>;
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                    <Tooltip title="展开任务流">
                      <Button
                        size="small"
                        type="text"
                        aria-label="展开任务流"
                        onClick={() => setFlowClosed(false)}
                        style={{ flexShrink: 0 }}
                      >
                        <DownOutlined />
                      </Button>
                    </Tooltip>
                  </div>
                )}</div>)}
                <div className="task-node-tabs" style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: compact ? '0 16px' : '0 28px', minHeight: 52, background: 'var(--ui-color-surface)', borderBottom: ux.line, flexWrap: 'wrap', flexShrink: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'stretch', gap: 22, minWidth: 0, alignSelf: 'stretch' }}>
                      <Typography.Text data-workspace-node-title ellipsis={{ tooltip: node.title }} style={{ alignSelf: 'center', fontSize: 15, fontWeight: 600, color: 'var(--ui-color-text)', maxWidth: compact ? 150 : 260 }}>
                        {node.title}
                      </Typography.Text>
                      <div role="tablist" aria-label="节点视图" style={{ display: 'flex', alignItems: 'stretch', gap: 18 }}>
                        {(
                          [
                            { key: 'requirements', label: '概览' },
                            { key: 'sessions', label: '会话' },
                          ] as const
                        ).map(item => {
                          const selected = activeNodeTab === item.key;
                          return (
                            <Button
                              key={item.key}
                              role="tab"
                              aria-selected={selected}
                              type="text"
                              onClick={() => switchTab(item.key)}
                              style={{
                                height: 'auto',
                                padding: '0 2px',
                                borderRadius: 0,
                                fontSize: 13,
                                fontWeight: selected ? 600 : 400,
                                color: selected ? 'var(--ui-color-text)' : 'var(--ui-color-muted)',
                                background: 'transparent',
                                boxShadow: selected ? 'inset 0 -2px 0 var(--ui-color-primary)' : 'none',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                              }}
                            >
                              <span>{item.label}</span>
                              {item.key === 'sessions' && sessionCountLabel && (
                                <span
                                  aria-hidden="true"
                                  data-session-count={sessionCountLabel}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    minWidth: 18,
                                    height: 18,
                                    padding: '0 6px',
                                    borderRadius: 999,
                                    fontSize: 11,
                                    fontWeight: 600,
                                    lineHeight: 1,
                                    fontVariantNumeric: 'tabular-nums',
                                    background: selected ? 'var(--ui-color-primary-soft)' : 'var(--ui-color-fill)',
                                    color: selected ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text-secondary)',
                                  }}
                                >
                                  {sessionCountLabel}
                                </span>
                              )}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flexShrink: 0, marginLeft: 'auto', padding: '10px 0', fontSize: 12.5, color: 'var(--ui-color-muted)' }}>
                      {renderNodeOwner(node, <Person id={node.owner} name={memberName(node.owner)} role="经办" size={20} {...personDetails(node.owner)} />)}
                      {node.round !== undefined && node.round > 1 && (
                        <span style={{ whiteSpace: 'nowrap' }}>第 {node.round} 轮</span>
                      )}
                      {phase && (
                        readonly
                          ? <Tooltip title="公开只读，不能修改节点状态"><PhaseBadge phase={phase} readonly /></Tooltip>
                          : renderNodeStatus(node, <PhaseBadge phase={phase} trailing={nodeStatusActions(input, task, node).length ? <DownOutlined style={{ fontSize: 9 }} /> : undefined} />)
                      )}
                      {(nodeWritable || primaryAction) && <span aria-hidden="true" style={{ width: 1, height: 16, background: 'var(--ui-color-border)', margin: '0 4px' }} />}
                      {nodeWritable && <Button size="small" onClick={() => open('progress')}>记录进展</Button>}
                      {nodeWritable && <Button size="small" type={primaryAction ? 'default' : 'primary'} onClick={() => open('submit')}>提交成果</Button>}
                      {primaryAction && (
                        <Button
                          type="primary"
                          size="small"
                          onClick={() => {
                            if (primaryAction.kind === 'review') {
                              setDialog({ dialog: 'complete', completionResultId: node.requested?.resultId });
                            } else if (context.preview) {
                              open('sessions');
                            } else {
                              setICodeScope({ id: --headerLaunch.current, scope: { kind: 'node', taskId: task.id, nodeId: node.id }, mode: 'default' });
                            }
                          }}
                        >
                          {primaryAction.label}
                        </Button>
                      )}
                    </div>
                  </div>
                  {activeNodeTab === 'requirements' ? (
                    nodeContent
                  ) : (
                    <div role="tabpanel" aria-label="会话" style={{ ...ux.stack, padding: compact ? '12px 16px' : '8px 28px 32px', background: 'var(--ui-color-surface)', flex: '1 1 auto' }}>
                      {sessionCards(readonly)}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div
                role="tabpanel"
                aria-label="详情"
                style={{
                  background: 'var(--ui-color-bg)',
                  flex: '1 1 auto',
                  padding: compact ? '16px 16px 36px' : '20px 24px 40px',
                }}
              >
                <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
                  {proposalCards}
                  <div style={{ display: 'grid', gridTemplateColumns: nodeCompact ? 'minmax(0,1fr)' : width < 1260 ? 'minmax(0,1fr) 296px' : 'minmax(0,1fr) clamp(320px, 27%, 420px)', gap: 20, alignItems: 'start', minWidth: 0 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
                  <section aria-label="任务背景与要求" style={{ ...ux.card, padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', paddingBottom: 12, borderBottom: '1px solid var(--ui-color-divider)' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, color: 'var(--ui-color-text)' }}>任务背景与要求</h3>
                        <Tag style={{ margin: 0, fontSize: 11, lineHeight: '18px', borderRadius: 999, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent', fontWeight: 600 }}>v{requirement!.version}</Tag>
                        {task.requirements.length > 1 && (
                          <Button
                            type="text"
                            size="small"
                            style={{ color: 'var(--ui-color-muted)', fontSize: 12, padding: '0 6px' }}
                            onClick={() => setReqHistoryOpen(reqHistoryOpen === task.id ? '' : task.id)}
                          >
                            历史版本 ({task.requirements.length}) {reqHistoryOpen === task.id ? '▴' : '▾'}
                          </Button>
                        )}
                      </div>
                      {readonly ? (
                        <Button size="small" type="text" onClick={() => open("requirements")}>查看要求</Button>
                      ) : (
                        <Button size="small" disabled={taskStopped} onClick={() => open("requirements")}>修改要求</Button>
                      )}
                    </div>
                    <div style={{ display: 'grid', gap: 0 }}>
                      <div style={{ padding: '4px 0 14px' }}>
                        <div style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '0.02em', color: 'var(--ui-color-muted)', marginBottom: 6 }}>目标</div>
                        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.7, color: 'var(--ui-color-text)', whiteSpace: 'pre-wrap' }}>{requirement!.goal}</p>
                      </div>
                      {requirement!.scope && (
                        <div style={{ padding: '14px 0', borderTop: '1px solid var(--ui-color-divider)' }}>
                          <div style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '0.02em', color: 'var(--ui-color-muted)', marginBottom: 6 }}>范围</div>
                          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7, color: 'var(--ui-color-text-secondary)', whiteSpace: 'pre-wrap' }}>{requirement!.scope}</p>
                        </div>
                      )}
                      <div style={{ padding: '14px 0 2px', borderTop: '1px solid var(--ui-color-divider)' }}>
                        <div style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '0.02em', color: 'var(--ui-color-muted)', marginBottom: 6 }}>完成标准</div>
                        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7, color: 'var(--ui-color-text-secondary)', whiteSpace: 'pre-wrap' }}>{requirement!.criteria}</p>
                      </div>
                    </div>
                    {task.requirements.length > 1 && reqHistoryOpen === task.id && (
                      <div style={{ padding: '12px 16px', borderRadius: 10, background: 'var(--ui-color-surface-sunken)', border: ux.line, display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {task.requirements
                          .slice()
                          .reverse()
                          .map((item, idx) => (
                            <div key={item.version} style={{ paddingTop: idx > 0 ? 10 : 0, borderTop: idx > 0 ? ux.line : undefined, display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                                <Space size={6}>
                                  <Tag style={{ margin: 0, borderRadius: 999 }}>v{item.version}</Tag>
                                  <strong style={{ fontSize: 13 }}>{item.goal}</strong>
                                </Space>
                                <small style={ux.muted}>
                                  {memberName(item.author, '提出者')} · <time dateTime={item.at} title={item.at}>{compactRecordTime(item.at)}</time>
                                </small>
                              </div>
                              <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ui-color-text-secondary)' }}>
                                范围：{item.scope || '—'} · 完成标准：{item.criteria}
                              </p>
                            </div>
                          ))}
                      </div>
                    )}
                  </section>

                  <section id="task-activity-feed" aria-label="团队协作动态" style={{ ...ux.card, padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', paddingBottom: 12, borderBottom: '1px solid var(--ui-color-divider)' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, color: 'var(--ui-color-text)' }}>协作动态</h3>
                        {historyItems.length > 0 && <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 20, height: 19, padding: '0 6px', borderRadius: 999, background: 'var(--ui-color-fill)', color: 'var(--ui-color-text-secondary)', fontSize: 11, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{historyItems.length}</span>}
                      </div>
                      {task.completedAt && <span style={{ ...ux.muted, fontSize: 12 }}>上次完成：<time dateTime={task.completedAt} title={task.completedAt}>{formatDateTime(task.completedAt)}</time></span>}
                    </div>
                    {records}
                  </section>
                  </div>

                  <aside style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
                  <section aria-label="任务属性" style={{ ...ux.card, padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
                    <h3 style={{ margin: 0, fontSize: 14, fontWeight: 650, color: 'var(--ui-color-text)', paddingBottom: 10, borderBottom: '1px solid var(--ui-color-divider)' }}>任务信息</h3>
                    <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ color: 'var(--ui-color-muted)' }}>状态</span>
                        <Status task={task} />
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ color: 'var(--ui-color-muted)' }}>负责人</span>
                        <Person id={task.owner} name={memberName(task.owner)} size={20} {...personDetails(task.owner)} />
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ color: 'var(--ui-color-muted)' }}>类型</span>
                        <span style={{ color: 'var(--ui-color-text)', fontWeight: 500 }}>{task.type}</span>
                      </div>
                      {task.deliveryDate && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <span style={{ color: 'var(--ui-color-muted)' }}>交付日期</span>
                          <span style={{ color: 'var(--ui-color-text)', fontVariantNumeric: 'tabular-nums' }}>{task.deliveryDate}</span>
                        </div>
                      )}
                      {(task.primaryDomain || Boolean(task.relatedDomains?.length)) && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <span style={{ color: 'var(--ui-color-muted)', flexShrink: 0 }}>领域</span>
                          <TaskDomainBadges compact primaryDomain={task.primaryDomain} relatedDomains={task.relatedDomains} domainTitleMap={domainTitleMap} />
                        </div>
                      )}
                      {updatedAt && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <span style={{ color: 'var(--ui-color-muted)' }}>最近更新</span>
                          <span style={{ color: 'var(--ui-color-text-secondary)', fontSize: 12.5 }}><RelativeTime at={updatedAt} /></span>
                        </div>
                      )}
                    </div>
                  </section>

                  <section aria-label="最新材料与关联" style={{ ...ux.card, padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 10, borderBottom: '1px solid var(--ui-color-divider)' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 650, color: 'var(--ui-color-text)' }}>最新材料</h3>
                        {groupedMaterials.length > 0 && <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 20, height: 19, padding: '0 6px', borderRadius: 999, background: 'var(--ui-color-fill)', color: 'var(--ui-color-text-secondary)', fontSize: 11, fontWeight: 600 }}>{groupedMaterials.length}</span>}
                      </div>
                      {!readonly && <Button size="small" icon={<PlusOutlined aria-hidden="true" />} onClick={() => open("material")}>添加材料</Button>}
                    </div>
                    <div>
                      {materialCards?.length ? materialCards : <div style={{ padding: '14px 12px', borderRadius: 8, background: 'var(--ui-color-surface-sunken)', textAlign: 'center', fontSize: 12.5, color: 'var(--ui-color-muted)' }}>暂无材料</div>}
                    </div>
                    {!context.preview && controller instanceof LiveExperienceController && (
                      <Region
                        context={context}
                        target="task.external-records"
                        optional
                        input={{
                          schema: 'task-external-records-v1',
                          requestIdentity: input.requestIdentity,
                          projectId: input.project.id,
                          teamId: input.project.teamId,
                          taskId: task.id,
                          readonly,
                          links: task.materials
                            .filter(material => material.kind === '链接' && Boolean(material.url))
                            .map(material => ({
                              materialId: material.id,
                              title: material.title,
                              url: material.url,
                              author: material.author,
                              at: material.at,
                              removable: removableMaterialIds.has(material.id),
                            })),
                        } satisfies TaskExternalRecordsInput}
                        onIntent={raw => {
                          const intent = raw as TaskExternalRecordsIntent;
                          if (!intent || readonly) return;
                          if (intent.type === 'task.materials.link' && Array.isArray(intent.items)) {
                            void run(async () => {
                              const existingUrls = new Set(
                                task.materials
                                  .filter(material => material.kind === '链接' && Boolean(material.url))
                                  .map(material => normalizeTaskMaterialLinkUrl(material.url))
                                  .filter((item): item is string => item !== null),
                              );
                              let added = 0;
                              for (const candidate of intent.items) {
                                const url = typeof candidate?.url === 'string' ? normalizeTaskMaterialLinkUrl(candidate.url) : null;
                                if (!url || existingUrls.has(url)) continue;
                                await controller.material(input, task.id, {
                                  title: sanitizeTaskMaterialTitle(typeof candidate?.title === 'string' ? candidate.title : '', url),
                                  kind: '链接',
                                  url,
                                });
                                existingUrls.add(url);
                                added++;
                              }
                              if (added > 0) setNotice(`已关联 ${added} 条外部记录`);
                            });
                            return;
                          }
                          if (intent.type === 'task.materials.unlink' && Array.isArray(intent.materialIds)) {
                            if (taskStopped || task.trial) return;
                            const idSet = new Set(intent.materialIds.filter((value): value is string => typeof value === 'string' && value.length > 0));
                            if (!idSet.size) return;
                            const targets = task.materials
                              .filter(material => material.kind === '链接' && idSet.has(material.id) && removableMaterialIds.has(material.id))
                              .map(material => ({ materialId: material.id, version: material.version ?? 1 }));
                            if (!targets.length) return;
                            void run(async () => {
                              const removed = await controller.removeMaterial(task.id, targets);
                              if (removed > 0) setNotice('已移除关联外部记录');
                            });
                          }
                        }}
                      />
                    )}
                    {(Boolean(task.relations?.length) || Boolean(task.related)) && (
                      <div style={{ marginTop: 10, paddingTop: 12, borderTop: '1px solid var(--ui-color-divider)', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ui-color-text)' }}>关联任务</span>
                        {task.relations?.map(relation => (
                          <div key={relation.taskId} style={{ display: 'flex', alignItems: 'center', gap: 4, width: '100%', minWidth: 0 }}>
                            <Button type="link" size="small" icon={<LinkOutlined />} title={relation.title} style={{ padding: 0, height: 'auto', fontSize: 13, minWidth: 0, justifyContent: 'flex-start' }} onClick={() => select(relation.taskId)}>
                              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{relation.title}</span>
                            </Button>
                            {!readonly && controller instanceof LiveExperienceController && (
                              <Button type="text" size="small" danger style={{ flex: 'none' }} onClick={() => { void run(() => controller.removeRelation(task.id, relation.taskId)); }}>
                                移除
                              </Button>
                            )}
                          </div>
                        ))}
                        {task.related && (
                          <Button type="link" size="small" icon={<LinkOutlined />} title={task.related} style={{ padding: 0, height: 'auto', fontSize: 13, maxWidth: '100%' }} onClick={() => select(task.related!)}>
                            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.related}</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </section>
                  </aside>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : state.live && !!effectiveTaskId && taskRead !== "ready" ? null : allowDirectOutsideFilter && (input.taskId || input.nodeId) ? (
          <Alert
            type="error"
            title="链接对应的任务或节点不存在"
            action={
              <Button
                onClick={() => {
                  context.emitIntent?.({
                    type: "experience.navigate",
                    page: "tasks",
                  });
                }}
              >
                返回任务列表
              </Button>
            }
            style={{ margin: 24 }}
          />
        ) : (
          empty
        )}
        </div>
      </main>
    </div>
  );
  const overviewRefreshKey = useMemo(() => {
    const digest = state.tasks
      .slice(0, 50)
      .map(t => `${t.id}:${t.revision ?? 0}:${t.serverStatus ?? ''}:${t.lifecycle ?? ''}:${t.owner}:${t.deliveryDate ?? ''}:${t.updatedAt ?? ''}`)
      .join('|');
    return `${state.tasks.length}:${state.listError ? 1 : 0}:${digest}`;
  }, [state.tasks, state.listError]);
  const activeTaskFilterRequest = input.taskFilterRequest
    && input.taskFilterRequest.projectId === input.project.id
    && input.taskFilterRequest.id !== consumedFilterRequestId
    ? input.taskFilterRequest
    : undefined;
  const overview = (
    <ProjectOverviewPage
      context={context}
      input={input}
      isLive={controller instanceof LiveExperienceController}
      refreshKey={overviewRefreshKey}
      previewTasks={visibleTasks}
      createActions={createActions}
      onSelectTask={select}
    />
  );
  const normalizeAlertMessage = (message?: string) => (message ?? "").replace(/（诊断 ID：[a-f0-9]{32}）$/, "");
  const listAlert = state.listError && controller instanceof LiveExperienceController ? state.listError : "";
  const detailAlert = state.error ?? "";
  const sameListAndDetailAlert = Boolean(listAlert && detailAlert && normalizeAlertMessage(listAlert) === normalizeAlertMessage(detailAlert));
  const retryDetail = () => {
    if (!(controller instanceof LiveExperienceController)) return;
    const validTask = taskId && (providedInput.taskId || state.tasks.some(item => item.id === taskId));
    void run(async () => {
      if (validTask) await controller.select(taskId, input.nodeId);
      else { controller.change(s => { s.selectedTask = ''; s.error = undefined; }); await controller.list(); }
    });
  };
  const retryListAndDetail = () => {
    if (!(controller instanceof LiveExperienceController)) return;
    void run(async () => {
      await controller.list();
      const validTask = taskId && (providedInput.taskId || controller.getSnapshot().tasks.some(item => item.id === taskId));
      if (validTask) await controller.select(taskId, input.nodeId);
      else controller.change(s => { s.selectedTask = ''; s.error = undefined; });
    });
  };
  const showLocalError = Boolean(
    error
    && normalizeAlertMessage(error) !== normalizeAlertMessage(detailAlert)
    && normalizeAlertMessage(error) !== normalizeAlertMessage(listAlert),
  );
  return (
    <div ref={root} data-workspace-split={splitWorkspace ? "true" : undefined} style={splitWorkspace ? ux.splitRoot : ux.root}>
      {splitWorkspace && <style>{'[data-workspace-split="true"]>*:not([data-workspace-grid]){flex-shrink:0}'}</style>}
      {messageContextHolder}
      {sameListAndDetailAlert
        ? <Alert type="error" title={listAlert} action={<Button onClick={retryListAndDetail}>重新读取</Button>} />
        : <>
            {listAlert && <Alert type="error" title={listAlert} action={<Button onClick={() => { void run(() => controller instanceof LiveExperienceController ? controller.list() : undefined); }}>重新读取</Button>} />}
            {detailAlert && <Alert type="error" title={detailAlert} action={<Button onClick={retryDetail}>重新读取</Button>} />}
          </>}
      {state.pendingCreation && !state.busy && controller instanceof LiveExperienceController && <Alert type="warning" title="创建请求已保留，可继续核对并补办来源关联" action={<Button onClick={() => { void run(async () => { const taskId = await controller.completeCreation(); select(taskId); }); }}>继续原创建请求</Button>} />}
      {state.pendingOperation && controller instanceof LiveExperienceController && <Button onClick={() => { void run(() => controller.retryOriginal()); }}>重试原请求</Button>}
      {input.templateTrial && <Tag style={{ margin: 0, padding: '4px 12px', borderRadius: 0, borderInline: 0, borderTop: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'var(--ui-color-border)' }}>模板调试 · {task?.title || '试运行'}</Tag>}
      {input.templateTrial && input.taskId && state.taskReads?.[input.taskId] === "ready" && !task && <Alert type="error" title="指定记录不是模板试运行" />}
      {task?.taskAction && <Alert type="warning" title={`${memberName(task.taskAction.author, '申请人')} 请求${task.taskAction.kind === "cancel" ? "取消" : "重开"}任务`} action={taskManageable && controller instanceof LiveExperienceController ? <Space><Button onClick={() => { void run(() => controller.decideTaskAction(task.id, true)); }}>确认</Button><Button onClick={() => { void run(() => controller.decideTaskAction(task.id, false)); }}>退回</Button></Space> : undefined} />}
      {state.pendingOperation && <Alert type="warning" title="上次操作结果尚未确认，草稿已保留" action={<Button onClick={() => { if (controller instanceof LiveExperienceController) void run(() => controller.reconcile()); }}>核对原操作</Button>} />}
      {showLocalError && (
        <Alert
          type="error"
          title={error}
          closable
          onClose={() => setError("")}
          style={{ borderRadius: 0 }}
        />
      )}
      {readonly && (input.page !== 'workspace' || !task || !node) && <div style={{ padding: '8px 16px' }}><Tag icon={<LockOutlined />} style={{ margin: 0 }}>只读访问</Tag></div>}
      {trial && task?.trial && dialogState.dialog !== "workflow" && (
        <div style={{ ...ux.card, borderRadius: 0, ...ux.stack }}>
          <div style={{ ...ux.row, justifyContent: "space-between", flexWrap: "wrap" }}>
            <Space wrap><Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'var(--ui-color-ring)' }}>模板调试 · 预览</Tag><strong>{task.trial.input.basis}</strong><Status task={task} /></Space>
            <Space wrap>
              <Button disabled={readonly} onClick={() => open("sessions")}>用 Agent 处理</Button>
              <Button disabled={readonly} onClick={() => startRerun("all")}>从头再次试运行</Button>
              <Button disabled={readonly || !node} onClick={() => startRerun("node")}>从选中节点重跑</Button>
              <Button type="primary" disabled={input.access !== "owner"} onClick={() => {
                context.emitIntent?.({ type: "trial.adopt", trialId: task.trial!.input.trialId, workflow: structuredClone(task.workflow) });
                setNotice("已明确采纳调试结构为模板草稿；测试输入、成员、会话与成果留在本次试运行");
              }}>采纳调整为模板稿</Button>
            </Space>
          </div>
          <Collapse size="small" items={[{ key: "basis", label: "固定输入与运行依据", children: <div style={ux.stack}>
            <div>测试需求：{task.trial.input.requirement}</div>
            <div>输入材料：{task.trial.input.materials.join("；") || "未提供"}</div>
            <div>参与成员：{task.trial.input.participantIds.map((id) => memberName(id, '参与成员')).join("、")}</div>
            {task.trial.input.actor.id === input.actor.id && <div>创建时工作目录：{task.trial.input.localPath}</div>}
            <div>我的工作目录：{input.project.localPath || "未配置"}</div>
            {task.trial.input.restart && <div>重跑依据：{task.trial.input.restart.sourceTrialId} · {task.trial.input.restart.adoptedResults.length} 项已采用成果</div>}
          </div> }]} />
        </div>
      )}
      {dialogState.dialog === "workflow" ? null : context.preview && input.scene === "error" && !recovered ? (
        <div style={{ padding: 40 }}>
          <Alert
            type="error"
            title="任务加载失败"
            description="预览错误场景；当前任务与草稿保留。"
            action={<Button onClick={() => setRecovered(true)}>重试</Button>}
          />
        </div>
      ) : input.page === "overview" ? (
        <div style={{ display: "grid", flex: "1 0 auto", gridTemplateColumns: "minmax(0,1fr)" }}>{overview}</div>
      ) : input.page === "tasks" ? (
        <div style={{ display: "grid", flex: "1 0 auto", gridTemplateColumns: "minmax(0,1fr)" }}>
          <TaskManagementPanel
            context={context}
            input={input}
            controller={controller}
            state={state}
            visibleTasks={visibleTasks}
            readonly={readonly}
            listUnavailable={listUnavailable}
            memberName={memberName}
            select={select}
            createActions={createActions}
            taskPages={taskPages}
            empty={empty}
            loadingStatus={loadingStatus}
            search={search}
            onSearchChange={setSearch}
            blueprintEnabled={blueprintRegionAvailable}
            blueprintDomains={blueprintDomains}
            domainTitleMap={domainTitleMap}
            taskFilterRequest={activeTaskFilterRequest}
            onConsumeTaskFilterRequest={setConsumedFilterRequestId}
            notice={setNotice}
            onError={setError}
          />
        </div>
      ) : (
        workspace
      )}
      <Drawer
        title="项目任务"
        open={input.page === "workspace" && compact && mobileList}
        onClose={() => setMobileList(false)}
        size={310}
        destroyOnHidden
      >
        {taskList}
      </Drawer>
      <Modal title={rerun === "node" ? `从「${node?.title}」重跑` : "从头再次试运行"} open={!!rerun} onCancel={() => setRerun("")}
        okText="确认依据并创建新试运行" onOk={() => {
          setRerunError("");
          try {
            if (!task?.trial || !node || readonly) throw new Error("当前身份不能创建试运行");
            if (rerun === "node") controller.validateTrialRestart(task.id, node.id, adoptedInputs, adoptedResults);
            context.emitIntent?.({ type: "trial.rerun", trialId: task.trial.input.trialId,
              nodeId: rerun === "node" ? node.id : undefined, workflow: structuredClone(task.workflow),
              adoptedInputs, adoptedResults });
            setRerun("");
          } catch (cause) { setRerunError(failureMessage(cause)); }
        }}>
        <div style={{ ...ux.stack, paddingTop: 12 }}>
          <Alert type="info" title="创建独立记录，保留本次成果与失败；不控制其他设备的 Agent" />
          {rerunError && <Alert type="error" title={rerunError} />}
          {rerun === "node" ? <>
            <strong>明确采用已有输入</strong>
            <Checkbox.Group value={adoptedInputs} onChange={(values) => setAdoptedInputs(values as string[])} options={trialInputs.map((value) => ({ label: value, value }))} />
            <strong>明确采用前置节点成果</strong>
            {trialPrerequisites.length === 0 && <span style={ux.muted}>本节点没有硬依赖前置节点</span>}
            {trialPrerequisites.map((prior) => <div key={prior.id} style={ux.stack}>
              <strong>{prior.title}</strong>
              {prior.submissions.length ? <Select aria-label={`采用${prior.title}成果`} placeholder="选择本次采用的成果"
                value={adoptedResults.find((result) => result.nodeId === prior.id)?.resultId}
                options={prior.submissions.map((result) => ({ value: result.id, label: `${memberName(result.author, '提交者')} · ${result.text}` }))}
                onChange={(resultId) => setAdoptedResults((previous) => [...previous.filter((result) => result.nodeId !== prior.id), { nodeId: prior.id, resultId }])} />
              : <Alert type="warning" title="缺少可采用成果，不能跳过" action={<Button size="small" onClick={() => { select(task!.id, prior.id); setRerun(""); controller.change((state) => { state.tab = "requirements"; }); }}>定位并补齐</Button>} />}
            </div>)}
          </> : <p>从当前调试结构重新开始。新记录保留相同测试输入，所有节点重新执行。</p>}
        </div>
      </Modal>
      <ReadingDrawer detail={visibleReading} onClose={closeReading} />
      {!readonly && icodeScope && (() => {
        const targetScope = icodeScope.scope;
        const scopedTask = targetScope.kind === 'project' ? undefined : state.tasks.find(entry => entry.id === targetScope.taskId);
        const scopedNode = targetScope.kind === 'node' ? scopedTask?.nodes.find(entry => entry.id === targetScope.nodeId) : undefined;
        return <ScopedICode key={icodeScope.id} context={context} input={input} scope={targetScope} knownTarget={scopedTask ? { taskKey: scopedTask.id, taskTitle: scopedTask.title, nodeTitle: scopedNode?.title } : undefined} mode={icodeScope.mode} onOpened={handleSessionOpened} close={() => setICodeScope(undefined)} />;
      })()}
      <ExperienceDialogs
        context={context}
        input={input}
        controller={controller}
        state={state}
        task={dialogState.nodeTarget && dialogState.nodeTarget.taskId !== task?.id ? undefined : task}
        node={dialogState.nodeTarget ? task?.id === dialogState.nodeTarget.taskId ? task.nodes.find(entry => entry.id === dialogState.nodeTarget!.nodeId) : undefined : node}
        dialogState={dialogState}
        setDialog={setDialog}
        navigate={select}
        notice={setNotice}
        run={run}
        blueprintDomains={blueprintDomains}
        blueprintDomainsStatus={blueprintDomainsStatus}
        onRetryBlueprintDomains={blueprintRead.reload}
      />
      {task && controller instanceof LiveExperienceController && (
        <TaskDomainEditorModal
          open={domainEditorOpen}
          taskTitle={task.title}
          initialPrimaryDomain={task.primaryDomain}
          initialRelatedDomains={task.relatedDomains}
          domainOptions={blueprintDomains}
          saving={savingDomains}
          onCancel={() => setDomainEditorOpen(false)}
          onSave={({ primaryDomain, relatedDomains }) => {
            setSavingDomains(true);
            void run(async () => {
              try {
                await controller.updateTaskAttributes(task.id, { primaryDomain, relatedDomains }, task.revision);
                setDomainEditorOpen(false);
                setNotice('所属领域已更新');
              } finally {
                setSavingDomains(false);
              }
            });
          }}
        />
      )}
    </div>
  );
}
function ProjectExperienceRegion({ context: host }: { context: UiMountContext }) {
  const [initial] = useState(() => ({ context: host, input: host.regionInput }));
  const snapshot = useSyncExternalStore(host.inputs?.subscribe ?? (() => () => {}), host.inputs?.read ?? (() => initial));
  const context = useMemo(() => ({ ...host, ...snapshot.context, regionInput: snapshot.input }), [host, snapshot]);
  const raw = context.regionInput as { schema?: string } | undefined;
  const trial = raw?.schema === 'project-workflow-trial-v1' ? raw as WorkflowTrialInput : undefined;
  if (trial?.access === 'public') throw new Error('公开浏览不加载模板调试任务或会话');
  const input = trial ? projectExperienceInput({ ...trial, schema: 'project-experience-v1', page: 'workspace', project: trial.project }) : projectExperienceInput(context.regionInput);
  if (!context.preview) assertCurrentProjectInput(context, { projectId: input.project.id, teamId: input.project.teamId, requestIdentity: (context.regionInput as { requestIdentity?: unknown }).requestIdentity });
  if (trial && !context.preview) throw new Error('模板试运行需要正式试运行入口');
  if (trial) experienceController(input.project.id, input.scene === 'empty').ensureTrial(trial);
  const scope = JSON.stringify([context.preview, (context.regionInput as { requestIdentity?: unknown }).requestIdentity, input.project.id, input.actor.id, input.access, trial?.trialId]);
  return <ScopedExperience key={scope} context={context} input={input} trial={trial} />;
}
export function mountProjectExperience(
  container: HTMLElement,
  context: UiMountContext,
) {

  const raw = context.regionInput as { schema?: string } | undefined;
  const trial = raw?.schema === "project-workflow-trial-v1" ? raw as WorkflowTrialInput : undefined;
  if (trial?.access === "public") throw new Error("公开浏览不加载模板调试任务或会话");
  const input = trial ? projectExperienceInput({ ...trial, schema: "project-experience-v1", page: "workspace",
    project: trial.project }) : projectExperienceInput(context.regionInput);
  if (!context.preview) assertCurrentProjectInput(context, { projectId: input.project.id, teamId: input.project.teamId, requestIdentity: (context.regionInput as { requestIdentity?: unknown }).requestIdentity });
  if (trial && !context.preview) throw new Error("模板试运行需要正式试运行入口");
  if (trial) experienceController(input.project.id, input.scene === "empty").ensureTrial(trial);
  return mountReact(
    container,
    context,
    <ProjectExperienceRegion context={context} />,
    { surface: "inherit", stretch: true },
  );
}
