// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const GIT_AI_HOOKS = [
  {
    slug: 'git-ai-shell-pre',
    label: 'Git AI：shell 执行前快照',
    event: 'before_tool_call',
    match: { tool_kind: 'shell' },
    priority: 'normal',
    execution: { mode: 'blocking', timeout_seconds: 5, on_error: 'warn' },
    timeoutMs: 5_000,
    maxWaitMs: 5_000,
  },
  {
    slug: 'git-ai-shell-post',
    label: 'Git AI：shell 执行后归属',
    event: 'after_tool_call',
    match: { tool_kind: 'shell' },
    priority: 'normal',
    execution: { mode: 'blocking', timeout_seconds: 8, on_error: 'warn' },
    timeoutMs: 8_000,
    maxWaitMs: 8_000,
  },
  {
    slug: 'git-ai-file-pre',
    label: 'Git AI：记录编辑前的人类基线',
    event: 'before_tool_call',
    match: { tool_kind: 'filesystem.write' },
    priority: 'normal',
    execution: { mode: 'blocking', timeout_seconds: 5, on_error: 'warn' },
    timeoutMs: 5_000,
    maxWaitMs: 5_000,
  },
  {
    slug: 'git-ai-file-edit',
    label: 'Git AI：记录 AI 写入的文件',
    event: 'after_tool_call',
    match: { tool_kind: 'filesystem.write' },
    priority: 'normal',
    execution: { mode: 'blocking', timeout_seconds: 8, on_error: 'warn' },
    timeoutMs: 8_000,
    maxWaitMs: 8_000,
  },
] as const

export const GIT_AI_HOOK_IDS: ReadonlySet<string> = new Set(GIT_AI_HOOKS.map(hook => hook.slug))
