// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Drawer, Skeleton } from 'antd';
import { RightOutlined } from '@ant-design/icons';

export function firstMeaningfulSentence(text: string): string {
  const line = text.split(/\r?\n/).map(value => value.trim()).find(value => value.replace(/[#>*_`\-\s]/g, '')) ?? '';
  const sentence = line.match(/^.*?(?:[。！？]|[.!?](?:\s|$))/u)?.[0].trim() ?? line;
  return sentence.length > 96 ? `${sentence.slice(0, 96)}…` : sentence;
}

export function readableInput(text: string | undefined): boolean {
  return !!text?.trim() && !['{}', '[]', 'null'].includes(text.trim());
}

export function readingExcerpt(text: string, limit = 360): string {
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : text;
}

export function compactRecordTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatRelativeTime(value: string, now = Date.now()): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const minutes = Math.floor((now - parsed.getTime()) / 60_000);
  if (minutes < 0) return formatDateTime(value);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))} 天前`;
  return formatDateTime(value);
}

export function formatDateTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

const SYSTEM_PROMPT_MARKERS = [
  '本次场景：',
  '本次场景:',
  '使用 teams-',
  '按需读取 references/',
  '本次目标：',
  '本次目标:',
  '当前任务：',
  '当前任务:',
  '你正在处理 Teams 项目',
];

export function isSystemPromptTitle(raw: string): boolean {
  const trimmed = raw.trim();
  return SYSTEM_PROMPT_MARKERS.some(marker => trimmed.includes(marker));
}

const OPAQUE_HASH_SEGMENT = /^(?:[a-f0-9]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function isOpaqueHashText(value: string): boolean {
  return OPAQUE_HASH_SEGMENT.test(value.trim());
}

export function readableCwdTail(cwd?: string): string {
  if (!cwd) return '';
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  const tail = segments.at(-1) ?? '';
  return tail && !isOpaqueHashText(tail) ? tail : '';
}

export function normalizeNodeDisplayText(text: string): string {
  return text.replace(/显式确认当前后续流修订/g, '显式确认当前后续流程修订');
}

export function cleanSessionTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!isSystemPromptTitle(trimmed)) return trimmed;
  const taskMatch = trimmed.match(/(?:当前)?任务[:：]\s*([^。\n]+?)(?=\s*(?:[。\n]|当前环节[:：]|环节[:：]|节点[:：]|目标[:：]|本次目标[:：]|本次场景[:：]|项目[:：]|先了解|使用\s+teams-|按需读取|$))/u);
  if (taskMatch?.[1]?.trim()) {
    const items = taskMatch[1].trim().split(/[；;]/).map(item => item.trim()).filter(Boolean);
    return items.length > 2 ? `${items.slice(0, 2).join('；')} 等 ${items.length} 项任务` : items.join('；');
  }
  const goalMatch = trimmed.match(/(?:本次)?目标[:：]\s*([^。\n]+?)(?=\s*(?:[。\n]|先了解|本次场景[:：]|使用\s+teams-|按需读取|$))/u);
  if (goalMatch?.[1]?.trim()) return goalMatch[1].trim();
  const stripped = trimmed
    .replace(/你正在处理\s+Teams\s+项目[^。\n]*[。]?/gu, '')
    .replace(/本次场景[:：][^。\n]*[。]?/gu, '')
    .replace(/使用\s+teams-[^。\n]*[。]?/gu, '')
    .replace(/按需读取\s+references\/[^。\n]*[。]?/gu, '')
    .replace(/先了解[^。\n]*[。]?/gu, '')
    .replace(/项目[:：][^。\n]*[。]?/gu, '')
    .trim();
  if (!stripped) return '';
  return firstMeaningfulSentence(stripped);
}

export interface SessionTitleContext {
  nodeTitle?: string;
  cwd?: string;
  timestamp?: string;
  idHint?: string;
  includeTime?: boolean;
}

export function formatSessionDisplayTitle(raw: string, context?: SessionTitleContext): string {
  const trimmed = raw.trim();
  const boilerplate = isSystemPromptTitle(trimmed);
  const rawCleaned = cleanSessionTitle(trimmed);
  const cleaned = rawCleaned && !isOpaqueHashText(rawCleaned) ? rawCleaned : '';
  if (cleaned && !boilerplate) return cleaned;
  const base = cleaned || (context?.nodeTitle ? `${context.nodeTitle}会话` : '协作会话');
  const dir = readableCwdTail(context?.cwd);
  const time = context?.includeTime !== false && context?.timestamp ? compactRecordTime(context.timestamp) : '';
  const suffixParts: string[] = [];
  if (dir && !base.includes(dir)) suffixParts.push(dir);
  if (time && time !== context?.timestamp) suffixParts.push(time);
  if (!suffixParts.length && context?.idHint) {
    const shortId = context.idHint.trim().slice(-6);
    if (shortId) suffixParts.push(`#${shortId}`);
  }
  return suffixParts.length ? `${base} · ${suffixParts.join(' · ')}` : base;
}

export function FormattedResultText({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const structured = lines.length > 1 && lines.some(line => /^(?:【[^】]+】|#{1,4}\s|[-*]\s|\d+[.)、]\s)/.test(line));
  if (!structured) return <p style={{ margin: 0, lineHeight: 1.68, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--ui-color-text)' }}>{text}</p>;
  return <div style={{ display: 'grid', gap: 10, lineHeight: 1.68, color: 'var(--ui-color-text)' }}>
    {lines.map((line, index) => {
      const bracket = line.match(/^【([^】]+)】\s*(.*)$/u);
      if (bracket) {
        return <div key={index} style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ui-color-primary)', marginBottom: bracket[2] ? 4 : 0 }}>{bracket[1]}</div>
          {bracket[2] && <div style={{ fontSize: 13, color: 'var(--ui-color-text)', overflowWrap: 'anywhere' }}>{bracket[2]}</div>}
        </div>;
      }
      const heading = line.match(/^#{1,4}\s+(.*)$/u);
      if (heading) return <h4 key={index} style={{ margin: '6px 0 0', fontSize: 14, fontWeight: 600, color: 'var(--ui-color-text)' }}>{heading[1]}</h4>;
      return <p key={index} style={{ margin: 0, fontSize: 13, overflowWrap: 'anywhere' }}>{line}</p>;
    })}
  </div>;
}

export interface ReadingDetail {
  key: string;
  title: string;
  extra?: ReactNode;
  content: ReactNode;
  load?: () => Promise<ReactNode>;
  private?: boolean;
}

export function CompactReading({ title, preview, meta, status, identity, onOpen }: {
  title: string; preview?: string; meta?: ReactNode; status?: ReactNode; identity?: string; onOpen: () => void;
}) {
  const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
  return <Button type="text" onClick={onOpen} aria-label={`查看详情：${title}`} data-reading-id={identity}
    style={{ width: '100%', height: 'auto', padding: '10px 0', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, whiteSpace: 'normal' }}>
    <span style={{ flex: 1, minWidth: 0, display: 'block' }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <strong style={{ ...ellipsis, flex: 1, minWidth: 0, color: 'var(--ui-color-text)' }}>{title}</strong>
        {status && <span style={{ flexShrink: 0 }}>{status}</span>}
      </span>
      {(preview || meta) && <span style={{ ...ellipsis, display: 'block', marginTop: 4, color: 'var(--ui-color-muted)', fontSize: 12 }}>{preview}{preview && meta ? ' · ' : ''}{meta}</span>}
    </span>
    <RightOutlined style={{ color: 'var(--ui-color-muted)', flexShrink: 0, fontSize: 10 }} />
  </Button>;
}

export function ReadingDrawer({ detail, onClose, onPresent }: { detail?: ReadingDetail; onClose: () => void; onPresent?: () => () => void }) {
  const [loaded, setLoaded] = useState<{ key: string; content?: ReactNode; error?: string }>();
  const [retry, setRetry] = useState(0);
  const [retained, setRetained] = useState<ReadingDetail>();
  const handoff = useRef<{ release?: () => void; trigger: HTMLElement | null; scroll: Array<{ element: HTMLElement; top: number; left: number }> } | undefined>(undefined);
  const entered = useRef(false);
  const cancelReturn = useRef<(() => void) | undefined>(undefined);
  const open = !!detail;
  const shown = detail ?? retained;
  if (detail && retained !== detail) setRetained(detail);
  const returnPresentation = useCallback(() => {
    const current = handoff.current;
    if (!current) return;
    const restoreScroll = !current.trigger?.getClientRects().length;
    handoff.current = undefined; current.release?.();
    const trigger = current.trigger;
    if (!trigger?.isConnected) return;
    const controller = new AbortController();
    const observer = new ResizeObserver(() => {
      if (controller.signal.aborted) return;
      if (!trigger.isConnected) { cancel(); return; }
      if (!trigger.getClientRects().length) return;
      cancel();
      if (restoreScroll) for (const item of current.scroll) { item.element.scrollTop = item.top; item.element.scrollLeft = item.left; }
      trigger.focus({ preventScroll: true });
    });
    const cancel = () => {
      observer.disconnect();
      controller.abort();
      cancelReturn.current = undefined;
    };
    cancelReturn.current = cancel;
    for (const event of ['pointerdown', 'keydown', 'wheel']) {
      trigger.ownerDocument.addEventListener(event, cancel, { capture: true, signal: controller.signal });
    }
    observer.observe(trigger);
  }, []);
  useLayoutEffect(() => {
    if (!open && !entered.current) { returnPresentation(); return; }
    if (!open || handoff.current) return;
    cancelReturn.current?.();
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const scroll = [];
    for (let element = trigger?.parentElement; element; element = element.parentElement) scroll.push({ element, top: element.scrollTop, left: element.scrollLeft });
    handoff.current = { release: onPresent?.(), trigger, scroll };
  }, [open, onPresent, returnPresentation]);
  useLayoutEffect(() => () => {
    handoff.current?.release?.(); handoff.current = undefined;
    cancelReturn.current?.();
  }, []);
  useEffect(() => {
    let active = true;
    if (!detail?.load) return;
    setLoaded(undefined);
    void detail.load().then(content => { if (active) setLoaded({ key: detail.key, content }); }, cause => {
      if (active) setLoaded({ key: detail.key, error: failureMessage(cause) });
    });
    return () => { active = false; };
  }, [detail, retry]);
  return <Drawer title={shown?.title} extra={shown?.extra} open={open} onClose={onClose} afterOpenChange={visible => { entered.current = visible; if (!visible && !open) { setRetained(undefined); returnPresentation(); } }} width="min(680px, 100vw)" destroyOnHidden>
    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {shown?.content}
      {shown?.load && (loaded?.key !== shown.key ? <Skeleton active paragraph={{ rows: 5 }} /> : loaded.error
        ? <Alert type="error" title={loaded.error} action={<Button onClick={() => setRetry(value => value + 1)}>重新读取</Button>} />
        : loaded.content)}
    </div>
  </Drawer>;
}
