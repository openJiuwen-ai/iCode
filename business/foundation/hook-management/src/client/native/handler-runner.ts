// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants as fsConstants } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, tmpdir } from 'node:os'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedHookHandlerIndex, hookHandlerDirectory, hookHandlerExitTimeout, hookHandlerExitUnavailable, hookHandlerIndexFile, type HookHandlerIndex } from '@icode-teams/plugin-sdk/host/hook-handler'
import { checkedHookDecision, type HookDecision } from '@icode-teams/plugin-sdk/host/hook-handler'
import { windowsSystemRoot } from '@icode-teams/plugin-sdk/node/file-lock'
import { terminateProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
type HandlerResult = { exitCode: number; stdout: string; stderr: string; decision?: HookDecision }
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function hookHandlerSignalExitCode(signal: NodeJS.Signals): number {
  const number = (constants.signals as Record<string, number | undefined>)[signal]
  if (number === undefined) throw new Error(`unknown termination signal: ${signal}`)
  return 128 + number
}

function interpreterInvocation(index: HookHandlerIndex): { command: string; args: string[] } {
  const argv = index.argv ?? []
  switch (index.interpreter) {
    case 'node':
      return { command: process.execPath, args: [index.handler, ...argv] }
    case 'shell':
      return process.platform === 'win32'
        ? { command: join(windowsSystemRoot(), 'System32', 'cmd.exe'), args: ['/d', '/s', '/c', index.handler, ...argv] }
        : { command: '/bin/sh', args: [index.handler, ...argv] }
    case 'powershell':
      return process.platform === 'win32'
        ? { command: join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', index.handler, ...argv] }
        : { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-File', index.handler, ...argv] }
  }
}

interface ChildExit { code: number | null; signal: NodeJS.Signals | null; error?: Error }

function exitCodeOf(outcome: ChildExit): number {
  if (outcome.error) {
    return hookHandlerExitUnavailable
  }
  if (outcome.code !== null) return outcome.code
  return hookHandlerSignalExitCode(outcome.signal as NodeJS.Signals)
}

async function runHandlerProcess(index: HookHandlerIndex, signal: AbortSignal | undefined, payload: unknown, resultFile: string, context?: string): Promise<HandlerResult> {
  if (signal?.aborted) return {exitCode:130,stdout:'',stderr:'Hook execution cancelled'}
  const {command,args} = interpreterInvocation(index)
  const env: NodeJS.ProcessEnv = { ...process.env, ICODE_HOOK_RESULT: resultFile }
  delete env.ICODE_HOOK_CONTEXT
  if (context !== undefined) env.ICODE_HOOK_CONTEXT = context
  const child = spawn(command,args,{stdio:'pipe',env,windowsHide:true,detached:process.platform!=='win32'})
  let stdout='',stderr='',timedOut=false,cancelled=false
  const append = (current:string,chunk:Buffer) => (current+chunk.toString('utf8')).slice(-128*1024)
  child.stdout!.on('data',(chunk:Buffer)=>{stdout=append(stdout,chunk)})
  child.stderr!.on('data',(chunk:Buffer)=>{stderr=append(stderr,chunk)})
  endChildStdin(child.stdin, payload === undefined ? undefined : JSON.stringify(payload), {
    onError: error => { stderr = append(stderr, Buffer.from(String(error))) },
  })
  const closed = new Promise<ChildExit>(resolve => { child.once('close',(code,signal)=>resolve({code,signal}));child.once('error',error=>resolve({code:null,signal:null,error})) })
  let stopping:Promise<void>|undefined
  const stop = () => {
    if (!stopping && child.pid) {
      stopping = terminateProcessTree(child.pid, closed, { graceMs: 2_000 }).then(() => undefined)
    }
    return stopping
  }
  const abort=()=>{cancelled=true;void stop()?.catch(error=>child.emit('error',error))}
  signal?.addEventListener('abort',abort,{once:true})
  const timer=setTimeout(()=>{timedOut=true;void stop()?.catch(error=>child.emit('error',error))},index.timeoutMs)
  try {
    const outcome=await closed
    await stopping
    if (outcome.error) return {exitCode:hookHandlerExitUnavailable,stdout,stderr:stderr+String(outcome.error)}
    return {exitCode:timedOut?hookHandlerExitTimeout:cancelled?130:exitCodeOf(outcome),stdout,stderr:stderr+(timedOut?`Handler exceeded ${index.timeoutMs} ms`:'')}
  } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort)}
}

export async function launchHookHandler(index: HookHandlerIndex, signal?: AbortSignal, payload?: unknown, context?: string): Promise<HandlerResult> {
  const directory = await mkdtemp(join(tmpdir(), 'icode-hook-decision-'))
  const file = join(directory, 'result.json')
  try {
    const created = await open(file, 'wx', 0o600)
    await created.close()
    const result = await runHandlerProcess(index, signal, payload, file, context)
    if (result.exitCode !== 0) return result
    const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    let raw: string
    try {
      const metadata=await handle.stat()
      if(!metadata.isFile()||metadata.nlink!==1||metadata.size>65_536)throw new Error('Hook decision must be a bounded regular invocation file')
      const buffer = Buffer.alloc(65_537)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > 65_536) throw new Error('Hook decision exceeds its size limit')
      raw = buffer.subarray(0, bytesRead).toString('utf8').trim()
    } finally { await handle.close() }
    return raw ? { ...result, decision: checkedHookDecision(JSON.parse(raw)) } : result
  } catch (error) {
    return { exitCode: hookHandlerExitUnavailable, stdout: '', stderr: `Hook decision failed: ${describe(error)}` }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

async function readHandlerIndex(registrationId: string, dataDir: string): Promise<HookHandlerIndex> {
  const file = join(dataDir, hookHandlerDirectory, hookHandlerIndexFile(registrationId))
  return checkedHookHandlerIndex(JSON.parse(await readFile(file, 'utf8')))
}

export async function executeHookHandler(registrationId: string | undefined, dataDir: string, signal?: AbortSignal, payload?: unknown, deadlineMs?: number, context?: string): Promise<HandlerResult> {
  let index: HookHandlerIndex
  try {
    if (typeof registrationId !== 'string' || !registrationId) throw new Error('--registration is required')
    index = await readHandlerIndex(registrationId, dataDir)
  } catch (error) {
    return {exitCode:hookHandlerExitUnavailable,stdout:'',stderr:`hook handler unavailable: ${describe(error)}`}
  }
  let bytes: Buffer
  try {
    bytes = await readFile(index.handler)
  } catch (error) {
    return {exitCode:hookHandlerExitUnavailable,stdout:'',stderr:`handler ${index.handler} is not readable: ${describe(error)}`}
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== index.sha256) {
    return {exitCode:hookHandlerExitUnavailable,stdout:'',stderr:'handler digest differs from its registered index'}
  }
  return launchHookHandler({...index,timeoutMs:Math.min(index.timeoutMs,deadlineMs??Infinity,index.maxWaitMs??Infinity)},signal,payload,context)
}
