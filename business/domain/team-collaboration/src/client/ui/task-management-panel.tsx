// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { openContextMenu } from '@icode-teams/plugin-sdk/ui'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Button,
  Drawer,
  Dropdown,
  Empty,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  AppstoreOutlined,
  CalendarOutlined,
  ClearOutlined,
  ImportOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui';
import { Region } from '@icode-teams/plugin-sdk/ui/workspace';
import type {
  ProjectExperienceInput,
  TaskExternalImportCandidate,
  TaskExternalRecordsInput,
  TaskExternalRecordsIntent,
} from '@icode-teams/plugin-sdk/ui/workspace';
import type {
  TaskAttributesUpdateInput,
  TaskDeliveryDateState,
  TaskFacetsSummaryProvider,
  TaskListFilterInput,
  TaskPriority,
  TaskProjection,
  TaskSortBy,
} from '../../../contracts/task-kernel.js';
import { LiveExperienceController, formatExperienceError, type ProjectExperienceController } from './experience-live.js';
import { taskStatus, type ExperienceState, type PreviewTask } from './experience-model.js';
import { Person } from './experience-person.js';
import { ux } from './experience-style.js';
import { taskDisplayId } from './experience-task-identity.js';
import type { ColumnFilterOption } from './task-column-filter.js';
import {
  addDaysIso,
  buildTaskManagementColumns,
  DELIVERY_STATE_LABELS,
  localTodayIso,
  PRIORITY_META,
  STATUS_TO_SERVER,
  taskStateLabel,
  type TaskColumnFilterConfig,
} from './task-management-columns.js';
import { TaskDomainEditorModal, UNASSIGNED_DOMAIN_FILTER_KEY, UNASSIGNED_DOMAIN_LABEL, withOtherDomainOption, type BlueprintDomainOption } from './task-domain-ui.js';

export type TaskGroupBy = 'none' | 'priority' | 'deliveryDate' | 'status' | 'owner' | 'source';
export type TaskPreset = 'active' | 'mine' | 'triage' | 'done';

const GROUP_LABELS: Record<TaskGroupBy, string> = {
  none: '不分组',
  priority: '按优先级分组',
  deliveryDate: '按交付日期分组',
  status: '按状态分组',
  owner: '按负责人分组',
  source: '按来源分组',
};

const SORT_LABELS: Record<TaskSortBy, string> = {
  default: '默认排期',
  priority: '优先级',
  deliveryDate: '交付日期',
  updatedAt: '最近更新',
  createdAt: '创建时间',
  displayKey: '任务编号',
};

interface SeenOptionCatalog {
  types: Array<{ value: string; label: string }>;
  owners: string[];
  domains: string[];
  deliveryDates: string[];
}

const EMPTY_CATALOG: SeenOptionCatalog = {
  types: [],
  owners: [],
  domains: [],
  deliveryDates: [],
};

function mergeSeenCatalog(prev: SeenOptionCatalog, tasks: readonly PreviewTask[]): SeenOptionCatalog | null {
  let changed = false;
  const typeMap = new Map(prev.types.map(item => [item.value, item.label]));
  const ownerSet = new Set(prev.owners);
  const domainSet = new Set(prev.domains);
  const dateSet = new Set(prev.deliveryDates);

  for (const task of tasks) {
    const typeKey = task.typeKey ?? task.type;
    if (typeKey && !typeMap.has(typeKey)) {
      typeMap.set(typeKey, task.type);
      changed = true;
    }
    if (task.owner && !ownerSet.has(task.owner)) {
      ownerSet.add(task.owner);
      changed = true;
    }
    if (task.primaryDomain && !domainSet.has(task.primaryDomain)) {
      domainSet.add(task.primaryDomain);
      changed = true;
    }
    for (const key of task.relatedDomains ?? []) {
      if (key && !domainSet.has(key)) {
        domainSet.add(key);
        changed = true;
      }
    }
    if (task.deliveryDate && !dateSet.has(task.deliveryDate)) {
      dateSet.add(task.deliveryDate);
      changed = true;
    }
  }

  if (!changed) return null;
  return {
    types: [...typeMap.entries()].map(([value, label]) => ({ value, label })),
    owners: [...ownerSet],
    domains: [...domainSet],
    deliveryDates: [...dateSet].sort(),
  };
}

export interface TaskManagementPanelProps {
  context: UiMountContext;
  input: ProjectExperienceInput;
  controller: ProjectExperienceController;
  state: ExperienceState;
  visibleTasks: PreviewTask[];
  readonly: boolean;
  listUnavailable: boolean;
  memberName(id: string, role?: string): string;
  select(taskId: string, nodeId?: string): void;
  createActions: ReactNode;
  taskPages: ReactNode;
  empty: ReactNode;
  loadingStatus: ReactNode;
  search: string;
  onSearchChange(value: string): void;
  blueprintEnabled?: boolean;
  blueprintDomains?: readonly BlueprintDomainOption[];
  domainTitleMap?: Readonly<Record<string, string>>;
  taskFilterRequest?: ProjectExperienceInput['taskFilterRequest'];
  onConsumeTaskFilterRequest?: (requestId: number) => void;
  notice(text: string): void;
  onError(text: string): void;
}

export function TaskManagementPanel({
  context,
  input,
  controller,
  state,
  visibleTasks,
  readonly,
  listUnavailable,
  memberName,
  select,
  createActions,
  taskPages,
  empty,
  loadingStatus,
  search,
  onSearchChange,
  blueprintEnabled = true,
  blueprintDomains = [],
  domainTitleMap,
  taskFilterRequest,
  onConsumeTaskFilterRequest,
  notice,
  onError,
}: TaskManagementPanelProps) {
  const isLive = controller instanceof LiveExperienceController;
  const today = useMemo(() => localTodayIso(), []);
  const [sourceView, setSourceView] = useState<string>('all');
  const [preset, setPreset] = useState<TaskPreset>('active');
  const [priorities, setPriorities] = useState<Array<TaskPriority | 'none'>>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [ownerIds, setOwnerIds] = useState<string[]>([]);
  const [typeKeys, setTypeKeys] = useState<string[]>([]);
  const [domainKeys, setDomainKeys] = useState<string[]>([]);
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [deliveryDateState, setDeliveryDateState] = useState<TaskDeliveryDateState | undefined>();
  const [deliveryDateExact, setDeliveryDateExact] = useState<string | undefined>();
  const [sourceFacets, setSourceFacets] = useState<Array<{ key: string; value: string }>>([]);
  const [sortBy, setSortBy] = useState<TaskSortBy>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc' | undefined>();
  const [groupBy, setGroupBy] = useState<TaskGroupBy>('none');
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([]);
  const [savingTaskId, setSavingTaskId] = useState<string>('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchLabelsOpen, setBatchLabelsOpen] = useState(false);
  const [batchLabelsValue, setBatchLabelsValue] = useState<string[]>([]);
  const [importDrawerOpen, setImportDrawerOpen] = useState(false);
  const [labelEditorTask, setLabelEditorTask] = useState<PreviewTask | null>(null);
  const [labelEditorValue, setLabelEditorValue] = useState<string[]>([]);
  const [domainEditorTask, setDomainEditorTask] = useState<PreviewTask | null>(null);

  const [catalogProjectId, setCatalogProjectId] = useState(input.project.id);
  const [seenCatalog, setSeenCatalog] = useState<SeenOptionCatalog>(EMPTY_CATALOG);
  if (catalogProjectId !== input.project.id) {
    setCatalogProjectId(input.project.id);
    setSeenCatalog(EMPTY_CATALOG);
  } else {
    const merged = mergeSeenCatalog(seenCatalog, state.tasks);
    if (merged) setSeenCatalog(merged);
  }

  const incomingFilterRequest = onConsumeTaskFilterRequest ? taskFilterRequest : input.taskFilterRequest;
  const [appliedFilterRequestId, setAppliedFilterRequestId] = useState<number>(0);
  if (incomingFilterRequest && incomingFilterRequest.projectId === input.project.id && incomingFilterRequest.id !== appliedFilterRequestId) {
    const req = incomingFilterRequest;
    setAppliedFilterRequestId(req.id);
    const serverToStatus: Record<TaskProjection['status'], string> = {
      'not-started': '待开始',
      'in-progress': '进行中',
      completed: '已完成',
      cancelled: '已取消',
    };
    const nextStatuses = (req.filter.statuses ?? []).map(status => serverToStatus[status]).filter(Boolean);
    setSourceView('all');
    setPreset(req.filter.preset ?? (nextStatuses.length && nextStatuses.every(s => s === '已完成' || s === '已取消') ? 'done' : 'active'));
    setPriorities([]);
    setStatuses(nextStatuses);
    setOwnerIds(req.filter.ownerIds ? [...req.filter.ownerIds] : []);
    setTypeKeys([]);
    setDomainKeys(req.filter.domainKeys ? [...req.filter.domainKeys] : []);
    setSelectedLabels([]);
    setDeliveryDateState(req.filter.deliveryDateState);
    setDeliveryDateExact(undefined);
    setSourceFacets([]);
  }
  useEffect(() => {
    if (appliedFilterRequestId > 0) {
      onConsumeTaskFilterRequest?.(appliedFilterRequestId);
    }
  }, [appliedFilterRequestId, onConsumeTaskFilterRequest]);

  const providers = useMemo<TaskFacetsSummaryProvider[]>(() => {
    const map = new Map<string, TaskFacetsSummaryProvider>();
    for (const p of state.facetsSummary?.providers ?? []) {
      map.set(p.providerId, {
        ...p,
        columns: p.columns.map(col => ({ ...col, values: [...col.values] })),
      });
    }
    for (const task of state.tasks) {
      const src = task.externalSource;
      if (!src?.providerId) continue;
      if (!map.has(src.providerId)) {
        map.set(src.providerId, {
          providerId: src.providerId,
          providerName: src.providerName || src.providerId,
          count: 0,
          columns: [],
        });
      }
      const entry = map.get(src.providerId)!;
      if (!state.facetsSummary) entry.count++;
      for (const facet of src.facets ?? []) {
        let col = entry.columns.find(item => item.key === facet.key);
        if (!col) {
          col = { key: facet.key, label: facet.label, kind: facet.kind, filterable: facet.filterable !== false, showInList: facet.showInList !== false, values: [] };
          entry.columns.push(col);
        }
        const vals = Array.isArray(facet.value) ? facet.value : facet.value ? [facet.value] : [];
        for (const v of vals) {
          if (!col.values.includes(v) && col.values.length < 50) col.values.push(v);
        }
      }
    }
    return [...map.values()];
  }, [state.facetsSummary, state.tasks]);

  const allLabels = useMemo(() => {
    const set = new Set<string>(state.facetsSummary?.labels ?? []);
    for (const task of state.tasks) {
      for (const label of task.labels ?? []) set.add(label);
    }
    for (const label of selectedLabels) set.add(label);
    return [...set].sort();
  }, [state.facetsSummary, state.tasks, selectedLabels]);

  const activeProvider = useMemo(
    () => (sourceView === 'all' ? undefined : providers.find(p => p.providerId === sourceView)),
    [sourceView, providers],
  );

  const typeOptions = useMemo<ColumnFilterOption[]>(() => {
    const map = new Map<string, string>();
    for (const item of state.configurationTypes ?? []) map.set(item.id, item.name);
    for (const item of seenCatalog.types) {
      if (!map.has(item.value)) map.set(item.value, item.label);
    }
    for (const task of state.tasks) map.set(task.typeKey ?? task.type, task.type);
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [state.configurationTypes, seenCatalog.types, state.tasks]);

  const ownerOptions = useMemo<ColumnFilterOption[]>(() => {
    const map = new Map<string, ColumnFilterOption>();
    map.set('unassigned', { value: 'unassigned', label: '待分派', searchText: 'unassigned 待分派' });
    for (const member of input.members) {
      map.set(member.id, {
        value: member.id,
        label: member.name,
        searchText: `${member.name} ${member.id}`,
        render: <Person id={member.id} name={member.name} size={18} />,
      });
    }
    for (const id of [...seenCatalog.owners, ...ownerIds]) {
      if (id && id !== 'unassigned' && !map.has(id)) {
        const name = memberName(id);
        map.set(id, {
          value: id,
          label: name,
          searchText: `${name} ${id}`,
          render: <Person id={id} name={name} size={18} />,
        });
      }
    }
    return [...map.values()];
  }, [input.members, seenCatalog.owners, ownerIds, memberName]);

  const effectiveBlueprintDomains = useMemo(
    () => (blueprintEnabled ? blueprintDomains : []),
    [blueprintEnabled, blueprintDomains],
  );
  const hasBlueprintDomains = effectiveBlueprintDomains.length > 0;
  const domainOptions = useMemo<ColumnFilterOption[]>(() => {
    if (hasBlueprintDomains) {
      return [
        ...withOtherDomainOption(effectiveBlueprintDomains).map(domain => ({
          value: domain.key,
          label: domain.title,
          searchText: `${domain.title} ${domain.key}`,
        })),
        {
          value: UNASSIGNED_DOMAIN_FILTER_KEY,
          label: UNASSIGNED_DOMAIN_LABEL,
          searchText: `${UNASSIGNED_DOMAIN_LABEL} ${UNASSIGNED_DOMAIN_FILTER_KEY}`,
        },
      ];
    }
    if (!blueprintEnabled) return [];
    const keys = [...new Set([...seenCatalog.domains, ...domainKeys])];
    return keys.map(key => {
      const title = key === UNASSIGNED_DOMAIN_FILTER_KEY ? UNASSIGNED_DOMAIN_LABEL : (domainTitleMap?.[key] ?? key);
      return { value: key, label: title, searchText: `${title} ${key}` };
    });
  }, [blueprintEnabled, hasBlueprintDomains, effectiveBlueprintDomains, seenCatalog.domains, domainKeys, domainTitleMap]);

  const deliveryDateOptions = useMemo<ColumnFilterOption[]>(() => {
    const quick: ColumnFilterOption[] = (['overdue', 'today', 'this-week', 'unscheduled'] as const).map(stateKey => ({
      value: `state:${stateKey}`,
      label: DELIVERY_STATE_LABELS[stateKey],
      searchText: `${DELIVERY_STATE_LABELS[stateKey]} ${stateKey}`,
      group: 'quick',
    }));
    const dates = [...new Set([...seenCatalog.deliveryDates, ...(deliveryDateExact ? [deliveryDateExact] : [])])].sort();
    const concrete: ColumnFilterOption[] = dates.map(date => ({
      value: `date:${date}`,
      label: date,
      searchText: date,
      group: 'date',
    }));
    return [...quick, ...concrete];
  }, [seenCatalog.deliveryDates, deliveryDateExact]);

  const labelOptions = useMemo<ColumnFilterOption[]>(
    () => allLabels.map(label => ({ value: label, label })),
    [allLabels],
  );

  const deliveryDateFilter = deliveryDateState
    ? `state:${deliveryDateState}`
    : deliveryDateExact
      ? `date:${deliveryDateExact}`
      : undefined;

  const handleDeliveryDateFilterChange = useCallback((value: string | undefined) => {
    if (!value) {
      setDeliveryDateState(undefined);
      setDeliveryDateExact(undefined);
    } else if (value.startsWith('state:')) {
      setDeliveryDateState(value.slice('state:'.length) as TaskDeliveryDateState);
      setDeliveryDateExact(undefined);
    } else if (value.startsWith('date:')) {
      setDeliveryDateState(undefined);
      setDeliveryDateExact(value.slice('date:'.length));
    }
  }, []);

  const handleSortChange = useCallback((nextSortBy: TaskSortBy, nextSortDir?: 'asc' | 'desc') => {
    setSortBy(nextSortBy);
    setSortDir(nextSortBy === 'default' ? undefined : nextSortDir);
  }, []);

  const handleSourceFacetChange = useCallback((key: string, value: string | undefined) => {
    setSourceFacets(prev => [
      ...prev.filter(item => item.key !== key),
      ...(value ? [{ key, value }] : []),
    ]);
  }, []);

  const serverQuery = useMemo<TaskListFilterInput>(() => {
    const q: TaskListFilterInput = {};
    const trimmedSearch = search.trim().replace(/…+$/, '');
    if (trimmedSearch) q.query = trimmedSearch;
    if (priorities.length) q.priorities = priorities;
    if (statuses.length) {
      q.statuses = statuses.map(s => STATUS_TO_SERVER[s]).filter((v): v is TaskProjection['status'] => Boolean(v));
      q.includeSourceHistory = false;
    } else if (preset === 'done') {
      q.view = 'done';
    } else {
      q.view = 'active';
    }
    if (preset === 'mine') q.participantId = input.actor.id;
    if (preset === 'triage') q.triageOnly = true;
    if (ownerIds.length) q.ownerIds = ownerIds;
    if (typeKeys.length) q.typeKeys = typeKeys;
    if (blueprintEnabled && domainKeys.length) q.domainKeys = domainKeys;
    if (selectedLabels.length) q.labels = selectedLabels;
    if (deliveryDateState) {
      q.deliveryDateState = deliveryDateState;
      q.today = today;
    } else if (deliveryDateExact) {
      q.deliveryDateFrom = deliveryDateExact;
      q.deliveryDateTo = deliveryDateExact;
    }
    if (sourceView !== 'all') q.sourceProviderId = sourceView;
    if (sourceFacets.length) q.sourceFacets = sourceFacets;
    if (sortBy !== 'default') {
      q.sortBy = sortBy;
      if (sortDir) q.sortDir = sortDir;
    }
    return q;
  }, [search, priorities, statuses, preset, input.actor.id, ownerIds, typeKeys, blueprintEnabled, domainKeys, selectedLabels, deliveryDateState, deliveryDateExact, today, sourceView, sourceFacets, sortBy, sortDir]);

  useEffect(() => {
    if (!isLive) return;
    const timer = setTimeout(() => {
      void controller.setListQuery(serverQuery).catch(cause => onError(formatExperienceError(cause)));
    }, search.trim() ? 220 : 0);
    return () => clearTimeout(timer);
  }, [isLive, controller, serverQuery, search, onError]);

  const displayedTasks = useMemo(() => {
    if (isLive) return state.tasks.filter(t => !t.trial && t.purpose !== 'template-trial');
    let items = preset === 'done' && !statuses.length
      ? state.tasks.filter(t => !t.trial && t.purpose !== 'template-trial' && (t.sourceHistory || t.lifecycle === 'cancelled' || taskStatus(t) === '已完成'))
      : visibleTasks;
    if (!statuses.length && preset !== 'done') {
      items = items.filter(t => t.lifecycle === 'active' && taskStatus(t) !== '已完成');
    }
    if (sourceView !== 'all') items = items.filter(t => t.externalSource?.providerId === sourceView);
    if (preset === 'mine') items = items.filter(t => t.owner === input.actor.id || t.nodes.some(n => n.owner === input.actor.id));
    if (preset === 'triage') items = items.filter(t => t.lifecycle === 'active' && taskStatus(t) !== '已完成' && (!t.priority || !t.owner));
    if (search.trim()) {
      const term = search.trim().toLowerCase();
      items = items.filter(t => `${t.id} ${taskDisplayId(t)} ${t.title} ${t.externalSource?.externalKey ?? ''}`.toLowerCase().includes(term));
    }
    if (priorities.length) items = items.filter(t => priorities.includes(t.priority ?? 'none'));
    if (statuses.length) items = items.filter(t => statuses.includes(taskStateLabel(t)));
    if (ownerIds.length) items = items.filter(t => ownerIds.includes(t.owner || 'unassigned'));
    if (typeKeys.length) items = items.filter(t => typeKeys.includes(t.typeKey ?? t.type));
    if (blueprintEnabled && domainKeys.length) {
      const includeUnassigned = domainKeys.includes(UNASSIGNED_DOMAIN_FILTER_KEY);
      const concrete = domainKeys.filter(key => key !== UNASSIGNED_DOMAIN_FILTER_KEY);
      items = items.filter(t =>
        (includeUnassigned && !t.primaryDomain)
        || (Boolean(t.primaryDomain) && concrete.includes(t.primaryDomain!))
        || (t.relatedDomains ?? []).some(key => concrete.includes(key)),
      );
    }
    if (selectedLabels.length) items = items.filter(t => selectedLabels.some(l => (t.labels ?? []).includes(l)));
    if (deliveryDateState) {
      const weekEnd = addDaysIso(today, 6);
      items = items.filter(t => {
        if (deliveryDateState === 'unscheduled') return !t.deliveryDate;
        if (deliveryDateState === 'overdue') return Boolean(t.deliveryDate && t.deliveryDate < today && t.lifecycle === 'active' && taskStatus(t) !== '已完成');
        if (deliveryDateState === 'today') return t.deliveryDate === today;
        return Boolean(t.deliveryDate && t.deliveryDate >= today && t.deliveryDate <= weekEnd);
      });
    } else if (deliveryDateExact) {
      items = items.filter(t => t.deliveryDate === deliveryDateExact);
    }
    if (sourceFacets.length) {
      items = items.filter(t => sourceFacets.every(sf => {
        const f = t.externalSource?.facets.find(item => item.key === sf.key);
        if (!f) return false;
        return Array.isArray(f.value) ? f.value.some(v => v.toLowerCase() === sf.value.toLowerCase()) : f.value.toLowerCase() === sf.value.toLowerCase();
      }));
    }
    return items;
  }, [preset, state.tasks, visibleTasks, isLive, sourceView, input.actor.id, search, priorities, statuses, ownerIds, typeKeys, blueprintEnabled, domainKeys, selectedLabels, deliveryDateState, deliveryDateExact, today, sourceFacets]);

  const inlineUpdate = useCallback(async (task: PreviewTask, patch: TaskAttributesUpdateInput): Promise<boolean> => {
    if (!isLive || readonly) return false;
    setSavingTaskId(task.id);
    try {
      await controller.updateTaskAttributes(task.id, patch, task.revision);
      notice('任务属性已更新');
      return true;
    } catch (cause) {
      onError(formatExperienceError(cause));
      return false;
    } finally {
      setSavingTaskId('');
    }
  }, [isLive, readonly, controller, notice, onError]);

  const batchUpdate = useCallback(async (patch: TaskAttributesUpdateInput) => {
    if (!isLive || readonly || !selectedRowKeys.length) return;
    setBatchBusy(true);
    let updated = 0;
    const failures: string[] = [];
    for (const id of selectedRowKeys) {
      const target = displayedTasks.find(item => item.id === id);
      if (!target) continue;
      try {
        await controller.updateTaskAttributes(target.id, patch, target.revision);
        updated++;
      } catch (cause) {
        failures.push(`${target.title}：${formatExperienceError(cause)}`);
      }
    }
    setBatchBusy(false);
    setSelectedRowKeys([]);
    if (updated > 0) notice(`已更新 ${updated} 项任务`);
    if (failures.length) onError(`部分任务未更新：${failures.slice(0, 2).join('；')}`);
    void controller.list().catch(cause => onError(formatExperienceError(cause)));
  }, [isLive, readonly, selectedRowKeys, displayedTasks, controller, notice, onError]);

  const handleExternalImport = useCallback(async (items: TaskExternalImportCandidate[]) => {
    if (!isLive || readonly || !items.length) return;
    let created = 0;
    let existing = 0;
    try {
      for (const item of items) {
        const res = await controller.importExternalTask({
          title: item.title,
          externalSource: item.externalSource,
          ...(item.mappingHints ? { mappingHints: item.mappingHints } : {}),
        });
        if (res.effect === 'created') created++;
        else existing++;
      }
      notice(existing ? `已导入 ${created} 项新任务，${existing} 项已关联` : `已导入 ${created} 项外部单据为任务`);
      setImportDrawerOpen(false);
    } catch (cause) {
      onError(formatExperienceError(cause));
    }
  }, [isLive, readonly, controller, notice, onError]);

  const resetFilters = () => {
    onSearchChange('');
    setPriorities([]);
    setStatuses([]);
    setOwnerIds([]);
    setTypeKeys([]);
    setDomainKeys([]);
    setSelectedLabels([]);
    setDeliveryDateState(undefined);
    setDeliveryDateExact(undefined);
    setSourceFacets([]);
    setSortBy('default');
    setSortDir(undefined);
  };

  const activeChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; onClose(): void }> = [];
    if (search.trim()) {
      chips.push({
        key: 'search',
        label: `任务: ${search.trim()}`,
        onClose: () => onSearchChange(''),
      });
    }
    if (priorities.length) {
      chips.push({
        key: 'priority',
        label: `优先级: ${priorities.map(p => (p === 'none' ? '未分级' : PRIORITY_META[p].short)).join(', ')}`,
        onClose: () => setPriorities([]),
      });
    }
    if (statuses.length) {
      chips.push({ key: 'status', label: `状态: ${statuses.join(', ')}`, onClose: () => setStatuses([]) });
    }
    if (ownerIds.length) {
      chips.push({
        key: 'owner',
        label: `负责人: ${ownerIds.map(id => (id === 'unassigned' ? '待分派' : memberName(id))).join(', ')}`,
        onClose: () => setOwnerIds([]),
      });
    }
    if (typeKeys.length) {
      chips.push({
        key: 'type',
        label: `类型: ${typeKeys.map(k => typeOptions.find(o => o.value === k)?.label ?? k).join(', ')}`,
        onClose: () => setTypeKeys([]),
      });
    }
    if (blueprintEnabled && domainKeys.length) {
      chips.push({
        key: 'domain',
        label: `领域: ${domainKeys.map(k => k === UNASSIGNED_DOMAIN_FILTER_KEY ? UNASSIGNED_DOMAIN_LABEL : (domainTitleMap?.[k] ?? effectiveBlueprintDomains.find(d => d.key === k)?.title ?? k)).join(', ')}`,
        onClose: () => setDomainKeys([]),
      });
    }
    if (deliveryDateState) {
      chips.push({
        key: 'deliveryDate',
        label: `交付日期: ${DELIVERY_STATE_LABELS[deliveryDateState]}`,
        onClose: () => setDeliveryDateState(undefined),
      });
    } else if (deliveryDateExact) {
      chips.push({
        key: 'deliveryDate',
        label: `交付日期: ${deliveryDateExact}`,
        onClose: () => setDeliveryDateExact(undefined),
      });
    }
    if (selectedLabels.length) {
      chips.push({ key: 'labels', label: `标签: ${selectedLabels.join(', ')}`, onClose: () => setSelectedLabels([]) });
    }
    for (const sf of sourceFacets) {
      const colLabel = activeProvider?.columns.find(c => c.key === sf.key)?.label ?? sf.key;
      chips.push({
        key: `facet:${sf.key}:${sf.value}`,
        label: `${colLabel}: ${sf.value}`,
        onClose: () => setSourceFacets(prev => prev.filter(item => !(item.key === sf.key && item.value === sf.value))),
      });
    }
    if (sortBy !== 'default') {
      const dirText = sortBy === 'priority'
        ? (sortDir === 'asc' ? '低→高' : '高→低')
        : sortBy === 'deliveryDate'
          ? (sortDir === 'desc' ? '晚→早' : '早→晚')
          : '';
      chips.push({
        key: 'sort',
        label: `排序: ${SORT_LABELS[sortBy]}${dirText ? ` (${dirText})` : ''}`,
        onClose: () => {
          setSortBy('default');
          setSortDir(undefined);
        },
      });
    }
    return chips;
  }, [search, onSearchChange, priorities, statuses, ownerIds, typeKeys, blueprintEnabled, domainKeys, deliveryDateState, deliveryDateExact, selectedLabels, sourceFacets, sortBy, sortDir, memberName, typeOptions, activeProvider, domainTitleMap, effectiveBlueprintDomains]);

  const canInlineEdit = isLive && !readonly;
  const hasTaskDomains = useMemo(
    () => blueprintEnabled && (displayedTasks.some(t => Boolean(t.primaryDomain || t.relatedDomains?.length)) || seenCatalog.domains.length > 0 || domainKeys.length > 0),
    [blueprintEnabled, displayedTasks, seenCatalog.domains.length, domainKeys.length],
  );

  const columnFilters = useMemo<TaskColumnFilterConfig>(() => ({
    search,
    onSearchChange,
    priorities,
    onPrioritiesChange: setPriorities,
    statuses,
    onStatusesChange: setStatuses,
    ownerIds,
    onOwnerIdsChange: setOwnerIds,
    ownerOptions,
    typeKeys,
    onTypeKeysChange: setTypeKeys,
    typeOptions,
    domainKeys,
    onDomainKeysChange: setDomainKeys,
    domainOptions,
    selectedLabels,
    onSelectedLabelsChange: setSelectedLabels,
    labelOptions,
    deliveryDateFilter,
    onDeliveryDateFilterChange: handleDeliveryDateFilterChange,
    deliveryDateOptions,
    sourceFacets,
    onSourceFacetChange: handleSourceFacetChange,
    sortBy,
    sortDir,
    onSortChange: handleSortChange,
  }), [
    search,
    onSearchChange,
    priorities,
    statuses,
    ownerIds,
    ownerOptions,
    typeKeys,
    typeOptions,
    domainKeys,
    domainOptions,
    selectedLabels,
    labelOptions,
    deliveryDateFilter,
    handleDeliveryDateFilterChange,
    deliveryDateOptions,
    sourceFacets,
    handleSourceFacetChange,
    sortBy,
    sortDir,
    handleSortChange,
  ]);

  const editLabels = useCallback((task: PreviewTask) => {
    setLabelEditorTask(task);
    setLabelEditorValue(task.labels ?? []);
  }, []);

  const columns = useMemo(
    () => buildTaskManagementColumns({
      activeProvider,
      canInlineEdit,
      live: isLive,
      savingTaskId,
      today,
      hasBlueprintDomains,
      hasTaskDomains,
      domainTitleMap,
      columnFilters,
      memberName,
      select,
      onInlineUpdate: (task, patch) => { void inlineUpdate(task, patch); },
      onEditLabels: editLabels,
      onEditDomains: hasBlueprintDomains ? task => setDomainEditorTask(task) : undefined,
    }),
    [activeProvider, canInlineEdit, isLive, savingTaskId, today, hasBlueprintDomains, hasTaskDomains, domainTitleMap, columnFilters, memberName, select, inlineUpdate, editLabels],
  );

  const groupedSections = useMemo(() => {
    if (groupBy === 'none') return [{ key: 'all', title: '', items: displayedTasks }];
    const groups = new Map<string, { title: string; order: number; items: PreviewTask[] }>();
    const add = (key: string, title: string, order: number, task: PreviewTask) => {
      const existing = groups.get(key);
      if (existing) existing.items.push(task);
      else groups.set(key, { title, order, items: [task] });
    };
    for (const task of displayedTasks) {
      if (groupBy === 'priority') {
        const key = task.priority ?? 'none';
        const order = key === 'p0' ? 0 : key === 'p1' ? 1 : key === 'p2' ? 2 : key === 'p3' ? 3 : 9;
        add(key, key === 'none' ? '未分级' : PRIORITY_META[key as TaskPriority].label, order, task);
      } else if (groupBy === 'deliveryDate') {
        const key = task.deliveryDate ?? 'unscheduled';
        add(key, key === 'unscheduled' ? '未排期' : `交付日 ${key}`, key === 'unscheduled' ? 99999999 : Number(key.replace(/-/g, '')), task);
      } else if (groupBy === 'status') {
        const label = taskStateLabel(task);
        const order = label === '进行中' ? 0 : label === '待开始' ? 1 : label === '已完成' ? 2 : 3;
        add(label, label, order, task);
      } else if (groupBy === 'owner') {
        const key = task.owner || 'unassigned';
        add(key, key === 'unassigned' ? '待分派' : memberName(key), key === 'unassigned' ? 1 : 0, task);
      } else {
        const key = task.externalSource?.providerId ?? 'local';
        const title = task.externalSource?.providerName ?? 'Teams 本地任务';
        add(key, title, key === 'local' ? 1 : 0, task);
      }
    }
    return [...groups.entries()]
      .sort(([, a], [, b]) => a.order - b.order || a.title.localeCompare(b.title))
      .map(([key, g]) => ({ key, title: g.title, items: g.items }));
  }, [groupBy, displayedTasks, memberName]);

  const hasActiveFilter = Boolean(search.trim() || activeChips.length > 0 || preset !== 'active' || sourceView !== 'all');
  const awaitingQuery = isLive && !state.tasks.length && JSON.stringify(serverQuery) !== JSON.stringify(state.listQuery);
  const panelEmpty = state.listError
    ? <span />
    : awaitingQuery
      ? loadingStatus
      : (!state.loading && !listUnavailable && hasActiveFilter)
        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的任务" style={{ padding: '64px 12px' }} />
        : empty;

  const renderTable = (items: PreviewTask[]) => (
    <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', overflow: 'hidden' }}>
      <Table<PreviewTask>
        size="middle"
        rowKey="id"
        onRow={task => ({
          onContextMenu: event => {
            const editable = canInlineEdit && task.lifecycle === 'active';
            const params = new URLSearchParams({ project: input.project.id, tab: 'workspace', task: task.id });
            if (context.teamId) params.set('team', context.teamId);
            openContextMenu(event, [
              { key: 'open', iconName: 'open' as const, label: '查看任务详情', onClick: () => select(task.id) },
              ...(editable && taskStatus(task) !== '已完成' ? [{ key: 'labels', iconName: 'tags' as const, label: '编辑标签', onClick: () => editLabels(task) }] : []),
              ...(editable && hasBlueprintDomains ? [{ key: 'domains', iconName: 'edit' as const, label: '编辑领域', onClick: () => setDomainEditorTask(task) }] : []),
              ...(isLive ? [{ key: 'copy-link', label: '复制任务链接', copy: new URL('#projects?' + params, location.href).href }] : []),
            ]);
          },
        })}
        pagination={groupBy === 'none' ? { pageSize: 20, hideOnSinglePage: true } : false}
        dataSource={items}
        scroll={{ x: 'max-content' }}
        rowSelection={canInlineEdit ? {
          selectedRowKeys,
          onChange: keys => setSelectedRowKeys(keys.map(String)),
        } : undefined}
        columns={columns}
        locale={{ emptyText: panelEmpty }}
      />
    </div>
  );

  const existingSources = useMemo(
    () => state.tasks
      .filter(t => t.externalSource?.identityKey)
      .map(t => ({ identityKey: t.externalSource!.identityKey, taskId: t.id, title: t.title })),
    [state.tasks],
  );

  return (
    <div data-task-management-panel="true" data-task-preset={preset} style={{ padding: 'var(--ui-space-block) var(--ui-block-padding-x)', ...ux.stack, gap: 12 }}>
      <div style={{ ...ux.row, justifyContent: 'space-between', gap: 12 }}>
        <Space size={8} wrap>
          {providers.length > 0 && (
            <Segmented
              aria-label="任务来源视角"
              value={sourceView}
              options={[
                { value: 'all', label: '全部任务' },
                ...providers.map(p => ({ value: p.providerId, label: `${p.providerName} (${p.count})` })),
              ]}
              onChange={value => {
                setSourceView(String(value));
                setSourceFacets([]);
              }}
            />
          )}
          <Segmented<TaskPreset>
            aria-label="任务快捷视图"
            value={preset}
            options={[
              { value: 'active', label: '全部活跃' },
              { value: 'mine', label: '与我有关' },
              { value: 'triage', label: '待整理' },
              { value: 'done', label: '已完成 / 历史' },
            ]}
            onChange={setPreset}
          />
          <Input
            aria-label="快速搜索任务"
            prefix={<SearchOutlined style={{ color: 'var(--ui-color-placeholder)' }} />}
            allowClear
            placeholder="搜索标题或任务 ID"
            value={search}
            onChange={event => onSearchChange(event.target.value)}
            style={{ width: 210 }}
          />
        </Space>
        <Space wrap>
          <Dropdown
            trigger={['click']}
            menu={{
              selectable: true,
              selectedKeys: [groupBy],
              items: (Object.keys(GROUP_LABELS) as TaskGroupBy[]).map(key => ({
                key,
                label: GROUP_LABELS[key],
              })),
              onClick: ({ key }) => setGroupBy(key as TaskGroupBy),
            }}
          >
            <Tooltip title="分组方式">
              <Button
                aria-label="任务分组"
                icon={<AppstoreOutlined />}
                style={groupBy !== 'none' ? {
                  color: 'var(--ui-color-primary-deep)',
                  borderColor: 'var(--ui-color-ring)',
                  background: 'var(--ui-color-primary-soft)',
                } : undefined}
              >
                {groupBy !== 'none' ? GROUP_LABELS[groupBy] : null}
              </Button>
            </Tooltip>
          </Dropdown>
          {isLive && !readonly && (
            <Button icon={<ImportOutlined />} disabled={listUnavailable} onClick={() => setImportDrawerOpen(true)}>
              导入外部单据
            </Button>
          )}
          {createActions}
        </Space>
      </div>

      {activeChips.length > 0 && (
        <div style={{ ...ux.row, gap: 6 }}>
          {activeChips.map(chip => (
            <Tag key={chip.key} closable onClose={chip.onClose} style={{ margin: 0 }}>
              {chip.label}
            </Tag>
          ))}
          <Button size="small" type="text" icon={<ClearOutlined />} onClick={resetFilters}>
            清空筛选
          </Button>
        </div>
      )}

      {canInlineEdit && selectedRowKeys.length > 0 && (
        <div
          style={{
            ...ux.row,
            justifyContent: 'space-between',
            padding: '8px 12px',
            borderRadius: 'var(--ui-radius)',
            border: '1px solid var(--ui-color-ring)',
            background: 'var(--ui-color-primary-soft)',
          }}
        >
          <span style={{ fontWeight: 500 }}>已选 {selectedRowKeys.length} 项任务</span>
          <Space size={8} wrap>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  ...(['p0', 'p1', 'p2', 'p3'] as const).map(p => ({ key: p, label: PRIORITY_META[p].label })),
                  { type: 'divider' as const },
                  { key: 'none', label: '清除优先级' },
                ],
                onClick: ({ key }) => void batchUpdate({ priority: key === 'none' ? null : (key as TaskPriority) }),
              }}
            >
              <Button size="small" loading={batchBusy}>批量设优先级</Button>
            </Dropdown>
            <Space size={4}>
              <CalendarOutlined style={{ color: 'var(--ui-color-muted)' }} />
              <input
                type="date"
                aria-label="批量设置交付日期"
                disabled={batchBusy}
                onChange={event => {
                  if (event.target.value) void batchUpdate({ deliveryDate: event.target.value });
                }}
                style={{
                  border: '1px solid var(--ui-color-border)',
                  borderRadius: 4,
                  background: 'var(--ui-color-surface)',
                  color: 'var(--ui-color-text)',
                  fontSize: 12,
                  padding: '2px 6px',
                }}
              />
            </Space>
            <Button size="small" loading={batchBusy} onClick={() => { setBatchLabelsValue([]); setBatchLabelsOpen(true); }}>
              批量设标签
            </Button>
            <Button size="small" type="text" onClick={() => setSelectedRowKeys([])}>取消选择</Button>
          </Space>
        </div>
      )}

      {groupBy === 'none' ? (
        renderTable(displayedTasks)
      ) : groupedSections.length === 0 ? (
        panelEmpty
      ) : (
        <div style={ux.stack}>
          {groupedSections.map(group => (
            <section key={group.key} style={{ ...ux.stack, gap: 6 }}>
              <div style={{ ...ux.row, justifyContent: 'space-between' }}>
                <Space size={6}>
                  <strong style={{ fontSize: 13 }}>{group.title}</strong>
                  <Tag style={{ margin: 0 }}>{group.items.length}</Tag>
                </Space>
              </div>
              {renderTable(group.items)}
            </section>
          ))}
        </div>
      )}

      {taskPages}

      <TaskDomainEditorModal
        open={Boolean(domainEditorTask)}
        taskTitle={domainEditorTask?.title}
        initialPrimaryDomain={domainEditorTask?.primaryDomain}
        initialRelatedDomains={domainEditorTask?.relatedDomains}
        domainOptions={effectiveBlueprintDomains}
        saving={Boolean(domainEditorTask && savingTaskId === domainEditorTask.id)}
        onCancel={() => setDomainEditorTask(null)}
        onSave={async ({ primaryDomain, relatedDomains }) => {
          if (!domainEditorTask) return;
          const target = state.tasks.find(item => item.id === domainEditorTask.id) ?? domainEditorTask;
          const ok = await inlineUpdate(target, { primaryDomain, relatedDomains });
          if (ok) setDomainEditorTask(current => (current?.id === target.id ? null : current));
        }}
      />

      <Modal
        title={labelEditorTask ? `编辑标签 · ${labelEditorTask.title}` : '编辑标签'}
        open={Boolean(labelEditorTask)}
        confirmLoading={Boolean(labelEditorTask && savingTaskId === labelEditorTask.id)}
        onCancel={() => setLabelEditorTask(null)}
        onOk={async () => {
          if (!labelEditorTask) return;
          const cleaned = [...new Set(labelEditorValue.map(v => v.trim()).filter(Boolean))].slice(0, 20);
          const target = state.tasks.find(item => item.id === labelEditorTask.id) ?? labelEditorTask;
          const ok = await inlineUpdate(target, { labels: cleaned });
          if (ok) setLabelEditorTask(current => (current?.id === target.id ? null : current));
        }}
      >
        <Select
          mode="tags"
          style={{ width: '100%', marginTop: 12 }}
          placeholder="输入或选择标签"
          value={labelEditorValue}
          options={allLabels.map(l => ({ value: l, label: l }))}
          onChange={setLabelEditorValue}
        />
      </Modal>

      <Modal
        title={`批量设置标签（${selectedRowKeys.length} 项任务）`}
        open={batchLabelsOpen}
        onCancel={() => setBatchLabelsOpen(false)}
        onOk={() => {
          const cleaned = [...new Set(batchLabelsValue.map(v => v.trim()).filter(Boolean))].slice(0, 20);
          setBatchLabelsOpen(false);
          void batchUpdate({ labels: cleaned });
        }}
      >
        <Select
          mode="tags"
          style={{ width: '100%', marginTop: 12 }}
          placeholder="输入或选择标签"
          value={batchLabelsValue}
          options={allLabels.map(l => ({ value: l, label: l }))}
          onChange={setBatchLabelsValue}
        />
      </Modal>

      <Drawer
        title="导入外部单据为任务"
        open={importDrawerOpen}
        onClose={() => setImportDrawerOpen(false)}
        size={820}
        styles={{ wrapper: { maxWidth: '100vw' } }}
        destroyOnHidden
      >
        {importDrawerOpen && (
          <Region
            context={context}
            target="task.external-records"
            optional
            input={{
              schema: 'task-external-records-v1',
              requestIdentity: input.requestIdentity,
              projectId: input.project.id,
              teamId: input.project.teamId,
              taskId: '',
              readonly,
              links: [],
              mode: 'project-import',
              existingSources,
            } satisfies TaskExternalRecordsInput}
            onIntent={rawIntent => {
              const intent = rawIntent as TaskExternalRecordsIntent;
              if (intent.type === 'task.external.import') {
                void handleExternalImport(intent.items);
              } else if (intent.type === 'task.external.open') {
                setImportDrawerOpen(false);
                select(intent.taskId);
              }
            }}
          />
        )}
      </Drawer>
    </div>
  );
}
