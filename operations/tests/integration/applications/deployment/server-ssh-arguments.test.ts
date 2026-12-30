// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'

const exec = promisify(execFile)
const installer = resolve('operations/applications/deployment/install/server/deploy-server-stack.sh')

async function fixture(mode: 'installation' | 'materials' | 'retained' | 'retained-materials', profile: 'test' | 'main' = 'test') {
  const root = await mkdtemp(join(tmpdir(), 'server-ssh-contract-'))
  const bin = join(root, 'bin'), payload = join(root, 'payload'), calls = join(root, 'calls.jsonl'), sshCalls = join(root, 'ssh.jsonl')
  await mkdir(bin); await mkdir(payload)
  await writeFile(calls, ''); await writeFile(sshCalls, '')
  await writeFile(join(payload, 'install-server.js'), `
const fs = require('fs');
if (!process.execArgv.includes('--use-openssl-ca')) throw Error('remote installer must use host CA trust');
const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
if (args.includes('--runtime-archive')) {
  if (fs.readFileSync(option('--runtime-archive'), 'utf8') !== 'runtime bytes' ||
      JSON.parse(fs.readFileSync(option('--runtime-manifest'), 'utf8')).componentId !== 'server-runtime') throw Error('runtime upload was not preserved');
}
fs.appendFileSync(process.env.SSH_CONTRACT_CALLS, JSON.stringify(args) + '\\n');
if (process.env.SSH_CONTRACT_FAILURE === 'installer') { console.error('controlled installer failure'); process.exit(19); }
`)
  const packageFile = join(root, 'package with spaces.zip')
  await exec('zip', ['-q', packageFile, 'install-server.js'], { cwd: payload })
  const manifest = { componentId: mode !== 'installation' ? 'server-deployment' : 'server-install', version: mode !== 'installation' ? '1.0.0' : '2.0.0-test.1',
    hostApi: mode !== 'installation' ? 'server-deployment-v1' : 'server-install-v1', artifact: mode !== 'installation' ? 'server-deployment.zip' : 'server-install.zip',
    sha256: createHash('sha256').update(await readFile(packageFile)).digest('hex') }
  await writeFile(`${packageFile}.manifest.json`, JSON.stringify(manifest))
  const runtime = join(root, "runtime with spaces ' and $.zip")
  await writeFile(runtime, 'runtime bytes'); await writeFile(`${runtime}.manifest.json`, JSON.stringify({ componentId: 'server-runtime' }))
  const config = join(root, 'private stack.env'); await writeFile(config, 'private fixture configuration')
  const scripts = {
    ssh: `#!${process.execPath}
const fs = require('fs'), { spawnSync } = require('child_process');
const args = process.argv.slice(3);
fs.appendFileSync(process.env.SSH_CONTRACT_SSH_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'sh' && args[1] === '-s') {
  const directory = args[6], failure = process.env.SSH_CONTRACT_FAILURE;
  if (failure === 'missing-mode') args.pop();
  if (failure === 'invalid-mode') args[args.length - 1] = 'unknown';
  if (failure === 'empty-mode') args[args.length - 1] = '';
  if (failure === 'extra-argument') args.push('unexpected');
  if (failure === 'remote-digest') fs.appendFileSync(directory + '/package.zip', 'corruption');
  if (failure === 'remote-manifest') {
    const file = directory + '/manifest.json', manifest = JSON.parse(fs.readFileSync(file));
    manifest.componentId = 'unrelated'; fs.writeFileSync(file, JSON.stringify(manifest));
  }
}
const retained = args[0] === 'sh' && args.at(-2) === 'retained-materials';
const input = retained ? fs.readFileSync(0, 'utf8').replace('/opt/icode-teams/$environment/materials/$digest.zip', process.env.SSH_CONTRACT_RETAINED_MATERIALS) : undefined;
const child = spawnSync('/bin/sh', ['-c', args.join(' ')], { stdio: retained ? ['pipe', 'inherit', 'inherit'] : 'inherit', ...(retained ? { input } : {}) });
if (child.error) throw child.error;
process.exit(child.status === null ? 1 : child.status);
`,
    scp: `#!${process.execPath}
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), target = args.pop().split(':').slice(1).join(':');
fs.appendFileSync(process.env.SSH_CONTRACT_SSH_CALLS, JSON.stringify(['scp', ...args]) + '\\n');
for (const source of args) fs.copyFileSync(source, target.endsWith('/') ? path.join(target, path.basename(source)) : target);
`,
    docker: '#!/bin/sh\n[ "$*" = "compose version" ]\n',
  }
  for (const [name, source] of Object.entries(scripts)) { const file = join(bin, name); await writeFile(file, source); await chmod(file, 0o755) }
  const args = [installer, '--target', 'controlled-host', ...(mode === 'retained-materials' ? ['--retain-materials', `${packageFile}.manifest.json`] : ['--package', packageFile]), '--release', '2.0.0-test.1', '--environment', profile, '--config', config,
    ...(mode === 'materials' ? ['--runtime', runtime] : mode !== 'installation' ? ['--retain-runtime', `${runtime}.manifest.json`] : [])]
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SSH_CONTRACT_CALLS: calls, SSH_CONTRACT_SSH_CALLS: sshCalls, SSH_CONTRACT_RETAINED_MATERIALS: packageFile }
  return { root, packageFile, manifest, runtime, args, env,
    calls: async () => (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]),
    sshCalls: async () => (await readFile(sshCalls, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]),
    run: (extra: string[] = [], failure = '') => exec('sh', [...args, ...extra], { env: { ...env, SSH_CONTRACT_FAILURE: failure }, timeout: 15_000 }),
    close: () => rm(root, { recursive: true, force: true }) }
}

caseTest('server SSH deployment preserves full installation and materials modes after remote shell parsing', { category: 'harness', reason: 'Runs the deployment shell with real ZIP bytes and POSIX shell reparsing of the command string that OpenSSH sends; service commands and network transport are controlled.' }, async () => {
  for (const mode of ['installation', 'materials', 'retained', 'retained-materials'] as const) for (const profile of ['test', 'main'] as const) {
    const test = await fixture(mode, profile)
    try {
      const result = await test.run(['--dry-run', '--skip-pull'])
      checkpoint.match(result.stdout, /server release 2\.0\.0-test\.1 validated/)
      const calls = await test.calls(); checkpoint.equal(calls.length, 1)
      const args = calls[0]!, value = (name: string) => args[args.indexOf(name) + 1]
      checkpoint.equal(value('--environment'), profile); checkpoint.equal(value('--release'), '2.0.0-test.1')
      checkpoint.ok(args.includes('--dry-run')); checkpoint.ok(args.includes('--skip-pull'))
      checkpoint.match(value('--config')!, new RegExp(`^/tmp/icode-teams-${profile}-stack-[0-9]+\\.env$`))
      checkpoint.match(value('--archive')!, /^\/tmp\/icode-server-release\.2\.0\.0-test\.1\.[A-Za-z0-9]+\/package\.zip$/)
      checkpoint.equal(args.includes('--materials-manifest'), mode !== 'installation')
      checkpoint.equal(args.includes('--runtime-manifest'), mode !== 'installation')
      checkpoint.equal(args.includes('--runtime-archive'), mode === 'materials')
      const command = (await test.sshCalls()).find(call => call[0] === 'sh')!
      checkpoint.equal(command.length, 11); checkpoint.equal(command.at(-2), mode === 'installation' ? 'installation' : mode === 'retained-materials' ? mode : 'materials')
      checkpoint.equal(command.at(-1), mode === 'retained' || mode === 'retained-materials' ? 'retain' : 'archive')
      checkpoint.equal(args.includes('--retain-runtime'), mode === 'retained' || mode === 'retained-materials')
      if (mode === 'retained-materials') checkpoint.equal((await test.sshCalls()).some(call => call[0] === 'scp' && call.includes(test.packageFile)), false, 'unchanged materials package is never uploaded')
      checkpoint.ok(!command.includes(test.runtime), 'the local runtime path is never a remote argument')
      if (mode === 'materials') checkpoint.equal(value('--runtime-archive'), value('--archive')!.replace('package.zip', 'runtime.zip'))
      const installed = await test.run()
      checkpoint.match(installed.stdout, /server release 2\.0\.0-test\.1 installed/)
      const applyArgs = (await test.calls())[1]!
      checkpoint.ok(!applyArgs.includes('--dry-run')); checkpoint.ok(!applyArgs.includes('--skip-pull'))
    } finally { await test.close() }
  }
})

caseTest('retained deployment materials reject missing and corrupt original bytes before invoking the installer', { category: 'harness', reason: 'The production SSH shell reuses the host original archive and preserves its digest gate, without downloading a replacement.' }, async () => {
  const test = await fixture('retained-materials')
  try {
    await writeFile(test.packageFile, 'damaged original')
    await checkpoint.rejects(test.run(), error => /sha256 mismatch/.test((error as { stderr: string }).stderr))
    checkpoint.deepEqual(await test.calls(), [])
    await rm(test.packageFile)
    await checkpoint.rejects(test.run())
    checkpoint.deepEqual(await test.calls(), [])
  } finally { await test.close() }
})

caseTest('server SSH deployment rejects missing, empty, extra and invalid remote mode arguments before installation', { category: 'harness', reason: 'Runs the deployment shell with real ZIP bytes and POSIX shell reparsing of the command string that OpenSSH sends; service commands and network transport are controlled.' }, async () => {
  const test = await fixture('installation')
  try {
    for (const failure of ['missing-mode', 'empty-mode', 'extra-argument', 'invalid-mode']) {
      await checkpoint.rejects(test.run(['--dry-run'], failure), error => {
        const result = error as { code?: number; stderr?: string }
        return result.code === 2 && /requires eight remote arguments|invalid server deployment package mode|invalid runtime mode/.test(result.stderr ?? '')
      })
      checkpoint.deepEqual(await test.calls(), [])
    }
  } finally { await test.close() }
})

caseTest('server SSH deployment retains local and remote manifest and digest admission and propagates installer failure', { category: 'harness', reason: 'Runs the deployment shell with real ZIP bytes and POSIX shell reparsing of the command string that OpenSSH sends; service commands and network transport are controlled.' }, async () => {
  const test = await fixture('installation')
  try {
    for (const failure of ['remote-digest', 'remote-manifest']) {
      await checkpoint.rejects(test.run(['--dry-run'], failure), error => /sha256 mismatch|invalid server release manifest/.test((error as { stderr: string }).stderr))
      checkpoint.deepEqual(await test.calls(), [])
    }
    await checkpoint.rejects(test.run(['--dry-run'], 'installer'), error => {
      const result = error as { code: number; stderr: string; stdout: string }
      return result.code === 19 && /controlled installer failure/.test(result.stderr) && !/validated|installed/.test(result.stdout)
    })
    checkpoint.equal((await test.calls()).length, 1)
    const remoteCalls = (await test.sshCalls()).length
    await writeFile(`${test.packageFile}.manifest.json`, JSON.stringify({ ...test.manifest, version: '2.0.0-test.2' }))
    await checkpoint.rejects(test.run(), error => /invalid server release manifest/.test((error as { stderr: string }).stderr))
    checkpoint.equal((await test.sshCalls()).length, remoteCalls, 'invalid local manifest never starts SSH')
    await writeFile(`${test.packageFile}.manifest.json`, JSON.stringify({ ...test.manifest, sha256: '0'.repeat(64) }))
    await checkpoint.rejects(test.run(), error => /sha256 mismatch/.test((error as { stderr: string }).stderr))
    checkpoint.equal((await test.sshCalls()).length, remoteCalls, 'invalid local digest never starts SSH')
  } finally { await test.close() }
})

caseTest('server SSH deployment passes explicit --ssh-config to ssh and scp and rejects missing config files', {
  category: 'harness',
  reason: 'Verifies ephemeral test suite SSH config forwarding without modifying default SSH invocations.',
}, async () => {
  const test = await fixture('installation')
  try {
    const sshConfig = join(test.root, 'ephemeral.sshconfig')
    await writeFile(sshConfig, 'Host controlled-host\n  HostName 127.0.0.1\n')
    await checkpoint.rejects(test.run(['--ssh-config', join(test.root, 'missing.sshconfig')]), error => /missing ssh config/.test((error as { stderr: string }).stderr))
    const calls = await test.sshCalls()
    checkpoint.equal(calls.length, 0)
    const sshWrapper = join(test.root, 'bin', 'ssh')
    const scpWrapper = join(test.root, 'bin', 'scp')
    await writeFile(sshWrapper, `#!${process.execPath}
const fs = require('fs'), { spawnSync } = require('child_process');
const raw = process.argv.slice(2);
if (raw[0] !== '-F') throw Error('missing -F');
const args = raw.slice(3);
fs.appendFileSync(process.env.SSH_CONTRACT_SSH_CALLS, JSON.stringify(['ssh', raw[0], raw[1], ...args]) + '\\n');
const child = spawnSync('/bin/sh', ['-c', args.join(' ')], { stdio: 'inherit' });
process.exit(child.status === null ? 1 : child.status);
`)
    await writeFile(scpWrapper, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const raw = process.argv.slice(2);
if (raw[0] !== '-F') throw Error('missing -F on scp');
const args = raw.slice(2), target = args.pop().split(':').slice(1).join(':');
fs.appendFileSync(process.env.SSH_CONTRACT_SSH_CALLS, JSON.stringify(['scp', raw[0], raw[1], ...args]) + '\\n');
for (const source of args) fs.copyFileSync(source, target.endsWith('/') ? path.join(target, path.basename(source)) : target);
`)
    await chmod(sshWrapper, 0o755); await chmod(scpWrapper, 0o755)
    const result = await test.run(['--ssh-config', sshConfig, '--dry-run'])
    checkpoint.match(result.stdout, /server release 2\.0\.0-test\.1 validated/)
    const recorded = await test.sshCalls()
    checkpoint.ok(recorded.length > 0 && recorded.every(entry => entry[1] === '-F' && entry[2] === sshConfig))
  } finally { await test.close() }
})
