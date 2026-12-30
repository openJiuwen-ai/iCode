// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState } from 'react';
import { Avatar, Tooltip } from 'antd';
import { uiToneForKey } from '@icode-teams/plugin-sdk/ui';
import { formatDateTime } from './experience-reading.js';

export function Person({ id, name, role, size = 20, showName = true, username, employeeNumber, department }: {
  id: string; name: string; role?: string; size?: number; showName?: boolean; username?: string; employeeNumber?: string; department?: string;
}) {
  if (!id) return <span style={{ color: 'var(--ui-color-muted)', whiteSpace: 'nowrap' }}>{role ? `${role} · ` : ''}待分派</span>;
  const initial = Array.from(name.trim()).slice(0, 1).join('').toUpperCase();
  const tone = uiToneForKey(id || name);
  const details = [...[...new Set([username, employeeNumber, department].filter((value): value is string => !!value?.trim()))].filter(value => value !== name), id];
  return <Tooltip title={<span style={{ overflowWrap: 'anywhere' }}>{name}<br />{details.join(' · ')}</span>}>
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%', verticalAlign: 'middle' }}>
      <Avatar aria-hidden="true" size={size} style={{ flexShrink: 0, background: `color-mix(in srgb, ${tone} 16%, var(--ui-color-surface))`, color: tone, fontSize: Math.max(10, Math.round(size * 0.48)), fontWeight: 650 }}>{initial}</Avatar>
      {showName && <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--ui-color-text)' }}>{name}</span>}
      {showName && role && <span style={{ flexShrink: 0, color: 'var(--ui-color-muted)' }}>{role}</span>}
    </span>
  </Tooltip>;
}

export function relativeTime(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days} 天前` : formatDateTime(new Date(at).toISOString());
}

export function RelativeTime({ at, suffix = '' }: { at: number; suffix?: string }) {
  const [now] = useState(() => Date.now());
  const iso = new Date(at).toISOString();
  return <Tooltip title={formatDateTime(iso)}><time dateTime={iso} style={{ whiteSpace: 'nowrap' }}>{relativeTime(at, now)}{suffix}</time></Tooltip>;
}
