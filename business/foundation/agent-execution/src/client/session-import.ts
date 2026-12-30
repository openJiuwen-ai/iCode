// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions, ensurePrivateDirectory } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { checkedSessionImportCommand, type SessionImportCommand, type SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionInstance, SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { importDigest, readImportRecord, saveImportRecord } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

interface Saved { businessComponentId: string; authority: SessionImportReceipt['authority']; digest: string; owner: SessionOwner }
export class SessionImportCoordinator {
  private pending = new Map<string, Promise<unknown>>()
  constructor(private readonly config: ClientPluginConfig, private readonly registry: AgentAdapterRegistry) {}
  private async authority(call: CallClientPlugin): Promise<SessionImportReceipt['authority']> {
    if (!this.config.businessUrl || !this.config.device?.nodeId || this.config.device.pending) throw new Error('Native import requires a bound recipient account, service and device')
    const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' })), serviceBinding = new URL(this.config.businessUrl).href
    if (current.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) throw new Error('Native import recipient service changed')
    return { subject: current.subject, serviceBinding, deviceId: this.config.device.nodeId }
  }
  async call(businessComponentId: string, input: SessionImportCommand, instances: SessionInstance[], call: CallClientPlugin) {
    if (!['team-collaboration', 'session-management'].includes(businessComponentId)) throw new Error('Native import requires its declared sharing owner')
    const command = checkedSessionImportCommand(input), authority = await this.authority(call)
    const invoke = async (owner: SessionOwner, command: Record<string, unknown>, selected = false) => {
      const instance = instances.find(i => importDigest(i.owner) === importDigest(owner))
      if (!instance || instance.disabledReason || selected && !instance.selected) throw new Error('The exact recipient Agent installation is unavailable or changed')
      if (importDigest(await this.authority(call)) !== importDigest(authority)) throw new Error('Native import recipient account changed')
      return this.registry.invoke(call, owner.adapterId, command, instance.installation)
    }
    if (command.action === 'session.import.capabilities') return invoke(command.owner, { action: command.action }, true)
    if (command.expectedAuthority.subject !== authority.subject || command.expectedAuthority.serviceBinding !== authority.serviceBinding) throw new Error('Native import expected recipient account or service changed')
    const key = importDigest([businessComponentId, authority, command.requestId])
    await ensurePrivateDirectory(join(this.config.dataDir, 'session-import-jobs'))
    const directory = join(await realpath(this.config.dataDir), 'session-import-jobs'), path = join(directory, key + '.json')
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) throw new Error('Unsafe native import job directory')
    await assertOwnedPathPermissions(directory, true)
    const prior = this.pending.get(key)
    const task = (async () => {
      if (prior) await Promise.allSettled([prior])
      const release = await acquireProcessLock(path + '.lock')
      let saved: Saved | undefined
      try {
        saved = await readImportRecord<Saved>(path)
        if (saved && (saved.businessComponentId !== businessComponentId || importDigest(saved.authority) !== importDigest(authority))) throw new Error('Native import job identity changed')
        if (command.action === 'session.import.prepare') {
          const digest = importDigest(command)
          if (saved && saved.digest !== digest) throw new Error('idempotency-conflict: recipient import input changed')
          if (!saved) { saved = { businessComponentId, authority, digest, owner: command.owner }; await saveImportRecord(path, saved) }
        }
      } finally { release() }
      if (!saved) {
        if (command.action === 'session.import.get') return undefined
        throw new Error('Native import request has not been prepared')
      }
      return invoke(saved.owner, { action: command.action, job: { key, authority, command } }, command.action === 'session.import.prepare')
    })()
    this.pending.set(key, task)
    try { return await task } finally { if (this.pending.get(key) === task) this.pending.delete(key) }
  }
}
