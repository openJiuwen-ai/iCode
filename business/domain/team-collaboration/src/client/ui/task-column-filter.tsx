// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, useState, type ReactNode } from 'react';
import { Button, Checkbox, Input, Popover, Space } from 'antd';
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  CaretDownOutlined,
  CheckOutlined,
  FilterFilled,
  SearchOutlined,
  SortAscendingOutlined,
  SortDescendingOutlined,
} from '@ant-design/icons';

export interface ColumnFilterOption {
  value: string;
  label: string;
  searchText?: string;
  render?: ReactNode;
  group?: string;
}

export interface ColumnSortOption {
  key: string;
  label: string;
  icon?: 'asc' | 'desc' | 'default';
  active: boolean;
  onSelect(): void;
}

interface ExcelColumnHeaderBaseProps {
  title: string;
  active: boolean;
  activeSummary?: string;
  sortDirection?: 'asc' | 'desc' | null;
  sortOptions?: readonly ColumnSortOption[];
  searchPlaceholder?: string;
  emptyText?: string;
}

export interface ExcelMultiFilterHeaderProps extends ExcelColumnHeaderBaseProps {
  mode: 'multiple';
  options: readonly ColumnFilterOption[];
  selectedValues: readonly string[];
  onApply(values: string[]): void;
}

export interface ExcelSingleFilterHeaderProps extends ExcelColumnHeaderBaseProps {
  mode: 'single';
  options: readonly ColumnFilterOption[];
  selectedValue?: string;
  onApply(value: string | undefined): void;
}

export interface ExcelSearchFilterHeaderProps extends ExcelColumnHeaderBaseProps {
  mode: 'search';
  searchValue: string;
  searchAriaLabel?: string;
  onSearchChange(value: string): void;
}

export type ExcelColumnHeaderProps =
  | ExcelMultiFilterHeaderProps
  | ExcelSingleFilterHeaderProps
  | ExcelSearchFilterHeaderProps;

const EMPTY_OPTIONS: readonly ColumnFilterOption[] = [];

function matchesOption(option: ColumnFilterOption, keyword: string): boolean {
  const term = keyword.trim().toLowerCase();
  if (!term) return true;
  if (option.label.toLowerCase().includes(term)) return true;
  if (option.value.toLowerCase().includes(term)) return true;
  return Boolean(option.searchText?.toLowerCase().includes(term));
}

function SortIcon({ kind }: { kind?: 'asc' | 'desc' | 'default' }) {
  if (kind === 'asc') return <SortAscendingOutlined aria-hidden="true" style={{ fontSize: 13 }} />;
  if (kind === 'desc') return <SortDescendingOutlined aria-hidden="true" style={{ fontSize: 13 }} />;
  return <ArrowUpOutlined aria-hidden="true" style={{ fontSize: 11, opacity: 0.6 }} />;
}

export function ExcelColumnHeader(props: ExcelColumnHeaderProps) {
  const {
    title,
    active,
    activeSummary,
    sortDirection,
    sortOptions,
    searchPlaceholder,
    emptyText = '暂无可选项',
  } = props;

  const [open, setOpen] = useState(false);
  const [hoveredTrigger, setHoveredTrigger] = useState(false);
  const [hoveredRow, setHoveredRow] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [draftMulti, setDraftMulti] = useState<string[]>([]);
  const [draftSingle, setDraftSingle] = useState<string | undefined>(undefined);
  const [initialSearch, setInitialSearch] = useState('');

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    setHoveredRow(null);
    if (!nextOpen) return;
    setKeyword('');
    if (props.mode === 'multiple') {
      setDraftMulti(
        props.selectedValues.length > 0
          ? [...props.selectedValues]
          : props.options.map(option => option.value),
      );
    } else if (props.mode === 'single') {
      setDraftSingle(props.selectedValue);
    } else {
      setInitialSearch(props.searchValue);
    }
  };

  const options = props.mode === 'search' ? EMPTY_OPTIONS : props.options;
  const visibleOptions = useMemo(
    () => (props.mode === 'search' ? [] : options.filter(option => matchesOption(option, keyword))),
    [props.mode, options, keyword],
  );

  const draftMultiSet = useMemo(() => new Set(draftMulti), [draftMulti]);
  const selectedVisibleCount = useMemo(
    () => visibleOptions.reduce((count, option) => count + (draftMultiSet.has(option.value) ? 1 : 0), 0),
    [visibleOptions, draftMultiSet],
  );
  const allVisibleSelected = visibleOptions.length > 0 && selectedVisibleCount === visibleOptions.length;
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected;

  const commitMultiple = (values: string[]) => {
    if (props.mode !== 'multiple') return;
    const unique = [...new Set(values)];
    const allSelected = props.options.length > 0
      && unique.length >= props.options.length
      && props.options.every(option => unique.includes(option.value));
    props.onApply(allSelected ? [] : unique);
    setOpen(false);
  };

  const commitSingle = (value: string | undefined) => {
    if (props.mode !== 'single') return;
    props.onApply(value);
    setOpen(false);
  };

  const handleKeywordChange = (next: string) => {
    setKeyword(next);
    if (props.mode === 'multiple') {
      if (next.trim()) {
        setDraftMulti(props.options.filter(option => matchesOption(option, next)).map(option => option.value));
      } else {
        setDraftMulti(
          props.selectedValues.length > 0
            ? [...props.selectedValues]
            : props.options.map(option => option.value),
        );
      }
    }
  };

  const toggleAllVisible = () => {
    if (props.mode !== 'multiple') return;
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleOptions.map(option => option.value));
      setDraftMulti(prev => prev.filter(value => !visibleSet.has(value)));
    } else {
      const merged = new Set(draftMulti);
      for (const option of visibleOptions) merged.add(option.value);
      setDraftMulti([...merged]);
    }
  };

  const toggleMultiOption = (value: string) => {
    setDraftMulti(prev => (prev.includes(value) ? prev.filter(item => item !== value) : [...prev, value]));
  };

  const popoverContent = (
    <div
      role="dialog"
      aria-label={`${title}筛选`}
      style={{
        width: 248,
        display: 'flex',
        flexDirection: 'column',
        color: 'var(--ui-color-text)',
      }}
      onClick={event => event.stopPropagation()}
    >
      {sortOptions && sortOptions.length > 0 && (
        <div
          style={{
            padding: '6px 6px',
            borderBottom: '1px solid var(--ui-color-divider)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {sortOptions.map(option => (
            <button
              key={option.key}
              type="button"
              onClick={() => {
                option.onSelect();
                setOpen(false);
              }}
              onMouseEnter={() => setHoveredRow(`sort:${option.key}`)}
              onMouseLeave={() => setHoveredRow(null)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                width: '100%',
                border: 'none',
                borderRadius: 6,
                padding: '6px 8px',
                cursor: 'pointer',
                fontSize: 13,
                textAlign: 'left',
                color: option.active ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text)',
                fontWeight: option.active ? 500 : 400,
                background: option.active
                  ? 'var(--ui-color-primary-soft)'
                  : hoveredRow === `sort:${option.key}`
                    ? 'var(--ui-color-fill)'
                    : 'transparent',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <SortIcon kind={option.icon} />
                <span>{option.label}</span>
              </span>
              {option.active && <CheckOutlined aria-hidden="true" style={{ fontSize: 12, color: 'var(--ui-color-primary)' }} />}
            </button>
          ))}
        </div>
      )}

      {props.mode === 'search' ? (
        <div style={{ padding: '10px 10px 8px' }}>
          <Input
            size="small"
            autoFocus
            allowClear
            aria-label={props.searchAriaLabel ?? `搜索${title}`}
            prefix={<SearchOutlined style={{ color: 'var(--ui-color-placeholder)' }} />}
            placeholder={searchPlaceholder ?? `搜索${title}...`}
            value={props.searchValue}
            onChange={event => props.onSearchChange(event.target.value)}
            onPressEnter={() => setOpen(false)}
          />
        </div>
      ) : (
        <>
          <div style={{ padding: '8px 10px 6px' }}>
            <Input
              size="small"
              autoFocus
              allowClear
              aria-label={`搜索${title}`}
              prefix={<SearchOutlined style={{ color: 'var(--ui-color-placeholder)' }} />}
              placeholder={searchPlaceholder ?? `搜索${title}...`}
              value={keyword}
              onChange={event => handleKeywordChange(event.target.value)}
              onPressEnter={() => {
                if (props.mode === 'multiple') {
                  if (draftMulti.length > 0) commitMultiple(draftMulti);
                } else if (visibleOptions.length === 1) {
                  commitSingle(visibleOptions[0]!.value);
                } else {
                  commitSingle(draftSingle);
                }
              }}
            />
          </div>

          {props.mode === 'multiple' && visibleOptions.length > 0 && (
            <div
              style={{
                padding: '4px 10px 6px',
                borderBottom: '1px solid var(--ui-color-divider)',
              }}
            >
              <Checkbox
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                onChange={toggleAllVisible}
                style={{ fontSize: 13 }}
              >
                {keyword.trim() ? '全选搜索结果' : '全选'}
              </Checkbox>
            </div>
          )}

          <div
            style={{
              maxHeight: 224,
              overflowY: 'auto',
              padding: '4px 6px',
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
            }}
          >
            {options.length === 0 ? (
              <div style={{ padding: '16px 8px', textAlign: 'center', fontSize: 12, color: 'var(--ui-color-muted)' }}>
                {emptyText}
              </div>
            ) : visibleOptions.length === 0 ? (
              <div style={{ padding: '16px 8px', textAlign: 'center', fontSize: 12, color: 'var(--ui-color-muted)' }}>
                无匹配项
              </div>
            ) : props.mode === 'multiple' ? (
              visibleOptions.map(option => {
                const checked = draftMultiSet.has(option.value);
                const rowId = `opt:${option.value}`;
                const hovered = hoveredRow === rowId;
                return (
                  <div
                    key={option.value}
                    onMouseEnter={() => setHoveredRow(rowId)}
                    onMouseLeave={() => setHoveredRow(null)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '4px 6px',
                      borderRadius: 6,
                      background: hovered ? 'var(--ui-color-fill)' : 'transparent',
                    }}
                  >
                    <Checkbox
                      checked={checked}
                      onChange={() => toggleMultiOption(option.value)}
                      style={{ flex: 1, minWidth: 0, fontSize: 13 }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', maxWidth: 164, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {option.render ?? option.label}
                      </span>
                    </Checkbox>
                    <button
                      type="button"
                      tabIndex={hovered ? 0 : -1}
                      aria-label={`仅选${option.label}`}
                      onClick={event => {
                        event.stopPropagation();
                        commitMultiple([option.value]);
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--ui-color-primary)',
                        fontSize: 12,
                        cursor: 'pointer',
                        padding: '0 2px',
                        flexShrink: 0,
                        opacity: hovered ? 1 : 0,
                        transition: 'opacity 0.12s ease',
                      }}
                    >
                      仅选
                    </button>
                  </div>
                );
              })
            ) : (
              visibleOptions.map((option, index) => {
                const selected = draftSingle === option.value;
                const prevGroup = index > 0 ? visibleOptions[index - 1]?.group : undefined;
                const showGroupDivider = index > 0 && option.group !== prevGroup;
                const rowId = `single:${option.value}`;
                return (
                  <div key={option.value}>
                    {showGroupDivider && (
                      <div style={{ height: 1, background: 'var(--ui-color-divider)', margin: '4px 4px' }} />
                    )}
                    <button
                      type="button"
                      onClick={() => setDraftSingle(selected ? undefined : option.value)}
                      onDoubleClick={() => commitSingle(option.value)}
                      onMouseEnter={() => setHoveredRow(rowId)}
                      onMouseLeave={() => setHoveredRow(null)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        width: '100%',
                        border: 'none',
                        borderRadius: 6,
                        padding: '5px 8px',
                        cursor: 'pointer',
                        fontSize: 13,
                        textAlign: 'left',
                        color: selected ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text)',
                        fontWeight: selected ? 500 : 400,
                        background: selected
                          ? 'var(--ui-color-primary-soft)'
                          : hoveredRow === rowId
                            ? 'var(--ui-color-fill)'
                            : 'transparent',
                      }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {option.render ?? option.label}
                      </span>
                      {selected && <CheckOutlined aria-hidden="true" style={{ fontSize: 12, color: 'var(--ui-color-primary)', flexShrink: 0 }} />}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 10px',
          borderTop: '1px solid var(--ui-color-divider)',
        }}
      >
        <Button
          size="small"
          type="link"
          style={{ padding: 0, height: 'auto' }}
          disabled={!active}
          onClick={() => {
            if (props.mode === 'multiple') props.onApply([]);
            else if (props.mode === 'single') props.onApply(undefined);
            else props.onSearchChange('');
            setOpen(false);
          }}
        >
          清除筛选
        </Button>
        <Space size={6}>
          <Button
            size="small"
            onClick={() => {
              if (props.mode === 'search') props.onSearchChange(initialSearch);
              setOpen(false);
            }}
          >
            取消
          </Button>
          <Button
            size="small"
            type="primary"
            disabled={props.mode === 'multiple' && draftMulti.length === 0}
            onClick={() => {
              if (props.mode === 'multiple') commitMultiple(draftMulti);
              else if (props.mode === 'single') commitSingle(draftSingle);
              else setOpen(false);
            }}
          >
            确定
          </Button>
        </Space>
      </div>
    </div>
  );

  const trigger = (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      title={active && activeSummary && !open ? activeSummary : undefined}
      data-column-filter={title}
      data-column-filter-active={active ? 'true' : 'false'}
      onMouseEnter={() => setHoveredTrigger(true)}
      onMouseLeave={() => setHoveredTrigger(false)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        border: 'none',
        borderRadius: 6,
        padding: '3px 6px',
        margin: '-3px -6px',
        cursor: 'pointer',
        font: 'inherit',
        fontWeight: 600,
        whiteSpace: 'nowrap',
        color: active ? 'var(--ui-color-primary-deep)' : 'inherit',
        background: active || open
          ? 'var(--ui-color-primary-soft)'
          : hoveredTrigger
            ? 'var(--ui-color-fill)'
            : 'transparent',
        transition: 'background 0.15s ease, color 0.15s ease',
      }}
    >
      <span>{title}</span>
      {sortDirection === 'asc' && (
        <ArrowUpOutlined aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-primary)' }} />
      )}
      {sortDirection === 'desc' && (
        <ArrowDownOutlined aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-primary)' }} />
      )}
      {active ? (
        <FilterFilled aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-primary)' }} />
      ) : props.mode === 'search' ? (
        <SearchOutlined aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-faint)' }} />
      ) : (
        <CaretDownOutlined aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-faint)' }} />
      )}
    </button>
  );

  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      arrow={false}
      open={open}
      onOpenChange={handleOpenChange}
      destroyOnHidden
      styles={{ container: { padding: 0, border: '1px solid var(--ui-color-border)' } }}
      content={popoverContent}
    >
      {trigger}
    </Popover>
  );
}
