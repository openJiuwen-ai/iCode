// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CSSProperties } from "react";
import type { WorkStatus } from "./experience-model.js";
export const ux = {
  line: "1px solid var(--ui-color-border)",
  root: {
    color: "var(--ui-color-text)",
    fontSize: 13,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    flex: "1 0 auto",
    background: "var(--ui-color-surface-sunken)",
  } satisfies CSSProperties,
  splitRoot: {
    color: "var(--ui-color-text)",
    fontSize: 13,
    minWidth: 0,
    minHeight: 0,
    height: "100%",
    display: "flex",
    flexDirection: "column",
    flex: "1 1 auto",
    overflow: "hidden",
    background: "var(--ui-color-surface-sunken)",
  } satisfies CSSProperties,
  row: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  } satisfies CSSProperties,
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: 12,
    minWidth: 0,
  } satisfies CSSProperties,
  muted: {
    color: "var(--ui-color-muted)",
    fontSize: 12,
  } satisfies CSSProperties,
  head: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 48,
    gap: 8,
    padding: "0 14px",
    borderBottom: "1px solid var(--ui-color-divider)",
    background: "var(--ui-color-surface)",
  } satisfies CSSProperties,
  card: {
    padding: 18,
    border: "var(--ui-border-block)",
    borderRadius: "var(--ui-radius-card)",
    background: "var(--ui-color-surface)",
    boxShadow: "var(--ui-shadow-block)",
    minWidth: 0,
  } satisfies CSSProperties,
  title: { margin: 0, fontSize: 13, fontWeight: 600 } satisfies CSSProperties,
  copy: {
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    lineHeight: 1.65,
    margin: "8px 0 0",
  } satisfies CSSProperties,
};
export const statusColor = (status: WorkStatus) =>
  status === "已完成"
    ? "var(--ui-color-success)"
    : status === "阻塞"
      ? "var(--ui-color-warning)"
      : status === "进行中"
        ? "var(--ui-color-info)"
        : "var(--ui-color-muted)";

export const nodeUx = {
  card: { ...ux.card, padding: 16, borderRadius: 8 } satisfies CSSProperties,
  heading: { margin: 0, fontSize: 14, fontWeight: 600 } satisfies CSSProperties,
  field: { display: 'flex', gap: 16, alignItems: 'baseline', minWidth: 0 } satisfies CSSProperties,
  fieldLabel: { color: 'var(--ui-color-text)', background: 'var(--ui-color-fill)', borderRadius: 4, padding: '1px 10px', whiteSpace: 'nowrap', fontSize: 13, flexShrink: 0 } satisfies CSSProperties,
  sectionLabel: { color: 'var(--ui-color-muted)', fontSize: 12, fontWeight: 600, marginBottom: 4 } satisfies CSSProperties,
  excerpt: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.65, fontSize: 13.5, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden' } satisfies CSSProperties,
} as const;
