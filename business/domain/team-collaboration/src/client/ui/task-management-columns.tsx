// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '@icode-teams/plugin-sdk/ui'
import {
  Button,
  Dropdown,
  Popover,
  Progress,
  Space,
  type TableProps,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { CalendarOutlined, ExportOutlined, TagOutlined } from '@ant-design/icons';
import type {
  TaskAttributesUpdateInput,
  TaskDeliveryDateState,
  TaskFacetsSummaryProvider,
  TaskPriority,
  TaskProjection,
  TaskSortBy,
  TaskSourceFacet,
} from '../../../contracts/task-kernel.js';
import { taskStatus, taskSummary, type PreviewTask } from './experience-model.js';
import { Person } from './experience-person.js';
import { ux } from './experience-style.js';
import { compactTaskKey, TaskIdentifier } from './experience-task-identity.js';
import { phaseTone } from './experience-workspace-phase.js';
import { ExcelColumnHeader, type ColumnFilterOption } from './task-column-filter.js';
import { TaskDomainBadges, UNASSIGNED_DOMAIN_LABEL } from './task-domain-ui.js';

export const PRIORITY_META: Record<TaskPriority, { label: string; short: string; color: string; background: string }> = {
  p0: { label: 'P0 紧急', short: 'P0', color: 'var(--ui-color-danger)', background: 'var(--ui-color-danger-soft)' },
  p1: { label: 'P1 高', short: 'P1', color: 'var(--ui-color-warning)', background: 'var(--ui-color-warning-soft)' },
  p2: { label: 'P2 中', short: 'P2', color: 'var(--ui-color-info)', background: 'var(--ui-color-info-soft)' },
  p3: { label: 'P3 低', short: 'P3', color: 'var(--ui-color-text-secondary)', background: 'var(--ui-color-fill)' },
};

export const FACET_TONE: Record<NonNullable<TaskSourceFacet['tone']>, { color: string; background: string }> = {
  neutral: { color: 'var(--ui-color-text-secondary)', background: 'var(--ui-color-fill)' },
  info: { color: 'var(--ui-color-info)', background: 'var(--ui-color-info-soft)' },
  warning: { color: 'var(--ui-color-warning)', background: 'var(--ui-color-warning-soft)' },
  error: { color: 'var(--ui-color-danger)', background: 'var(--ui-color-danger-soft)' },
  success: { color: 'var(--ui-color-success)', background: 'var(--ui-color-success-soft)' },
};

export const STATUS_TO_SERVER: Record<string, TaskProjection['status']> = {
  待开始: 'not-started',
  进行中: 'in-progress',
  已完成: 'completed',
  已取消: 'cancelled',
};

export const DELIVERY_STATE_LABELS: Record<TaskDeliveryDateState, string> = {
  overdue: '已逾期',
  today: '今天到期',
  'this-week': '本周到期',
  unscheduled: '未排期',
};

export function localTodayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const next = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

export function taskStateLabel(task: PreviewTask): string {
  return task.lifecycle === 'cancelled' ? '已取消' : taskStatus(task);
}

export function PriorityTag({ priority }: { priority?: TaskPriority | null }) {
  if (!priority) {
    return (
      <Tag style={{ margin: 0, borderRadius: 6, fontSize: 11.5, lineHeight: '20px', padding: '0 7px', color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
        未分级
      </Tag>
    );
  }
  const meta = PRIORITY_META[priority];
  return (
    <Tag style={{ margin: 0, borderRadius: 6, fontSize: 11.5, lineHeight: '20px', padding: '0 7px', fontWeight: 650, color: meta.color, background: meta.background, borderColor: 'transparent' }}>
      {meta.short}
    </Tag>
  );
}

export function FacetValueView({ facet }: { facet?: TaskSourceFacet }) {
  if (!facet) return <Typography.Text type="secondary">—</Typography.Text>;
  const tone = facet.tone ? FACET_TONE[facet.tone] : undefined;
  if (Array.isArray(facet.value)) {
    if (!facet.value.length) return <Typography.Text type="secondary">—</Typography.Text>;
    return (
      <Space size={4} wrap>
        {facet.value.slice(0, 3).map(v => (
          <Tag key={v} style={{ margin: 0, ...(tone ? { color: tone.color, background: tone.background, borderColor: 'transparent' } : {}) }}>{v}</Tag>
        ))}
        {facet.value.length > 3 && <Tag style={{ margin: 0 }}>+{facet.value.length - 3}</Tag>}
      </Space>
    );
  }
  if (!facet.value) return <Typography.Text type="secondary">—</Typography.Text>;
  if (facet.kind === 'badge' || facet.kind === 'enum') {
    return (
      <Tag style={{ margin: 0, ...(tone ? { color: tone.color, background: tone.background, borderColor: 'transparent' } : {}) }}>
        {facet.value}
      </Tag>
    );
  }
  return <span style={{ fontSize: 12, color: tone?.color ?? 'var(--ui-color-text)' }}>{facet.value}</span>;
}

export interface TaskColumnFilterConfig {
  search: string;
  onSearchChange(value: string): void;
  priorities: Array<TaskPriority | 'none'>;
  onPrioritiesChange(values: Array<TaskPriority | 'none'>): void;
  statuses: string[];
  onStatusesChange(values: string[]): void;
  ownerIds: string[];
  onOwnerIdsChange(values: string[]): void;
  ownerOptions: readonly ColumnFilterOption[];
  typeKeys: string[];
  onTypeKeysChange(values: string[]): void;
  typeOptions: readonly ColumnFilterOption[];
  domainKeys: string[];
  onDomainKeysChange(values: string[]): void;
  domainOptions: readonly ColumnFilterOption[];
  selectedLabels: string[];
  onSelectedLabelsChange(values: string[]): void;
  labelOptions: readonly ColumnFilterOption[];
  deliveryDateFilter?: string;
  onDeliveryDateFilterChange(value: string | undefined): void;
  deliveryDateOptions: readonly ColumnFilterOption[];
  sourceFacets: Array<{ key: string; value: string }>;
  onSourceFacetChange(key: string, value: string | undefined): void;
  sortBy: TaskSortBy;
  sortDir?: 'asc' | 'desc';
  onSortChange(sortBy: TaskSortBy, sortDir?: 'asc' | 'desc'): void;
}

export interface TaskManagementColumnsOptions {
  activeProvider?: TaskFacetsSummaryProvider;
  canInlineEdit: boolean;
  live: boolean;
  savingTaskId: string;
  today: string;
  hasBlueprintDomains?: boolean;
  hasTaskDomains?: boolean;
  domainTitleMap?: Readonly<Record<string, string>>;
  columnFilters: TaskColumnFilterConfig;
  memberName(id: string, role?: string): string;
  select(taskId: string, nodeId?: string): void;
  onInlineUpdate(task: PreviewTask, patch: TaskAttributesUpdateInput): void;
  onEditLabels(task: PreviewTask): void;
  onEditDomains?(task: PreviewTask): void;
}

const PRIORITY_FILTER_OPTIONS: ColumnFilterOption[] = [
  { value: 'p0', label: 'P0 紧急', searchText: 'p0 紧急', render: <Space size={6}><PriorityTag priority="p0" /><span>紧急</span></Space> },
  { value: 'p1', label: 'P1 高', searchText: 'p1 高', render: <Space size={6}><PriorityTag priority="p1" /><span>高</span></Space> },
  { value: 'p2', label: 'P2 中', searchText: 'p2 中', render: <Space size={6}><PriorityTag priority="p2" /><span>中</span></Space> },
  { value: 'p3', label: 'P3 低', searchText: 'p3 低', render: <Space size={6}><PriorityTag priority="p3" /><span>低</span></Space> },
  { value: 'none', label: '未分级', searchText: 'none 未分级', render: <PriorityTag priority={null} /> },
];

const STATUS_FILTER_OPTIONS: ColumnFilterOption[] = ['待开始', '进行中', '已完成', '已取消'].map(label => {
  const tone = phaseTone[label as keyof typeof phaseTone] ?? phaseTone['待开始'];
  return {
    value: label,
    label,
    render: <Tag style={{ margin: 0, color: tone.color, background: tone.background, borderColor: 'transparent' }}>{label}</Tag>,
  };
});

export function buildTaskManagementColumns({
  activeProvider,
  canInlineEdit,
  live,
  savingTaskId,
  today,
  hasBlueprintDomains = false,
  hasTaskDomains = false,
  domainTitleMap,
  columnFilters,
  memberName,
  select,
  onInlineUpdate,
  onEditLabels,
  onEditDomains,
}: TaskManagementColumnsOptions): NonNullable<TableProps<PreviewTask>['columns']> {
  const statusBadge = (task: PreviewTask) => {
    const label = taskStateLabel(task);
    const tone = phaseTone[label as keyof typeof phaseTone] ?? phaseTone['待开始'];
    return (
      <Tag style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 5, borderRadius: 999, padding: '0 8px', fontSize: 11.5, lineHeight: '20px', fontWeight: 550, color: tone.color, background: tone.background, borderColor: 'transparent' }}>
        <span aria-hidden="true" style={{ width: 5, height: 5, borderRadius: '50%', background: tone.dot, flexShrink: 0 }} />
        {label}
      </Tag>
    );
  };

  const priorityHeader = (
    <ExcelColumnHeader
      title="优先级"
      mode="multiple"
      active={columnFilters.priorities.length > 0}
      activeSummary={columnFilters.priorities.length ? `已筛选：${columnFilters.priorities.map(p => (p === 'none' ? '未分级' : PRIORITY_META[p].short)).join('、')}` : undefined}
      sortDirection={columnFilters.sortBy === 'priority' ? (columnFilters.sortDir === 'asc' ? 'asc' : 'desc') : null}
      sortOptions={[
        {
          key: 'priority-desc',
          label: '优先级从高到低 (P0→P3)',
          icon: 'desc',
          active: columnFilters.sortBy === 'priority' && columnFilters.sortDir !== 'asc',
          onSelect: () => columnFilters.onSortChange(
            columnFilters.sortBy === 'priority' && columnFilters.sortDir !== 'asc' ? 'default' : 'priority',
            'desc',
          ),
        },
        {
          key: 'priority-asc',
          label: '优先级从低到高 (P3→P0)',
          icon: 'asc',
          active: columnFilters.sortBy === 'priority' && columnFilters.sortDir === 'asc',
          onSelect: () => columnFilters.onSortChange(
            columnFilters.sortBy === 'priority' && columnFilters.sortDir === 'asc' ? 'default' : 'priority',
            'asc',
          ),
        },
      ]}
      options={PRIORITY_FILTER_OPTIONS}
      selectedValues={columnFilters.priorities}
      onApply={values => columnFilters.onPrioritiesChange(values as Array<TaskPriority | 'none'>)}
    />
  );

  const taskHeader = (
    <ExcelColumnHeader
      title="任务"
      mode="search"
      active={Boolean(columnFilters.search.trim())}
      activeSummary={columnFilters.search.trim() ? `关键词：${columnFilters.search.trim()}` : undefined}
      sortDirection={columnFilters.sortBy === 'updatedAt' || columnFilters.sortBy === 'createdAt' ? 'desc' : null}
      sortOptions={[
        {
          key: 'default',
          label: '默认排期',
          icon: 'default',
          active: columnFilters.sortBy === 'default',
          onSelect: () => columnFilters.onSortChange('default'),
        },
        {
          key: 'updatedAt',
          label: '按最近更新',
          icon: 'desc',
          active: columnFilters.sortBy === 'updatedAt',
          onSelect: () => columnFilters.onSortChange(columnFilters.sortBy === 'updatedAt' ? 'default' : 'updatedAt', 'desc'),
        },
        {
          key: 'createdAt',
          label: '按创建时间',
          icon: 'desc',
          active: columnFilters.sortBy === 'createdAt',
          onSelect: () => columnFilters.onSortChange(columnFilters.sortBy === 'createdAt' ? 'default' : 'createdAt', 'desc'),
        },
      ]}
      searchValue={columnFilters.search}
      searchAriaLabel="搜索任务"
      searchPlaceholder="搜索标题、任务 ID 或外部单号"
      onSearchChange={columnFilters.onSearchChange}
    />
  );

  const typeHeader = (
    <ExcelColumnHeader
      title="类型"
      mode="multiple"
      active={columnFilters.typeKeys.length > 0}
      activeSummary={columnFilters.typeKeys.length ? `已筛选：${columnFilters.typeKeys.map(k => columnFilters.typeOptions.find(o => o.value === k)?.label ?? k).join('、')}` : undefined}
      options={columnFilters.typeOptions}
      selectedValues={columnFilters.typeKeys}
      onApply={columnFilters.onTypeKeysChange}
    />
  );

  const domainHeader = (
    <ExcelColumnHeader
      title="领域"
      mode="multiple"
      active={columnFilters.domainKeys.length > 0}
      activeSummary={columnFilters.domainKeys.length ? `已筛选：${columnFilters.domainKeys.map(k => columnFilters.domainOptions.find(o => o.value === k)?.label ?? k).join('、')}` : undefined}
      options={columnFilters.domainOptions}
      selectedValues={columnFilters.domainKeys}
      onApply={columnFilters.onDomainKeysChange}
    />
  );

  const ownerHeader = (
    <ExcelColumnHeader
      title="负责人"
      mode="multiple"
      active={columnFilters.ownerIds.length > 0}
      activeSummary={columnFilters.ownerIds.length ? `已筛选：${columnFilters.ownerIds.map(id => (id === 'unassigned' ? '待分派' : memberName(id))).join('、')}` : undefined}
      options={columnFilters.ownerOptions}
      selectedValues={columnFilters.ownerIds}
      onApply={columnFilters.onOwnerIdsChange}
    />
  );

  const statusHeader = (
    <ExcelColumnHeader
      title="状态"
      mode="multiple"
      active={columnFilters.statuses.length > 0}
      activeSummary={columnFilters.statuses.length ? `已筛选：${columnFilters.statuses.join('、')}` : undefined}
      options={STATUS_FILTER_OPTIONS}
      selectedValues={columnFilters.statuses}
      onApply={columnFilters.onStatusesChange}
    />
  );

  const deliveryDateHeader = (
    <ExcelColumnHeader
      title="交付日期"
      mode="single"
      active={Boolean(columnFilters.deliveryDateFilter)}
      activeSummary={columnFilters.deliveryDateFilter ? `已筛选：${columnFilters.deliveryDateOptions.find(o => o.value === columnFilters.deliveryDateFilter)?.label ?? columnFilters.deliveryDateFilter}` : undefined}
      sortDirection={columnFilters.sortBy === 'deliveryDate' ? (columnFilters.sortDir === 'desc' ? 'desc' : 'asc') : null}
      sortOptions={[
        {
          key: 'deliveryDate-asc',
          label: '交付日期从早到晚',
          icon: 'asc',
          active: columnFilters.sortBy === 'deliveryDate' && columnFilters.sortDir !== 'desc',
          onSelect: () => columnFilters.onSortChange(
            columnFilters.sortBy === 'deliveryDate' && columnFilters.sortDir !== 'desc' ? 'default' : 'deliveryDate',
            'asc',
          ),
        },
        {
          key: 'deliveryDate-desc',
          label: '交付日期从晚到早',
          icon: 'desc',
          active: columnFilters.sortBy === 'deliveryDate' && columnFilters.sortDir === 'desc',
          onSelect: () => columnFilters.onSortChange(
            columnFilters.sortBy === 'deliveryDate' && columnFilters.sortDir === 'desc' ? 'default' : 'deliveryDate',
            'desc',
          ),
        },
      ]}
      options={columnFilters.deliveryDateOptions}
      selectedValue={columnFilters.deliveryDateFilter}
      onApply={columnFilters.onDeliveryDateFilterChange}
    />
  );

  const labelsHeader = (
    <ExcelColumnHeader
      title="标签"
      mode="multiple"
      active={columnFilters.selectedLabels.length > 0}
      activeSummary={columnFilters.selectedLabels.length ? `已筛选：${columnFilters.selectedLabels.join('、')}` : undefined}
      options={columnFilters.labelOptions}
      selectedValues={columnFilters.selectedLabels}
      onApply={columnFilters.onSelectedLabelsChange}
      emptyText="暂无标签"
    />
  );

  const priorityColumn = (width = 74): NonNullable<TableProps<PreviewTask>['columns']>[number] => ({
    title: priorityHeader,
    key: 'priority',
    width,
    render: (_, task) => {
      const editable = canInlineEdit && task.lifecycle === 'active' && taskStatus(task) !== '已完成';
      if (!editable) return <PriorityTag priority={task.priority} />;
      return (
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              ...(['p0', 'p1', 'p2', 'p3'] as const).map(p => ({ key: p, label: PRIORITY_META[p].label })),
              { type: 'divider' as const },
              { key: 'none', label: '清除优先级' },
            ],
            onClick: ({ key }) => {
              const next = key === 'none' ? null : (key as TaskPriority);
              if (next !== (task.priority ?? null)) onInlineUpdate(task, { priority: next });
            },
          }}
        >
          <span style={{ cursor: 'pointer', opacity: savingTaskId === task.id ? 0.5 : 1 }} role="button" aria-label="设置优先级">
            <PriorityTag priority={task.priority} />
          </span>
        </Dropdown>
      );
    },
  });

  const deliveryDateColumn = (): NonNullable<TableProps<PreviewTask>['columns']>[number] => ({
    title: deliveryDateHeader,
    key: 'deliveryDate',
    width: 114,
    render: (_, task) => {
      const editable = canInlineEdit && task.lifecycle === 'active' && taskStatus(task) !== '已完成';
      const isOverdue = Boolean(task.deliveryDate && task.deliveryDate < today && task.lifecycle === 'active' && taskStatus(task) !== '已完成');
      const isToday = task.deliveryDate === today;
      const color = isOverdue ? 'var(--ui-color-danger)' : isToday ? 'var(--ui-color-warning)' : 'var(--ui-color-text)';
      if (!editable) {
        return task.deliveryDate
          ? <span style={{ fontVariantNumeric: 'tabular-nums', color, fontWeight: isOverdue || isToday ? 600 : 400 }}>{task.deliveryDate}</span>
          : <Typography.Text type="secondary">—</Typography.Text>;
      }
      return (
        <Popover
          trigger="click"
          placement="bottomLeft"
          content={
            <Space size={6}>
              <input
                type="date"
                aria-label="设置交付日期"
                value={task.deliveryDate ?? ''}
                disabled={savingTaskId === task.id}
                onChange={event => {
                  const next = event.target.value || null;
                  if (next !== (task.deliveryDate ?? null)) onInlineUpdate(task, { deliveryDate: next });
                }}
                style={{
                  border: '1px solid var(--ui-color-border)',
                  borderRadius: 6,
                  background: 'var(--ui-color-surface)',
                  color: 'var(--ui-color-text)',
                  fontSize: 12.5,
                  padding: '3px 8px',
                }}
              />
              {task.deliveryDate && (
                <Button size="small" type="text" onClick={() => onInlineUpdate(task, { deliveryDate: null })}>
                  清除
                </Button>
              )}
            </Space>
          }
        >
          <Button
            type="text"
            size="small"
            aria-label="设置交付日期"
            disabled={savingTaskId === task.id}
            icon={<CalendarOutlined style={{ fontSize: 12, color: task.deliveryDate ? color : 'var(--ui-color-faint)' }} />}
            style={{
              padding: '0 6px',
              height: 26,
              fontSize: 12.5,
              fontVariantNumeric: 'tabular-nums',
              color: task.deliveryDate ? color : 'var(--ui-color-muted)',
              fontWeight: isOverdue || isToday ? 600 : 400,
            }}
          >
            {task.deliveryDate || '设置日期'}
          </Button>
        </Popover>
      );
    },
  });

  const progressColumn = (width = 116): NonNullable<TableProps<PreviewTask>['columns']>[number] => ({
    title: '节点进展',
    key: 'progress',
    width,
    render: (_, task) => {
      const summary = taskSummary(task, live);
      const applicable = summary.activeRequiredNodeCount - summary.notApplicableRequiredNodeCount;
      return (
        <Progress
          size="small"
          percent={Math.round((summary.completedRequiredNodeCount / Math.max(1, applicable)) * 100)}
          format={() => (applicable ? `${summary.completedRequiredNodeCount}/${applicable}` : '无适用节点')}
          strokeColor="var(--ui-color-primary)"
        />
      );
    },
  });

  const domainColumn = (): NonNullable<TableProps<PreviewTask>['columns']>[number] => ({
    title: domainHeader,
    key: 'domain',
    width: 122,
    render: (_, task) => {
      const editable = canInlineEdit && hasBlueprintDomains && Boolean(onEditDomains) && task.lifecycle === 'active';
      const hasDomain = Boolean(task.primaryDomain || task.relatedDomains?.length);
      if (!editable) {
        if (!hasDomain && hasBlueprintDomains) {
          return (
            <Tag style={{ margin: 0, color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
              {UNASSIGNED_DOMAIN_LABEL}
            </Tag>
          );
        }
        return (
          <TaskDomainBadges
            primaryDomain={task.primaryDomain}
            relatedDomains={task.relatedDomains}
            domainTitleMap={domainTitleMap}
            placeholder="—"
          />
        );
      }
      return (
        <span
          role="button"
          tabIndex={0}
          aria-label="设置所属领域"
          style={{ cursor: 'pointer', opacity: savingTaskId === task.id ? 0.5 : 1, display: 'inline-flex', alignItems: 'center' }}
          onClick={event => {
            event.stopPropagation();
            onEditDomains?.(task);
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              onEditDomains?.(task);
            }
          }}
        >
          {hasDomain ? (
            <TaskDomainBadges
              primaryDomain={task.primaryDomain}
              relatedDomains={task.relatedDomains}
              domainTitleMap={domainTitleMap}
            />
          ) : (
            <Tag style={{ margin: 0, color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
              {UNASSIGNED_DOMAIN_LABEL}
            </Tag>
          )}
        </span>
      );
    },
  });

  const renderOwnerCell = (task: PreviewTask) => {
    const activeIds = (task.activeNodeOwnerIds?.length
      ? task.activeNodeOwnerIds
      : [...new Set(task.nodes.filter(n => n.status !== '已完成' && n.status !== '不适用' && n.owner).map(n => n.owner))]).filter(Boolean);
    const primaryId = activeIds[0] || task.owner;
    const extraCount = activeIds.length > 1 ? activeIds.length - 1 : 0;
    const differsFromTaskOwner = Boolean(activeIds.length && task.owner && !activeIds.includes(task.owner));
    const tooltipLines: string[] = [];
    if (activeIds.length) tooltipLines.push(`当前节点负责人：${activeIds.map(id => memberName(id)).join('、')}`);
    if (task.owner) tooltipLines.push(`任务归属人：${memberName(task.owner)}`);
    const content = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          <Person id={primaryId} name={memberName(primaryId)} size={20} />
          {extraCount > 0 && <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 4px' }}>+{extraCount}</Tag>}
        </span>
        {differsFromTaskOwner && (
          <span style={{ fontSize: 11, color: 'var(--ui-color-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            归属：{memberName(task.owner)}
          </span>
        )}
      </div>
    );
    return tooltipLines.length > 1 ? <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tooltipLines.join('\n')}</span>}>{content}</Tooltip> : content;
  };

  if (activeProvider) {
    const dynamicCols = activeProvider.columns.filter(col => col.showInList).slice(0, 4);
    return [
      {
        title: '外部单号',
        key: 'externalKey',
        width: 176,
        render: (_, task) => task.externalSource ? (
          <Space size={4} style={{ whiteSpace: 'nowrap' }}>
            <Typography.Text code style={{ margin: 0, whiteSpace: 'nowrap' }}>{task.externalSource.externalKey}</Typography.Text>
            {task.externalSource.url && (
              <Tooltip title="在源平台打开">
                <a href={task.externalSource.url} target="_blank" rel="noopener noreferrer" aria-label={`打开 ${task.externalSource.externalKey}`}>
                  <ExportOutlined style={{ fontSize: 12 }} />
                </a>
              </Tooltip>
            )}
          </Space>
        ) : '—',
      },
      {
        title: taskHeader,
        key: 'title',
        width: 280,
        render: (_, task) => (
          <Button type="link" style={{ padding: 0, height: 'auto', textAlign: 'left', whiteSpace: 'normal' }} onClick={() => select(task.id)}>
            <div>
              <strong ref={textCopy([{ label: '复制标题', copy: task.title }])} style={{ color: 'var(--ui-color-text)', fontWeight: 600 }}>{task.title}</strong>
              <div style={{ ...ux.muted, fontSize: 12, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <TaskIdentifier task={task} />
                {(task.primaryDomain || task.relatedDomains?.length) ? (
                  <TaskDomainBadges
                    compact
                    primaryDomain={task.primaryDomain}
                    relatedDomains={task.relatedDomains}
                    domainTitleMap={domainTitleMap}
                  />
                ) : hasBlueprintDomains ? (
                  <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', color: 'var(--ui-color-muted)', background: 'var(--ui-color-fill)', borderColor: 'transparent' }}>
                    {UNASSIGNED_DOMAIN_LABEL}
                  </Tag>
                ) : null}
              </div>
            </div>
          </Button>
        ),
      },
      ...dynamicCols.map(col => {
        const selectedFacet = columnFilters.sourceFacets.find(item => item.key === col.key)?.value;
        return {
          title: col.filterable ? (
            <ExcelColumnHeader
              title={col.label}
              mode="single"
              active={Boolean(selectedFacet)}
              activeSummary={selectedFacet ? `已筛选：${selectedFacet}` : undefined}
              options={col.values.map(value => ({ value, label: value }))}
              selectedValue={selectedFacet}
              onApply={value => columnFilters.onSourceFacetChange(col.key, value)}
            />
          ) : col.label,
          key: `sourceFacet:${col.key}`,
          width: col.kind === 'tags' ? 148 : 108,
          render: (_: unknown, task: PreviewTask) => (
            <FacetValueView facet={task.externalSource?.facets.find(item => item.key === col.key)} />
          ),
        };
      }),
      {
        title: '外部状态',
        key: 'externalState',
        width: 88,
        render: (_, task) => {
          const stateText = task.externalSource?.externalState;
          if (!stateText) return <Typography.Text type="secondary">—</Typography.Text>;
          const tone = task.externalSource?.externalStateTone ? FACET_TONE[task.externalSource.externalStateTone] : undefined;
          return <Tag style={{ margin: 0, ...(tone ? { color: tone.color, background: tone.background, borderColor: 'transparent' } : {}) }}>{stateText}</Tag>;
        },
      },
      priorityColumn(92),
      { title: statusHeader, key: 'status', width: 92, render: (_, task) => statusBadge(task) },
      progressColumn(132),
      { title: ownerHeader, dataIndex: 'owner', width: 136, render: (_: string, task: PreviewTask) => renderOwnerCell(task) },
      deliveryDateColumn(),
      { title: '成果', key: 'result', width: 64, render: (_, task) => taskSummary(task, live).resultCount },
    ];
  }

  return [
    priorityColumn(),
    {
      title: taskHeader,
      key: 'title',
      render: (_, task) => (
        <Button type="link" style={{ padding: 0, height: 'auto', textAlign: 'left', whiteSpace: 'normal' }} onClick={() => select(task.id)}>
          <div>
            <strong ref={textCopy([{ label: '复制标题', copy: task.title }])} style={{ color: 'var(--ui-color-text)', fontWeight: 600 }}>{task.title}</strong>
            <div style={{ ...ux.muted, fontSize: 12, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <TaskIdentifier task={task} />
              {task.externalSource && (
                <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px' }}>
                  {task.externalSource.providerName} {task.externalSource.externalKey}
                </Tag>
              )}
              {task.related && <span ref={textCopy([{ label: '复制关联任务 ID', copy: task.related }], { preview: true })}>· 关联 {compactTaskKey(task.related)}</span>}
            </div>
          </div>
        </Button>
      ),
    },
    { title: typeHeader, dataIndex: 'type', width: 86 },
    ...(hasBlueprintDomains || hasTaskDomains ? [domainColumn()] : []),
    { title: ownerHeader, dataIndex: 'owner', width: 118, render: (_: string, task: PreviewTask) => renderOwnerCell(task) },
    { title: statusHeader, key: 'status', width: 88, render: (_, task) => statusBadge(task) },
    deliveryDateColumn(),
    {
      title: labelsHeader,
      key: 'labels',
      width: 128,
      render: (_, task) => {
        const labels = task.labels ?? [];
        const editable = canInlineEdit && task.lifecycle === 'active' && taskStatus(task) !== '已完成';
        return (
          <Space size={4} wrap>
            {labels.slice(0, 2).map(label => <Tag key={label} style={{ margin: 0, borderRadius: 6, fontSize: 11.5, lineHeight: '18px', padding: '0 6px', background: 'var(--ui-color-fill)', color: 'var(--ui-color-text-secondary)', borderColor: 'transparent' }}>{label}</Tag>)}
            {labels.length > 2 && <Tag style={{ margin: 0, borderRadius: 6, fontSize: 11.5, lineHeight: '18px', padding: '0 6px' }}>+{labels.length - 2}</Tag>}
            {editable && (
              <Button
                size="small"
                type="text"
                aria-label="编辑标签"
                icon={<TagOutlined style={{ fontSize: 12, color: 'var(--ui-color-faint)' }} />}
                onClick={event => {
                  event.stopPropagation();
                  onEditLabels(task);
                }}
              />
            )}
            {!labels.length && !editable && <Typography.Text type="secondary">—</Typography.Text>}
          </Space>
        );
      },
    },
    progressColumn(),
    { title: '成果', key: 'result', width: 56, align: 'right', render: (_, task) => <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-text-secondary)', fontWeight: 550 }}>{taskSummary(task, live).resultCount}</span> },
  ];
}
