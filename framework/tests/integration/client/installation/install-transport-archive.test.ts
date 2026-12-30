// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { processTrace } from '../../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { extractInstaller, runChrysCommand } from '../../../../../business/domain/agent-adapter-icode/src/client/runtime.js'
const exec = promisify(execFile)
if (process.platform !== 'win32') flowTest('POSIX bootstrap archive preflight accepts internal Node links and rejects escaping paths, links and file ancestors', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-transport-archive-'))
  try {
    const installer = await readFile(new URL('../../../../client/installation/src/install.sh', import.meta.url), 'utf8')
    const traceMatch = /^trace_enabled=false\n[\s\S]*?^trace_end\(\) \{[\s\S]*?^\}\n/m.exec(installer)
    if (!traceMatch) throw new Error('missing native bootstrap trace helpers in install.sh')
    const nativeTrace = traceMatch[0]
    const fnMatch = /^validate_transport_archive\(\) \{[\s\S]*?^\}\n/m.exec(installer)
    if (!fnMatch) throw new Error('missing validate_transport_archive function in install.sh')
    const fn = fnMatch[0]
    const script = join(root, 'validate.sh')
    await writeFile(script, `set -eu\n${nativeTrace}\nroot=$1\nprofile=test\ntrace_begin client.install\ntrap 'status=$?; trace_end "$status"' EXIT\ntmp=$1\n${fn}\nvalidate_transport_archive "$2" "$3"\n`)
    const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { preflight: { event: 'client.install.archive.preflight' } } })
    await traced.operation.checkpoint('preflight', async (assert: Assertions) => {
    const source = join(root, 'source')
    await mkdir(join(source, 'node/bin'), { recursive: true })
    await mkdir(join(source, 'node/lib'), { recursive: true })
    await writeFile(join(source, 'node/lib/npm.js'), 'npm')
    await symlink('../lib/npm.js', join(source, 'node/bin/npm'))
    const tar = join(root, 'node.tar')
    await exec('tar', ['-cf', tar, '-C', source, 'node'])
    await exec('sh', [script, root, tar, 'tar'], { env: traced.env })
    await traced.collect()
    await rm(join(source, 'node/bin/npm'))
    await symlink('../../../outside', join(source, 'node/bin/npm'))
    await exec('tar', ['-cf', tar, '-C', source, 'node'])
    await assert.rejects(exec('sh', [script, root, tar, 'tar']), /unsafe bootstrap archive/)
    await exec('python3', ['-c', `import zipfile,sys
from pathlib import Path
root=Path(sys.argv[1])
for i,names in enumerate([['../outside'],['/absolute'],['C:relative'],['same','same'],['file','file/child'],['dist/core.js']]):
 with zipfile.ZipFile(root/(str(i)+'.zip'),'w') as z:
  for name in names:
   entry=zipfile.ZipInfo(name);entry.external_attr=0o100644<<16;z.writestr(entry,'fixture')
`, root])
    for (let i = 0; i < 5; i++) await assert.rejects(exec('sh', [script, root, join(root, `${i}.zip`), 'zip']), /unsafe bootstrap archive/)
    await exec('sh', [script, root, join(root, '5.zip'), 'zip'])
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') flowTest('Windows bootstrap ZIP preflight rejects unsafe archive entries', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-windows-archive-trace-'))
  const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { preflight: { event: 'client.install.archive.preflight' } } })
  try { await traced.operation.checkpoint('preflight', async (assert: Assertions) => {
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      resolve('operations/tests/fixtures/applications/deployment/windows-install-archive.ps1'), '-Installer', resolve('framework/client/installation/src/install.ps1'), '-EvidenceRoot', root], { timeout: 30_000, env: traced.env })
    await traced.collect()
    assert.match(result.stdout, /PASS Windows archive validation/)
  }) } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') flowTest('Windows Chrys extraction uses system tar despite a conflicting PATH executable', { category: 'business',  timeout: 30_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-tar-'))
  const observed = observedTestContext('windows-chrys-extract-test')
  const path = process.env.PATH
  try {
    const source = join(root, '安装 source')
    const impostor = join(root, 'impostor')
    await mkdir(source)
    await mkdir(impostor)
    await writeFile(join(source, 'chrys.exe'), 'archive fixture')
    const archive = join(source, 'a'.repeat(64))
    await exec(join(process.env.SystemRoot!, 'System32', 'tar.exe'), ['-cf', 'a'.repeat(64), 'chrys.exe'], { cwd: source, timeout: 10_000 })
    await copyFile(process.execPath, join(impostor, 'tar.exe'))
    process.env.PATH = `${impostor};${path}`
    await observedOperation(flow, () => observed.records, { name: 'chrys.archive.extract', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      assert.notEqual((await runChrysCommand('tar', ['-tf', archive], { timeoutMs: 10_000 })).code, 0)
      const output = join(root, '解压 output')
      const launcher = await extractInstaller(archive, output, 'win32', join(root, 'extract.log'), undefined, observed.context.observe)
      assert.equal(await readFile(launcher, 'utf8'), 'archive fixture')
    })
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Chrys archive input preserves Unicode paths and closes handles on input or spawn failure', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-archive-input-'))
  const observed = observedTestContext('chrys-command-input-test')
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.command.run', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
    const input = join(root, '归档 input')
    const bytes = Buffer.from([0, 10, 13, 255, 128, 42])
    await writeFile(input, bytes)
    const logFile = join(root, 'command.log')
    const result = await runChrysCommand(process.execPath, ['-e', 'console.log(require("node:fs").readFileSync(0).toString("hex"))'], { inputFile: input, logFile, timeoutMs: 10_000, trace: observed.context.observe })
    assert.equal(result.code, 0)
    assert.equal(result.output.trim(), bytes.toString('hex'))
    const marker = join(root, 'must-not-launch')
    await assert.rejects(runChrysCommand(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1],"launched")', marker], {
      inputFile: join(root, 'missing'), logFile, timeoutMs: 10_000,
    }), { code: 'ENOENT' })
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    await assert.rejects(runChrysCommand(join(root, 'missing-command'), [], { inputFile: input, logFile, timeoutMs: 10_000 }), { code: 'ENOENT' })
    await rm(input)
    await rm(logFile)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})
