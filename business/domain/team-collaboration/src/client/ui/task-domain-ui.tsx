// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState } from 'react';
import { Form, Modal, Select, Space, Tag, Tooltip, Typography } from 'antd';
import {
  BLUEPRINT_OTHER_DOMAIN_KEY,
  BLUEPRINT_OTHER_DOMAIN_LABEL,
  type ProjectBlueprintRead,
} from '@icode-teams/plugin-sdk/foundation/workspace';

export { BLUEPRINT_OTHER_DOMAIN_KEY, BLUEPRINT_OTHER_DOMAIN_LABEL };

export const UNASSIGNED_DOMAIN_FILTER_KEY = 'unassigned' as const;
export const UNASSIGNED_DOMAIN_LABEL = '未归属领域' as const;

export interface BlueprintDomainOption {
  key: string;
  title: string;
}

export interface BlueprintDomainCatalog {
  topLevel: BlueprintDomainOption[];
  titleByKey: Record<string, string>;
}

export function withOtherDomainOption(options: readonly BlueprintDomainOption[]): BlueprintDomainOption[] {
  if (options.length === 0) return [];
  if (options.some(option => option.key === BLUEPRINT_OTHER_DOMAIN_KEY)) return [...options];
  return [...options, { key: BLUEPRINT_OTHER_DOMAIN_KEY, title: BLUEPRINT_OTHER_DOMAIN_LABEL }];
}

export function blueprintDomainCatalog(read?: ProjectBlueprintRead | null): BlueprintDomainCatalog {
  const domains = read?.blueprint?.domains ?? [];
  const topLevel: BlueprintDomainOption[] = [];
  const titleByKey: Record<string, string> = {};
  for (const domain of domains) {
    titleByKey[domain.key] = domain.title;
    if (!domain.parentKey) {
      topLevel.push({ key: domain.key, title: domain.title });
    }
  }
  if (!titleByKey[BLUEPRINT_OTHER_DOMAIN_KEY]) {
    titleByKey[BLUEPRINT_OTHER_DOMAIN_KEY] = BLUEPRINT_OTHER_DOMAIN_LABEL;
  }
  return { topLevel, titleByKey };
}

export function TaskDomainBadges({
  primaryDomain,
  relatedDomains,
  domainTitleMap,
  compact = false,
  placeholder,
}: {
  primaryDomain?: string | null;
  relatedDomains?: readonly string[];
  domainTitleMap?: Readonly<Record<string, string>>;
  compact?: boolean;
  placeholder?: string;
}) {
  const related = (relatedDomains ?? []).filter(key => key && key !== primaryDomain);
  const labelOf = (key: string) => domainTitleMap?.[key] ?? (key === BLUEPRINT_OTHER_DOMAIN_KEY ? BLUEPRINT_OTHER_DOMAIN_LABEL : key);

  if (!primaryDomain && related.length === 0) {
    return placeholder ? <Typography.Text type="secondary">{placeholder}</Typography.Text> : null;
  }

  const tagStyle = compact
    ? { margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px' }
    : { margin: 0 };

  if (primaryDomain) {
    const relatedTitles = related.map(labelOf);
    return (
      <Space size={4} wrap={false} style={{ maxWidth: '100%' }}>
        <Tag
          style={{
            ...tagStyle,
            color: 'var(--ui-color-primary-deep)',
            background: 'var(--ui-color-primary-soft)',
            borderColor: 'transparent',
            maxWidth: compact ? 112 : 140,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={labelOf(primaryDomain)}
        >
          {labelOf(primaryDomain)}
        </Tag>
        {related.length > 0 && (
          <Tooltip title={`关联领域：${relatedTitles.join('、')}`}>
            <Tag
              style={{
                ...tagStyle,
                color: 'var(--ui-color-text-secondary)',
                background: 'var(--ui-color-fill)',
                borderColor: 'transparent',
              }}
            >
              +{related.length}
            </Tag>
          </Tooltip>
        )}
      </Space>
    );
  }

  const first = related[0]!;
  const extra = related.slice(1);
  return (
    <Space size={4} wrap={false} style={{ maxWidth: '100%' }}>
      <Tooltip title={related.map(labelOf).join('、')}>
        <Tag
          style={{
            ...tagStyle,
            color: 'var(--ui-color-text-secondary)',
            background: 'var(--ui-color-fill)',
            borderColor: 'transparent',
            maxWidth: compact ? 112 : 140,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {labelOf(first)}
        </Tag>
      </Tooltip>
      {extra.length > 0 && (
        <Tooltip title={`关联领域：${related.map(labelOf).join('、')}`}>
          <Tag
            style={{
              ...tagStyle,
              color: 'var(--ui-color-text-secondary)',
              background: 'var(--ui-color-fill)',
              borderColor: 'transparent',
            }}
          >
            +{extra.length}
          </Tag>
        </Tooltip>
      )}
    </Space>
  );
}

export function TaskDomainEditorModal({
  open,
  taskTitle,
  initialPrimaryDomain,
  initialRelatedDomains,
  domainOptions,
  saving = false,
  onCancel,
  onSave,
}: {
  open: boolean;
  taskTitle?: string;
  initialPrimaryDomain?: string | null;
  initialRelatedDomains?: readonly string[];
  domainOptions: readonly BlueprintDomainOption[];
  saving?: boolean;
  onCancel(): void;
  onSave(value: { primaryDomain: string | null; relatedDomains: string[] }): void;
}) {
  const [prevOpen, setPrevOpen] = useState(open);
  const [primaryDomain, setPrimaryDomain] = useState<string | null>(initialPrimaryDomain ?? null);
  const [relatedDomains, setRelatedDomains] = useState<string[]>(
    (initialRelatedDomains ?? []).filter(key => key !== initialPrimaryDomain),
  );

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      const nextPrimary = initialPrimaryDomain ?? null;
      setPrimaryDomain(nextPrimary);
      setRelatedDomains((initialRelatedDomains ?? []).filter(key => key !== nextPrimary));
    }
  }

  const requiresPrimary = domainOptions.length > 0;
  const primaryBase = withOtherDomainOption(domainOptions);
  const primaryBaseKeys = new Set(primaryBase.map(domain => domain.key));
  const primaryOptions = [
    ...primaryBase.map(domain => ({ value: domain.key, label: domain.title })),
    ...(primaryDomain && !primaryBaseKeys.has(primaryDomain) ? [{ value: primaryDomain, label: primaryDomain }] : []),
  ];
  const relatedBase = domainOptions.filter(domain => domain.key !== BLUEPRINT_OTHER_DOMAIN_KEY);
  const relatedBaseKeys = new Set(relatedBase.map(domain => domain.key));
  const extraRelatedOptions = relatedDomains
    .filter(key => Boolean(key) && key !== BLUEPRINT_OTHER_DOMAIN_KEY && !relatedBaseKeys.has(key))
    .filter((key, index, list) => list.indexOf(key) === index)
    .map(key => ({ value: key, label: key }));
  const relatedOptions = [
    ...relatedBase.map(domain => ({ value: domain.key, label: domain.title })),
    ...extraRelatedOptions,
  ];

  return (
    <Modal
      title={taskTitle ? `设置所属领域 · ${taskTitle}` : '设置所属领域'}
      open={open}
      confirmLoading={saving}
      okButtonProps={{ disabled: requiresPrimary && !primaryDomain }}
      onCancel={onCancel}
      onOk={() => {
        if (requiresPrimary && !primaryDomain) return;
        const cleanedRelated = [...new Set(relatedDomains.filter(key => key && key !== primaryDomain && key !== BLUEPRINT_OTHER_DOMAIN_KEY))].slice(0, 16);
        onSave({ primaryDomain, relatedDomains: cleanedRelated });
      }}
      destroyOnHidden
    >
      <Form layout="vertical" style={{ marginTop: 12 }}>
        <Form.Item label="主归属领域" required={requiresPrimary}>
          <Select
            aria-label="主归属领域"
            showSearch
            optionFilterProp="label"
            allowClear={!requiresPrimary}
            placeholder={requiresPrimary ? '请选择主归属领域' : '不指定'}
            value={primaryDomain ?? undefined}
            options={primaryOptions}
            onChange={value => {
              const nextPrimary = value ?? null;
              setPrimaryDomain(nextPrimary);
              if (nextPrimary) {
                setRelatedDomains(prev => prev.filter(key => key !== nextPrimary));
              }
            }}
          />
        </Form.Item>
        <Form.Item label="关联领域" style={{ marginBottom: 0 }}>
          <Select
            mode="multiple"
            showSearch
            optionFilterProp="label"
            allowClear
            maxTagCount="responsive"
            aria-label="关联领域"
            placeholder="可选，多选"
            value={relatedDomains}
            options={relatedOptions.filter(option => option.value !== primaryDomain)}
            onChange={values => setRelatedDomains(values.slice(0, 16))}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
