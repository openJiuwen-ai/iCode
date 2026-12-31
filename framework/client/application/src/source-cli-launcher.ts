// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ClientPluginLauncher } from '../../../shared/plugin-contracts/client-service.js'

export interface SourceClientLauncher extends ClientPluginLauncher { sourceBinding?: { contractVersion: 1; coreOrigin: string } }
export function sourceClientLauncherPlan(dataDir: string, coreUrl: string) {
  const root = fileURLToPath(new URL('../../../../', import.meta.url)), directory = resolve(dataDir), entry = resolve(directory, 'source-client-cli.mjs')
  const commandPath = resolve(directory, process.platform === 'win32' ? 'icode-source.cmd' : 'icode-source'), url = new URL(coreUrl)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Source CLI requires the runner local Core origin')
  const loader = import.meta.resolve('tsx'), entryUrl = pathToFileURL(entry).href, cli = fileURLToPath(new URL('../../cli/src/index.ts', import.meta.url))
  const invocation = { command: process.execPath, args: ['--import', loader, '--import', entryUrl, cli] }
  const source = `import { readFile } from 'node:fs/promises';\nconst core = (await readFile(${JSON.stringify(resolve(directory, 'local-core-url'))}, 'utf8')).trim();\nif (new URL(core).origin !== ${JSON.stringify(url.origin)}) throw new Error('Source Core binding changed; restart the development runner');\nprocess.env.ICODE_CORE_URL = core;\nprocess.env.ICODE_LOCAL_CREDENTIAL = (await readFile(${JSON.stringify(resolve(directory, 'local-credential'))}, 'utf8')).trim();\nif (!process.env.ICODE_LOCAL_CREDENTIAL) throw new Error('Source Core credential is empty');\n`
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`, argv = [invocation.command, ...invocation.args]
  const rawPaths = [invocation.command, entry, cli]
  if (process.platform === 'win32' && (rawPaths.some(value => /["%!\r\n\0]/.test(value)) || argv.some(value => /["!\r\n\0]/.test(value)))) throw new Error('Source CLI path contains unsupported Windows command characters')
  const shell = process.platform === 'win32' ? `@${argv.map(value => `"${value.replaceAll('%', '%%')}"`).join(' ')} %*\r\n` : `#!/bin/sh\nexec ${argv.map(quote).join(' ')} "$@"\n`
  const launcher: SourceClientLauncher = { root, profile: 'source', commandPath, invocation, sourceBinding: { contractVersion: 1, coreOrigin: url.origin } }
  return { launcher, files: [[entry, source], [commandPath, shell]] as const }
}

export async function isCurrentSourceCli(launcher?: SourceClientLauncher): Promise<boolean> {
  const binding = launcher?.sourceBinding
  if (!launcher || !binding || Object.keys(binding).sort().join(',') !== 'contractVersion,coreOrigin' || binding.contractVersion !== 1 || typeof binding.coreOrigin !== 'string') return false
  const expected = sourceClientLauncherPlan(dirname(launcher.commandPath), binding.coreOrigin)
  if (launcher.root !== expected.launcher.root || launcher.profile !== 'source' || launcher.commandPath !== expected.launcher.commandPath || launcher.invocation.command !== expected.launcher.invocation.command || JSON.stringify(launcher.invocation.args) !== JSON.stringify(expected.launcher.invocation.args)) return false
  for (const [path, contents] of expected.files) if (await readFile(path, 'utf8') !== contents) throw new Error('Source CLI executable differs from its declared source binding')
  return true
}
