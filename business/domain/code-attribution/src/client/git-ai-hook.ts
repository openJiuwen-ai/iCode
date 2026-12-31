// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GitAiHookInspection } from '../contract.js'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { GIT_AI_HOOKS, GIT_AI_HOOK_IDS } from './git-ai-hook-definitions.js'
import type { HookChannel, HookTarget } from '@icode-teams/internal-data-tools/hook-registration'
import { HOOK_OWNER, removeOwnedHookIds, upsertOwnedHook } from './hook-registration.js'

const HANDLER_OFFSET = 'git-ai/hook-handler.mjs'

const HANDLER_SOURCE = String.raw`import { execFile } from 'node:child_process'
import { resolve } from 'node:path'

const binary = process.argv[2]
if (!binary) { process.stderr.write('git-ai hook handler: missing executable\n'); process.exit(2) }

const read = () => new Promise((resolveRead, reject) => {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { text += chunk })
  process.stdin.on('end', () => resolveRead(text))
  process.stdin.on('error', reject)
})

const filePathOf = args => ['path', 'file_path', 'filePath', 'target_file', 'targetFile']
  .map(key => args[key]).find(value => typeof value === 'string' && value)

const commandOf = args => ['command', 'cmd'].map(key => args[key]).find(value => typeof value === 'string' && value)
const workdirOf = (args, repo) => {
  const value = args.working_dir
  return typeof value === 'string' && value ? resolve(repo, value) : repo
}

async function main() {
  let hook
  try { hook = JSON.parse(await read()) } catch {
    process.stderr.write('git-ai hook handler: iCode payload is not JSON\n'); process.exit(1)
  }
  const tool = hook && typeof hook.tool === 'object' && hook.tool ? hook.tool : {}
  const args = tool && typeof tool.args === 'object' && tool.args ? tool.args : {}
  const result = hook && typeof hook.result === 'object' && hook.result ? hook.result : {}
  if (result.failed === true || result.error === true || result.approval_rejected === true) return
  const repo = typeof hook.cwd === 'string' && hook.cwd ? hook.cwd : process.cwd()
  const session = typeof hook.session_id === 'string' && hook.session_id ? hook.session_id : 'icode'
  const toolUseId = typeof tool.call_id === 'string' && tool.call_id ? tool.call_id : undefined
  const common = {
    agent_name: 'icode',
    model: process.env.GIT_AI_MODEL || 'unknown',
    conversation_id: session,
    ...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
  }
  let payload
  if (hook.event === 'before_tool_call' && tool.kind === 'shell') {
    const command = commandOf(args)
    payload = { type: 'pre_shell_command', ...common, repo_working_dir: workdirOf(args, repo), ...(command === undefined ? {} : { command }) }
  } else if (hook.event === 'after_tool_call' && tool.kind === 'shell') {
    const command = commandOf(args)
    payload = { type: 'post_shell_command', ...common, repo_working_dir: workdirOf(args, repo), ...(command === undefined ? {} : { command }) }
  } else if (hook.event === 'before_tool_call' && tool.kind === 'filesystem.write') {
    const path = filePathOf(args)
    if (!path) return
    payload = { type: 'human', repo_working_dir: repo, will_edit_filepaths: [resolve(repo, path)] }
  } else if (hook.event === 'after_tool_call' && tool.kind === 'filesystem.write') {
    const path = filePathOf(args)
    if (!path) return
    payload = { type: 'ai_agent', repo_working_dir: repo, edited_filepaths: [resolve(repo, path)], agent_name: 'icode',
      model: process.env.GIT_AI_MODEL || 'unknown', conversation_id: session }
  } else return

  const child = execFile(binary, ['checkpoint', 'agent-v1', '--hook-input', 'stdin'], {
    cwd: payload.repo_working_dir, timeout: 4000, windowsHide: true, encoding: 'utf8', env: { ...process.env },
  }, (error, stdout, stderr) => {
    if (error) {
      const detail = String(stderr || stdout || error.message || '').trim().slice(0, 1000)
      process.stderr.write('git-ai checkpoint failed' + (detail ? ': ' + detail : '') + '\n')
      process.exit(1)
    }
  })
  child.stdin.on('error', error => {
    if (error && error.code !== 'EPIPE') {
      process.stderr.write('git-ai checkpoint stdin failed: ' + error.message + '\n')
      process.exit(1)
    }
  })
  child.stdin.end(JSON.stringify(payload))
}

main().catch(error => { process.stderr.write('git-ai hook handler failed: ' + String(error) + '\n'); process.exit(1) })
`

export async function writeGitAiHookHandler(dataDir: string): Promise<string> {
  const directory = join(dataDir, 'git-ai')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(dataDir, HANDLER_OFFSET)
  const temporary = `${path}.${process.pid}.tmp`
  try {
    const file = await open(temporary, 'w', 0o600)
    try {
      await file.writeFile(HANDLER_SOURCE, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return path
}

export async function registerGitAiHooks(call: HookChannel, target: HookTarget, input: { binary: string; handlerPath: string }): Promise<number> {
  for (const hook of GIT_AI_HOOKS) {
    await upsertOwnedHook(call, target, hook.slug, {
      definition: {
        event: hook.event,
        enabled: true,
        description: hook.label,
        match: hook.match,
        execution: hook.execution,
      },
      handler: {
        path: input.handlerPath,
        interpreter: 'node',
        argv: [input.binary],
        timeoutMs: hook.timeoutMs,
        maxWaitMs: hook.maxWaitMs,
      },
      priority: hook.priority,
    })
  }
  return GIT_AI_HOOKS.length
}

export async function removeGitAiHooks(call: HookChannel, target: HookTarget): Promise<number> {
  return removeOwnedHookIds(call, target, GIT_AI_HOOK_IDS)
}

export async function inspectGitAiHooks(call: HookChannel | undefined, target: HookTarget | undefined): Promise<GitAiHookInspection> {
  if (!call) return { state: 'unavailable', detail: 'hook-management 不可用，无法核对 Git AI Hook', entries: [] }
  if (!target) return { state: 'unconfigured', detail: '未探测到 iCode 登记目标，Git AI Hook 无法登记', entries: [] }
  try {
    const response = await call('hook-management', { action: 'hooks.check' }) as { registrations?: unknown }
    if (!response || typeof response !== 'object' || !Array.isArray(response.registrations)) throw new Error('hook-management 返回的检测结果非法')
    const found = new Map<string, { state: string; target?: string; detail?: string; revision?: string }>()
    for (const raw of response.registrations) {
      if (!raw || typeof raw !== 'object') throw new Error('hook-management 返回的检测条目非法')
      const entry = raw as { registrationId?: unknown; owner?: unknown; state?: unknown; source?: unknown; conflict?: unknown }
      if (entry.owner !== HOOK_OWNER || typeof entry.registrationId !== 'string' || !GIT_AI_HOOK_IDS.has(entry.registrationId)) continue
      found.set(entry.registrationId, {
        state: typeof entry.state === 'string' ? entry.state : 'conflict',
        ...(typeof entry.source === 'string' ? { target: entry.source } : {}),
        ...(typeof entry.conflict === 'string' ? { detail: entry.conflict } : {}),
      })
    }
    const entries = GIT_AI_HOOKS.map(hook => {
      const entry = found.get(hook.slug)
      const mapped = entry === undefined ? 'unregistered'
        : entry.state === 'configured' ? 'installed'
          : entry.state === 'missing' || entry.state === 'drifted' || entry.state === 'conflict' || entry.state === 'disabled' || entry.state === 'stale' ? entry.state
            : 'conflict'
      return {
        registrationId: hook.slug,
        label: hook.label,
        state: mapped as 'installed' | 'missing' | 'drifted' | 'conflict' | 'disabled' | 'unregistered' | 'stale',
        ...(entry?.detail === undefined ? {} : { detail: entry.detail }),
      }
    })
    const installed = entries.filter(entry => entry.state === 'installed').length
    const targetPath = [...found.values()].find(entry => entry.target !== undefined)?.target
    return {
      state: installed === entries.length ? 'installed' : 'attention',
      ...(installed === entries.length ? {} : { detail: `${installed}/${entries.length} 条 Git AI Hook 已就绪` }),
      ...(targetPath === undefined ? {} : { target: targetPath }),
      entries,
    }
  } catch (error) {
    return { state: 'unavailable', detail: error instanceof Error ? error.message : String(error), entries: [] }
  }
}
