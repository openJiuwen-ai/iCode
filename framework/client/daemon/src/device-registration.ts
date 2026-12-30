// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { activePlatformComponent } from '../../installation/src/platform-component-store.js'

export interface PendingDeviceIdentity {
  serverUrl: string
  credential: string
  pendingNodeId: string
  pendingNodeCredential: string
  nodeHostname: string
  nodePlatform?: string
  dataDir: string
}

export interface DeviceRegistrationResult {
  nodeId: string
  userId: string
  username: string
}

export async function promotePendingDeviceRegistration(
  identity: PendingDeviceIdentity,
  claimToken: string,
): Promise<DeviceRegistrationResult> {
  const registration = await fetch(`${identity.serverUrl.replace(/\/$/, '')}/api/nodes/register-account`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nodeId: identity.pendingNodeId,
      hostname: identity.nodeHostname,
      platform: identity.nodePlatform,
      credential: identity.pendingNodeCredential,
      claimToken,
    }),
  })
  if (!registration.ok) throw new Error(`Control rejected device registration (${registration.status})`)
  const result = await registration.json() as { nodeId?: string; userId?: string; username?: string }
  if (result.nodeId !== identity.pendingNodeId || typeof result.userId !== 'string' || !result.userId || typeof result.username !== 'string' || !result.username) {
    throw new Error('invalid device registration response')
  }
  const environmentFile = join(identity.dataDir, 'client.env')
  const values: Record<string, string> = Object.create(null)
  for (const line of (await readFile(environmentFile, 'utf8')).split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, separator)
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(values, key)) {
      throw new Error('invalid or duplicate client environment entry')
    }
    values[key] = line.slice(separator + 1)
  }
  if (values.ICODE_SERVER_URL !== identity.serverUrl
    || values.ICODE_LOCAL_CREDENTIAL !== identity.credential
    || values.ICODE_PENDING_NODE_ID !== identity.pendingNodeId
    || values.ICODE_PENDING_NODE_CREDENTIAL !== identity.pendingNodeCredential
    || values.ICODE_NODE_ID
    || values.ICODE_NODE_CREDENTIAL) {
    throw new Error('pending device identity differs from client environment')
  }
  delete values.ICODE_PENDING_NODE_ID
  delete values.ICODE_PENDING_NODE_CREDENTIAL
  values.ICODE_NODE_ID = identity.pendingNodeId
  values.ICODE_NODE_CREDENTIAL = identity.pendingNodeCredential
  const temporary = `${environmentFile}.tmp-register-${process.pid}`
  try {
    await writeFile(temporary, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600, flush: true })
    await rename(temporary, environmentFile)
  } finally {
    await rm(temporary, { force: true })
  }
  return { nodeId: result.nodeId, userId: result.userId, username: result.username }
}

export async function prepareBootstrapUninstall(options: {
  installRoot?: string
  dataDir?: string
  remote: boolean
  serverUrl?: string
  nodeCredential?: string
}): Promise<NodeJS.Timeout> {
  if (!options.installRoot) throw new Error('client was not installed by the bootstrap installer')
  const stateDir = options.dataDir ?? join(options.installRoot, 'state')
  const installer = await activePlatformComponent(stateDir, 'client-installer')
  const name = process.platform === 'win32' ? 'uninstall.ps1' : 'uninstall.sh'
  const contents = await readFile(join(installer.directory, 'deploy', name), 'utf8')
  if (options.remote) {
    const response = await fetch(`${options.serverUrl!.replace(/\/$/, '')}/api/node/uninstall`, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.nodeCredential}` },
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) throw new Error(`server rejected uninstall (${response.status})`)
  }
  const script = join(stateDir, `uninstall-${process.pid}-${Date.now()}.${process.platform === 'win32' ? 'ps1' : 'sh'}`)
  await mkdir(dirname(script), { recursive: true })
  await writeFile(script, contents, { mode: 0o700 })
  return setTimeout(() => {
    const command = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Root', options.installRoot!]
      : [script, '--root', options.installRoot!]
    spawn(command, args, {
      ...(process.platform === 'win32' ? {} : { detached: true }),
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ICODE_INSTALLER_SHA256: installer.sha256 },
    }).unref()
  }, 250)
}
