// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { isVerifiedDshVersion } from '../shared/verified-version.js'
import type { AgentEnvironmentSnapshot } from '@icode-teams/plugin-sdk/node/local-terminal'
import { DshNativeSessions } from './native-sessions.js'
import { inspectDshRuntime } from './runtime.js'
import { dshSessionsRoot, locateDshSessionFile, readDshHeaderSummary } from './session-locator.js'

const conversation = [
  "import { createInterface } from 'node:readline';",
  "import { spawnSync } from 'node:child_process';",
  "const input = createInterface({ input: process.stdin, output: process.stdout, prompt: 'DSH > ' });",
  "const [command, ...args] = process.argv.slice(1);",
  "input.prompt();",
  "input.on('line', line => {",
  "  if (line.trim() === '/exit') return input.close();",
  "  if (line.trim()) {",
  "    const result = spawnSync(command, args, { input: line, stdio: ['pipe', 'inherit', 'inherit'] });",
  "    if (result.error) throw result.error;",
  "    if (result.status !== 0) throw new Error('DSH exited: ' + (result.signal ?? result.status));",
  "  }",
  "  input.prompt();",
  "});",
].join(' ')

export async function dshWorkRuntime(snapshot: AgentEnvironmentSnapshot) {
  const { root, entry, target, version, launch } = await inspectDshRuntime(snapshot.env)
  const locate = async (sessionId: string) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(sessionId)) throw new Error('Invalid DSH session ID')
    const file = await locateDshSessionFile(dshSessionsRoot(root), sessionId)
    if (!file) return undefined
    const header = await readDshHeaderSummary(file)
    if (header?.sessionId !== sessionId || !header.cwd) throw new Error('Invalid DSH project session')
    return { file, cwd: header.cwd }
  }
  return {
    id: 'dsh', name: 'DeepSeek Harness', entry, target, version, configRoot: root, binding: launch.binding, environment: snapshot.env,
    supported: isVerifiedDshVersion(version),
    configFiles: ['acp', 'headless'].map(profile => join(root, 'profiles', profile, 'cordis.patch.yml')),
    locate,
    async create(cwd: string) {
      const client = new DshNativeSessions(launch.command, version, launch.args, snapshot.env, launch.env)
      try {
        const created = await client.call({ action: 'native.create', cwd })
        return created.session.id
      } finally { await client.dispose() }
    },
    terminal(sessionId: string) {
      return {
        kind: 'cli' as const, command: process.execPath,
        args: ['--input-type=module', '--eval', conversation, '--', launch.command, ...launch.args, 'headless', '--session-id', sessionId, '-'],
        environment: { ...(snapshot.source === 'windows' ? snapshot.patch.set : {}), ...launch.env, DSH_HOME: root }, unsetEnvironment: snapshot.source === 'windows' ? [...snapshot.patch.unset] : [],
      }
    },
  }
}
