// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { endChildStdin } from '../../../../framework/shared/shutdown/child-stdin.js'

export interface Config {
  controlCli: string; controlConfig: string; context: string
  systemdImage: string; evidenceRoot: string
  username: string; password: string
}
export async function privateJson(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.mode & 0o077) throw new Error('0600 private regular input required')
  return JSON.parse(await readFile(path, 'utf8'))
}
export async function configFile(path: string): Promise<Config> {
  const value = await privateJson(path) as Config
  if (Object.keys(value).sort().join() !== 'context,controlCli,controlConfig,evidenceRoot,password,systemdImage,username'
    || !/^sha256:[a-f0-9]{64}$/.test(value.systemdImage) || !isAbsolute(value.evidenceRoot)
    || !value.username || !value.password) throw new Error('explicit private side-validation configuration and immutable systemd image required')
  if (await realpath(value.evidenceRoot) !== value.evidenceRoot) throw new Error('canonical evidence root required')
  const info = await lstat(value.evidenceRoot)
  if (!info.isDirectory() || info.mode & 0o077) throw new Error('0700 evidence root required')
  return value
}

export async function command(file: string, args: string[], input?: unknown, timeout = 60_000): Promise<string> {
  return new Promise((done, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', overflow = false
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    const append = (value: string, chunk: Buffer) => {
      if (Buffer.byteLength(value) + chunk.length > 8 * 1024 * 1024) { overflow = true; child.kill('SIGKILL'); return value }
      return value + chunk.toString()
    }
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk) })
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (code !== 0 || signal || overflow) reject(new Error(`${file} ${args[0]} failed: exit=${code} signal=${signal} overflow=${overflow}\n${stdout}\n${stderr}`))
      else done(stdout)
    })
    endChildStdin(child.stdin, input === undefined ? undefined : JSON.stringify(input), { onError: reject })
  })
}

export function sideReportJson(value: unknown, redact: (text: string) => string): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? redact(item) : item, 2) + '\n'
}
