// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import type { Flow } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { containerInput } from '../../../../engineering/testing/container-input.js'

const exec = promisify(execFile)

export async function verifyLinuxInstallInContainer(flow: Flow) {
  const baseInput = containerInput('node:24.14.1-bookworm-slim')
  const root = process.cwd()
  const temporary = await mkdtemp(join(tmpdir(), 'icode-linux-install-container-'))
  const staged = join(temporary, 'source')
  const name = `icode-linux-install-${randomUUID()}`
  const image = `${name}:test`
  let built = false
  let created = false
  let failure: unknown
  const docker = async (...args: string[]) => {
    const result = await exec('docker', args, { timeout: 600_000, maxBuffer: 8 * 1024 * 1024 }).catch(error => {
      if (error.stdout) process.stdout.write(error.stdout)
      if (error.stderr) process.stderr.write(error.stderr)
      throw error
    })
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    return result.stdout.trim()
  }
  try {
    const deleted = new Set((await exec('git', ['ls-files', '--deleted', '-z'])).stdout.split('\0'))
    const files = (await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(path => path && !deleted.has(path))
    const artifacts = [...clientPlatformIds.map(id => `dist/components/${id}/artifact.json`), 'dist/platform/bom.json']
    const proof: Record<string, string> = {}
    for (const path of artifacts) proof[path] = createHash('sha256').update(await readFile(path)).digest('hex')
    for (const path of new Set([...files, ...artifacts])) {
      if (path.startsWith('/') || path.split('/').includes('..')) throw new Error(`unsafe staged path: ${path}`)
      const target = join(staged, path)
      await mkdir(dirname(target), { recursive: true })
      await cp(join(root, path), target, { dereference: false })
    }
    await writeFile(join(staged, 'native-inputs.json'), JSON.stringify(proof))
    await docker('build', '--build-arg', `ICODE_BASE_IMAGE=${baseInput.reference}`, '--tag', image, '--file', resolve('framework/tests/fixtures/client/linux-client-install/Dockerfile'), resolve('framework/tests/fixtures/client/linux-client-install'))
    built = true
    const reservedPorts = '38443,39443,45831-45833,46831-46833,47831-47833'
    await docker('create', '--name', name, '--init', '--cap-drop', 'ALL', '--cap-add', 'CHOWN',
      '--security-opt', 'no-new-privileges', '--sysctl', `net.ipv4.ip_local_reserved_ports=${reservedPorts}`, '--tmpfs', '/tmp:mode=1777', image)
    created = true
    await docker('start', name)
    await docker('exec', name, 'mkdir', '/workspace')
    await docker('cp', staged + '/.', name + ':/workspace')
    await docker('exec', name, 'chown', '-R', 'root:root', '/workspace')
    await docker('exec', '-w', '/workspace', name, 'node', '-e',
      `const fs=require('node:fs'),c=require('node:crypto'),a=require('node:assert/strict');a.equal(fs.readFileSync('/proc/sys/net/ipv4/ip_local_reserved_ports','utf8').trim(),${JSON.stringify(reservedPorts)});for(const [f,h] of Object.entries(JSON.parse(fs.readFileSync('native-inputs.json','utf8'))))a.equal(c.createHash('sha256').update(fs.readFileSync(f)).digest('hex'),h);console.log('Verified reserved fixture ports and all seven transported component/BOM inputs')`)
    await docker('exec', '-w', '/workspace', name, 'npm', 'ci', '--ignore-scripts', '--no-audit')
    const command = ['node', 'engineering/testing/run-tests.mjs', 'framework/tests/system/client/linux-client-install.test.ts']
    const runScope = async (scope: 'root' | 'user', dockerArgs: string[]) => {
      const evidence = join(temporary, scope)
      const containerEvidence = `/workspace/coverage/linux-${scope}`
      await docker('exec', name, 'mkdir', '-p', containerEvidence)
      if (scope === 'user') await docker('exec', name, 'chown', 'node:node', containerEvidence)
      const traces = [
        ['prod', processTrace(flow, evidence, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { stopped: { event: 'operation.completed', attributes: { name: 'client.install' } } } })],
        ['test', processTrace(flow, evidence, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { stopped: { event: 'operation.completed', attributes: { name: 'client.install' } } } })],
        ['fail', processTrace(flow, evidence, { name: 'client.install', componentId: 'installer', terminal: 'error', checkpoints: { stopped: { event: 'operation.failed', attributes: { name: 'client.install' } } } })],
      ] as const
      const execute = async () => {
        await docker('exec', ...dockerArgs,
          '-e', 'TMPDIR=/var/tmp', '-e', 'ICODE_RUN_LINUX_INSTALL_TESTS=true', '-e', `ICODE_LINUX_INSTALL_EVIDENCE=${containerEvidence}`,
          '-e', `ICODE_TRACE_AUDIT=${containerEvidence}/trace-audit.json`,
          '-e', `ICODE_LINUX_INSTALL_PROD_TRACEPARENT=${traces[0][1].env.ICODE_INSTALL_TRACEPARENT}`,
          '-e', `ICODE_LINUX_INSTALL_TEST_TRACEPARENT=${traces[1][1].env.ICODE_INSTALL_TRACEPARENT}`,
          '-e', `ICODE_LINUX_INSTALL_FAIL_TRACEPARENT=${traces[2][1].env.ICODE_INSTALL_TRACEPARENT}`,
          '-w', '/workspace', name, ...command)
        await mkdir(evidence, { recursive: true })
        await docker('cp', `${name}:/workspace/coverage/linux-${scope}/.`, evidence)
      }
      await traces[0][1].operation.checkpoint('stopped', async (rootAssert) => {
        await traces[1][1].operation.checkpoint('stopped', async (testAssert) => {
          await traces[2][1].operation.checkpoint('stopped', async (failAssert) => {
            await execute()
            await failAssert.doesNotReject(traces[2][1].collect())
          })
          await testAssert.doesNotReject(traces[1][1].collect())
        })
        await rootAssert.doesNotReject(traces[0][1].collect())
      })
    }
    await runScope('root', [])
    await runScope('user', ['-u', 'node', '-e', 'HOME=/home/node'])
  } catch (error) {
    failure = error
  }
  const errors: unknown[] = failure === undefined ? [] : [failure]
  if (created && failure !== undefined) {
    try { await docker('logs', name) } catch (error) { errors.push(error) }
    try { await docker('exec', name, 'node', '--input-type=module', '-e', `
      import { readFile } from 'node:fs/promises';
      const owned = new Set([45831,45832,45833,46831,46832,46833,47831,47832,47833]);
      const rows = (await readFile('/proc/net/tcp','utf8')).trim().split('\\n').slice(1).map(line => line.trim().split(/\\s+/));
      console.log('Native fixture TCP states', JSON.stringify(rows.filter(row => owned.has(parseInt(row[1].split(':')[1],16))).map(row => ({ local: row[1], remote: row[2], state: row[3], inode: row[9] }))));
    `) } catch (error) { errors.push(error) }
  }
  if (created) { try { await docker('rm', '--force', name) } catch (error) { errors.push(error) } }
  if (built) { try { await docker('image', 'rm', image) } catch (error) { errors.push(error) } }
  try { await rm(temporary, { recursive: true }) } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'Linux installation container verification or cleanup failed')
}
