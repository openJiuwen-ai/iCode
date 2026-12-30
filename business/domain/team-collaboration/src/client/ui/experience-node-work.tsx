// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react';
import { Button } from 'antd';
import { compactRecordTime, readingExcerpt } from './experience-reading.js';
import { nodeUx, ux } from './experience-style.js';

export function NodeWorkHeading({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return <div style={{ ...ux.row, justifyContent: 'space-between', marginBottom: 6 }}>
    <h3 style={nodeUx.heading}>{children}</h3>{extra}
  </div>;
}

export function NodeWorkRecord({ title, text, author, at, status, identity, onOpen, actionLabel, children }: {
  title?: string; text: string; author: string; at: string; status?: ReactNode;
  identity: string; onOpen(): void; actionLabel: string; compact?: boolean; children?: ReactNode;
}) {
  return <article data-reading-id={identity} style={{ minWidth: 0, padding: '13px 16px', marginTop: 8, borderRadius: 'var(--ui-radius-card)', background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', boxShadow: 'var(--ui-shadow-block)' }}>
    <div style={{ ...ux.row, justifyContent: 'space-between', gap: 8, marginBottom: 6, flexWrap: 'nowrap' }}>
      <div style={{ ...ux.row, gap: 8, minWidth: 0 }}>
        {status}
        <span style={{ ...ux.muted, fontSize: 12 }}><span style={{ color: 'var(--ui-color-text-secondary)', fontWeight: 550 }}>{author}</span> · <span style={{ fontVariantNumeric: 'tabular-nums' }}>{compactRecordTime(at)}</span></span>
      </div>
      <Button type="link" size="small" aria-label={title?.trim() ? `查看详情：${title.trim()}` : actionLabel} onClick={onOpen}
        style={{ padding: 0, height: 'auto', fontSize: 12.5, fontWeight: 550, flexShrink: 0, textDecoration: 'none' }}>
        {actionLabel}
      </Button>
    </div>
    {title?.trim() && <strong style={{ display: 'block', overflowWrap: 'anywhere', marginBottom: 4, fontSize: 13.5, fontWeight: 600 }}>{title}</strong>}
    <p style={{ ...nodeUx.excerpt, margin: 0, color: 'var(--ui-color-text-secondary)' }}>{readingExcerpt(text)}</p>
    {children}
  </article>;
}
