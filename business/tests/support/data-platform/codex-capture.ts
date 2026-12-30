// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedSessionCaptureCommand, type SessionCaptureSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionExportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { checkedSessionSnapshotCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { listCodexCaptureSessions, locateCodexRollout } from '../../../domain/agent-adapter-codex/src/client/rollout-locator.js'
import { CodexSessionExports } from '../../../domain/agent-adapter-codex/src/client/session-export.js'
import { captureCodexText, extractCodexSnapshot, inspectCodexSnapshot } from '../../../domain/agent-adapter-codex/src/client/session-snapshot.js'

export function codexCapturePeer(sessionsRoot: string, configured = false) {
  const owner = { adapterId: 'codex', instanceId: configured ? 'capture-root:fixture' : 'codex-cli-1', environment: 'local' as const }
  const format = 'codex-rollout-jsonl'
  const source: SessionCaptureSource = {
    owner, sessionsRoot, adapterName: 'Codex', canonicalToolId: 'codex', snapshotFormats: [format],
    supportsCaptureList: true, supportsCaptureText: true, supportsExport: true, supportsImport: !configured, sessionIdFormat: 'uuid',
  }
  const exports = new CodexSessionExports()
  const call = async (pluginId: string, input: unknown) => {
    const { action } = input as { action: string }
    if (pluginId !== 'agent-management') throw new Error(`Unexpected peer call: ${pluginId}:${action}`)
    if (action.startsWith('session.capture.')) {
      const command = checkedSessionCaptureCommand(input)
      if (command.action === 'session.capture.sources') {
        const root = command.configuredRoot
        if (configured ? root?.format !== format || root.sessionsRoot !== sessionsRoot : root !== undefined) {
          throw new Error('Unexpected configured sessions root')
        }
        return { sources: [source] }
      }
      if (command.owner.instanceId !== owner.instanceId) throw new Error('Unexpected capture owner')
      if (command.action === 'session.capture.list') return listCodexCaptureSessions(sessionsRoot, command)
      return captureCodexText(await locateCodexRollout(sessionsRoot, command.sessionId), command)
    }
    if (action.startsWith('session.export.')) {
      const { owner: selected, ...command } = checkedSessionExportCommand(input)
      if (selected.instanceId !== owner.instanceId) throw new Error('Unexpected export owner')
      const result = await exports.call('agent-management', sessionsRoot, command, owner)
      return command.action === 'session.export.capabilities' ? { ...result, supportsCaptureList: true, source: { nativeOwner: owner, sessionsRoot } } : result
    }
    if (action.startsWith('session.snapshot.')) {
      const command = checkedSessionSnapshotCommand(input)
      if (command.action === 'session.snapshot.extract') return extractCodexSnapshot(command.filePath, command)
      if (command.action === 'session.snapshot.inspect') return inspectCodexSnapshot(command.filePath)
    }
    throw new Error(`Unexpected Codex action: ${action}`)
  }
  return { call, source, close: () => exports.close() }
}
