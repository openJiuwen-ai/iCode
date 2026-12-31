// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { windowsSystemRoot } from '../../../shared/file-lock/file-lock.js'
import type { ClientPluginLauncher } from '../../../shared/plugin-contracts/client-service.js'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

import type { InstallationBinding } from '../contracts/installation-binding.js'
export type { InstallationBinding } from '../contracts/installation-binding.js'

export interface ManagedInstallation {
  root: string
  profile: 'prod' | 'test'
  ports: { core: number; daemon: number; gateway: number }
  binding: InstallationBinding
  telemetry?: { credential?: string; nodeId?: string; version?: string }
}

export function checkBinding(value: unknown): InstallationBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid installation binding')
  const binding = value as Record<string, unknown>
  if (binding.instance !== undefined && (typeof binding.instance !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(binding.instance))) throw new Error('invalid installation instance')
  const keys = [...(binding.instance === undefined ? [] : ['instance']), ...(binding.serviceManager === undefined ? [] : ['serviceManager']),
    'schemaVersion', 'profile', 'root', 'platform', 'scope', 'owner', 'serviceDirectory', 'commandPath']
  if (Object.keys(binding).length !== keys.length || keys.some(key => !Object.hasOwn(binding, key))
    || binding.schemaVersion !== 1 || !['prod', 'test'].includes(String(binding.profile))
    || !['darwin', 'linux', 'win32'].includes(String(binding.platform)) || !['user', 'system'].includes(String(binding.scope))) {
    throw new Error('invalid installation binding schema')
  }
  for (const key of ['root', 'owner', 'serviceDirectory', 'commandPath']) {
    // eslint-disable-next-line no-control-regex
    if (typeof binding[key] !== 'string' || !binding[key] || /[\x00-\x1f\x7f]/.test(binding[key] as string)) throw new Error(`invalid installation binding ${key}`)
  }
  if (binding.platform === 'darwin' && binding.scope !== 'user') throw new Error('macOS installation requires a user service scope')
  if (binding.platform === 'win32'
    && (binding.scope !== 'user' || !/^S-1-(?:5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$/.test(String(binding.owner)))) throw new Error('Windows installation requires a user SID binding')
  if (binding.platform !== 'win32' && !/^(0|[1-9][0-9]*)$/.test(String(binding.owner))) throw new Error('invalid installation owner UID')
  if (binding.serviceManager !== undefined && (binding.serviceManager !== 'node'
    || !(binding.platform === 'linux' && (binding.scope === 'system') === (binding.owner === '0')
      || binding.platform === 'darwin' && binding.scope === 'user' && binding.owner !== '0'
      || binding.platform === 'win32' && binding.scope === 'user'))) {
    throw new Error('invalid Node service manager binding')
  }
  return binding as unknown as InstallationBinding
}

export function parseClientEnvironment(contents: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null)
  for (const line of contents.split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('=')
    const name = line.slice(0, separator)
    if (separator <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || Object.hasOwn(values, name) || line.includes('\0')) {
      throw new Error('invalid or duplicate client environment entry')
    }
    values[name] = line.slice(separator + 1)
  }
  return values
}

async function boundedText(path: string): Promise<string> {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65_536) throw new Error(`invalid installation metadata file: ${path}`)
    const buffer = Buffer.alloc(65_537)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > 65_536) throw new Error(`installation metadata exceeds limit: ${path}`)
    return buffer.subarray(0, offset).toString('utf8')
  } finally { await file.close() }
}

export async function canonicalInstallationRoot(root: string, profile: string): Promise<string> {
  if (!isAbsolute(root) || !['prod', 'test'].includes(profile)) throw new Error('an absolute bound root and profile are required')
  const canonicalRoot = await realpath(root)
  if (canonicalRoot !== resolve(root)) throw new Error('installation root must be canonical')
  return canonicalRoot
}

export async function assertInstallationOwner(binding: InstallationBinding) {
  if (binding.platform !== process.platform) throw new Error('installation binding does not match this platform')
  if (binding.platform === 'win32') {
    const result = await promisify(execFile)(join(windowsSystemRoot(), 'System32/whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4096,
    })
    const sid = /^"(?:""|[^"])*","(S-1-[0-9-]+)"\s*$/.exec(result.stdout.trim())?.[1]
    if (sid !== binding.owner) throw new Error('command must run as the installation owner')
  }
  if (binding.platform !== 'win32' && (binding.scope === 'user' || binding.serviceManager === 'node') && String(process.getuid!()) !== binding.owner) throw new Error('command must run as the installation owner')
}

export async function readBoundInstallation(root: string, profile: string): Promise<ManagedInstallation> {
  const canonicalRoot = await canonicalInstallationRoot(root, profile)
  const binding = checkBinding(JSON.parse(await boundedText(join(root, 'state', 'client-management.json'))))
  if (binding.root !== canonicalRoot || binding.profile !== profile || binding.platform !== process.platform) throw new Error('installation binding does not match this command')
  if (!isAbsolute(binding.serviceDirectory) || !isAbsolute(binding.commandPath)) throw new Error('installation paths must be absolute')
  await assertInstallationOwner(binding)
  const env = parseClientEnvironment(await boundedText(join(root, 'state', 'client.env')))
  if (env.ICODE_INSTALL_INSTANCE !== binding.instance) throw new Error('client instance does not match installation binding')
  if (env.ICODE_PROFILE !== binding.profile || env.ICODE_INSTALL_ROOT !== canonicalRoot) throw new Error('client environment does not match installation binding')
  const port = (key: string): number => {
    const value = env[key]
    if (!value || !/^[1-9][0-9]*$/.test(value) || Number(value) > 65535) throw new Error(`invalid client port: ${key}`)
    return Number(value)
  }
  const ports = { daemon: port('ICODE_DAEMON_PORT'), gateway: port('ICODE_UI_PORT'), core: port('ICODE_CORE_PORT') }
  if (new Set(Object.values(ports)).size !== 3) throw new Error('client ports must be distinct')
  return { root: canonicalRoot, profile: binding.profile, binding, ports,
    telemetry: { credential: env.ICODE_LOCAL_CREDENTIAL, nodeId: env.ICODE_NODE_ID, version: env.ICODE_COMPONENT_VERSION } }
}

export async function readInstallationLauncher(root: string): Promise<ClientPluginLauncher | undefined> {
  if (!isAbsolute(root)) throw new Error('an absolute installation root is required')
  let contents: string
  try { contents = await boundedText(join(root, 'state', 'client-management.json')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const binding = checkBinding(JSON.parse(contents))
  if (binding.root !== resolve(root) || binding.platform !== process.platform) throw new Error('installation binding does not match this root')
  return {
    root: binding.root, profile: binding.profile, commandPath: binding.commandPath,
    invocation: {
      command: join(binding.root, binding.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node'),
      args: [join(binding.root, 'app/dist/deploy/platform-command.js'), binding.root, 'client-cli', 'cli/index.js', '--installation', binding.root, binding.profile],
    },
  }
}
