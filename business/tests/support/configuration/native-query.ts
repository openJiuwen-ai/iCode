// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { mkdir, writeFile, appendFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configurationQueryFixture } from './query-fixture.js'
import { createTestDatabase } from '../../../../engineering/testing/service-pg.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { taskConfigurationCli, executeConfigurationCli } from '../../../domain/team-collaboration/src/client/task-configuration-cli.js'
import { collaborationCommands, executeWorkflowCli } from '../../../domain/collaboration-workflow/src/client/cli.js'
if (process.argv.length !== 3 || !isAbsolute(process.argv[2])) throw new Error('Usage: node --import tsx business/tests/support/configuration/native-query.ts /absolute/new-fixture-directory')
const folder = process.argv[2]
await mkdir(folder, { mode: 0o700 })
const database = process.env.ICODE_TEST_PG_RUN ? undefined : await createTestDatabase()
if (database) Object.assign(process.env, database.environment)
const fixture = await configurationQueryFixture().catch(async error => {
  await database?.close()
  throw error
})
const registry = new CliRegistry(), backendLog = join(folder, 'backend.jsonl')
for (const contribution of [...taskConfigurationCli, ...collaborationCommands].filter(item => item.effect === 'read')) registry.register({
  definition: { ...contribution.definition, path: ['business', ...contribution.definition.path] }, documentation: contribution.documentation,
  async execute(values) {
    const forward = async (command: unknown) => {
      await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'business', action: (command as { action: string }).action }) + '\n')
      const start = fixture.peers.length
      try { return (command as { action: string }).action === 'task.configuration.effective' ? await fixture.effective(command) : (command as { action: string }).action.startsWith('task.configuration.') ? await fixture.config(command) : await fixture.workflow(command) }
      finally { for (const action of fixture.peers.slice(start)) await appendFile(backendLog, JSON.stringify({ at: new Date().toISOString(), kind: 'peer', action }) + '\n') }
    }
    const result = contribution.action.startsWith('task-configuration.') ? await executeConfigurationCli({ action: contribution.action as 'task-configuration.cli.read', values }, forward) : await executeWorkflowCli(contribution.action, values, { source: async () => { throw new Error('read-only fixture') }, json: async () => { throw new Error('read-only fixture') }, call: forward })
    return { exitCode: result.status === 'ok' ? 0 : result.status === 'unknown' ? 3 : 1, value: result }
  },
})
const server = createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/cli') { response.writeHead(404); response.end(); return }
    let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 100000) throw new Error('request too large') }
    const args = JSON.parse(body); if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw new Error('argv required')
    const result = await registry.run(args, 'teams'); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result))
  } catch (error) { response.writeHead(400); response.end(JSON.stringify({ exitCode: 1, value: { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : String(error) } } })) }
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port, cli = join(folder, 'teams-cli'), proxy = join(folder, 'client.mjs')
await writeFile(proxy, `const response=await fetch('http://127.0.0.1:${port}/cli',{method:'POST',body:JSON.stringify(process.argv.slice(2))});const result=await response.json();console.log(JSON.stringify(result.value));process.exitCode=result.exitCode;`)
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
await writeFile(cli, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(proxy) + ' "$@"\n', { mode: 0o700 })
const context = { contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'project-a' }, authority: { subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, source: { sessionId: 'native-fixture', cwd: folder, owner: { adapterId: 'chrys', instanceId: '/explicit/icode', environment: 'local' } }, locator: { requestId: 'fixture', componentId: 'team-collaboration' } }
await writeFile(join(folder, 'fixture.json'), JSON.stringify({ cli, context, backendLog, skill: fileURLToPath(new URL('../../../../.agents/skills/teams-configuration/SKILL.md', import.meta.url)), note: 'Production owner parsers/services and real random-schema PG, controlled authorization fixture. Does not prove installed host, restricted preparation or global discovery.' }, null, 2))
console.log(JSON.stringify({ fixture: join(folder, 'fixture.json') }))
const stop = async () => {
  try {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await fixture.close()
  } finally { await database?.close() }
}
process.once('SIGTERM', () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
process.once('SIGINT', () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1) }) })
