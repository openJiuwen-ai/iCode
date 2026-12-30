// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { build } from 'esbuild'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

for (const [componentId, entry] of [['client-cli', 'cli/index.js'], ['client-installer', 'deploy/management-install.js']] as const) flowTest(`installed ${componentId} command selects the new version while an existing invocation keeps its original program`, { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-command-'))
  const dataDir = join(root, 'state'), dispatcher = join(root, 'command.mjs')
  let child: ReturnType<typeof spawn> | undefined
  let exited: Promise<unknown> | undefined
  try {
    await build({ entryPoints: ['framework/client/installation/src/platform-command.ts'], outfile: dispatcher, bundle: true, platform: 'node', format: 'esm', banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" } })
    const dispatcherSource = await readFile(dispatcher, 'utf8')
    const source = (version: string) => `import {writeFile,rename,access} from 'node:fs/promises';
      if(process.argv[2]==='hold') {
        await writeFile(process.argv[3]+'.tmp', '${version}');
        await rename(process.argv[3]+'.tmp', process.argv[3]);
        while(true) { try { await access(process.argv[4]); break } catch(e) { if(e.code!=='ENOENT') throw e; } await new Promise(r=>setTimeout(r,20)); }
      }
      console.log('${version}:'+process.env.ICODE_COMPONENT_VERSION);`
    const references: Array<Parameters<typeof stagePlatformComponent>[1]> = []
    for (const id of clientPlatformIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId: id, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[id].map(name => [name, Buffer.from(name === 'deploy/platform-command.js' ? dispatcherSource : id === componentId && name === entry ? source('1.0.0') : name === 'deploy/component-runner.js' ? 'console.log(process.env.ICODE_INSTALLER_SHA256 ?? "unpinned")' : 'export {};').toString('base64')])) }))
      const reference = { componentId: id, version: '1.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(dataDir, reference, bytes)
      references.push(reference)
    }
    await writePlatformInventory(dataDir, references)
    const invoke = async (commandEntry: string, version: string, argv: string[], check: (assert: Assertions, work: () => Promise<{stdout: string; stderr: string}>) => Promise<void>, extraEnv: Record<string, string> = {}, failure = false, shell?: string) => {
      const observation = processTrace(flow, root, { name: failure ? 'client.platform.resolve' : 'client.platform.invoke', terminal: failure ? 'error' : 'ok',
        attributes: failure ? {} : { entry: commandEntry },
        checkpoints: { result: { event: failure ? 'client.platform.resolve.rejected' : 'client.platform.result', attributes: failure ? { component: componentId } : { component: componentId, entry: commandEntry, version, exitCode: 0 } } } })
      await observation.operation.checkpoint('result', async (assert: Assertions) => {
        try { await check(assert, () => promisify(execFile)(shell ?? process.execPath, argv, { env: { ...observation.env, ...extraEnv } })) }
        finally { await observation.collect() }
      })
    }
    let pin: string | undefined
    const reads = join(root, 'artifact-reads'), probe = join(root, 'verification-probe.mjs')
    if (componentId === 'client-installer') {
      await writeFile(probe, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
        const open = fs.promises.open;
        fs.promises.open = async function(path, ...args) {
          if (String(path).endsWith('artifact.envelope.json') || String(path).endsWith('artifact.json')) fs.appendFileSync(${JSON.stringify(reads)}, String(path)+'\\n');
          return open.call(this, path, ...args);
        }; syncBuiltinESMExports();`)
      await invoke('--pin', '1.0.0', ['--import', probe, dispatcher, root, componentId, '--pin'], async (assert: Assertions, work) => {
        pin = (await work()).stdout.trim()
        assert.equal(pin, references.find(reference => reference.componentId === 'client-installer')!.sha256)
        assert.equal((await readFile(reads, 'utf8')).trim().split('\n').length, 2,
          'pin executes the selected dispatcher and both versions verify before candidate startup is accepted')
      })
    }
    const previous = processTrace(flow, root, { name: 'client.platform.invoke', terminal: 'ok', attributes: { entry }, checkpoints: {
      selected: { event: 'client.platform.selected', attributes: { component: componentId, entry, version: '1.0.0' } },
      finished: { event: 'client.platform.result', attributes: { component: componentId, entry, version: '1.0.0', exitCode: 0 } },
    } })
    const ready = join(root, 'ready'), release = join(root, 'release')
    child = spawn(process.execPath, [dispatcher, root, componentId, entry, 'hold', ready, release], { stdio: ['ignore', 'pipe', 'pipe'], env: previous.env })
    exited = once(child, 'exit')
    let output = ''
    child.stdout!.on('data', chunk => { output += chunk })
    await previous.operation.checkpoint('selected', async (checkpoint: Assertions) => {
      const deadline = Date.now() + 5000
      while (true) {
        try { checkpoint.equal(await readFile(ready, 'utf8'), '1.0.0'); break } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '2.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(name => [name, Buffer.from(name === 'deploy/platform-command.js' ? 'console.error("selected dispatcher 2");\n' + dispatcherSource : name === entry ? source('2.0.0') : ['deploy/posix-start.sh', 'deploy/posix-desktop.sh'].includes(name) ? 'echo selected-native-2\n' : 'export {};').toString('base64')])) }))
      const selected = { componentId, version: '2.0.0', sha256: sha256(bytes) }
      await stagePlatformComponent(dataDir, selected, bytes)
      await writePlatformInventory(dataDir, references.map(item => item.componentId === componentId ? selected : item))
      checkpoint.equal(child!.exitCode, null)
    })
    await invoke(entry, '2.0.0', [dispatcher, root, componentId, entry], async (checkpoint: Assertions, work) => {
      const next = await work()
      checkpoint.equal(next.stdout.trim(), '2.0.0:2.0.0')
      if (pin) checkpoint.match(next.stderr, /selected dispatcher 2/)
    })
    if (pin) {
      await writeFile(reads, '')
      const pathArgs = ['--import', probe, dispatcher, root, componentId, '--path', 'deploy/posix-start.sh']
      let native = ''
      await invoke('--path', '2.0.0', pathArgs, async (checkpoint: Assertions, work) => {
        native = (await work()).stdout.trim()
        checkpoint.equal((await readFile(reads, 'utf8')).trim().split('\n').length, 1, 'a native path query verifies the complete artifact once')
        checkpoint.equal(await readFile(native, 'utf8'), 'echo selected-native-2\n')
      })
      await invoke('--path', '1.0.0', pathArgs, async (checkpoint: Assertions, work) => {
        const pinnedNative = (await work()).stdout.trim()
        checkpoint.notEqual(native, pinnedNative)
        checkpoint.equal((await readFile(reads, 'utf8')).trim().split('\n').length, 2, 'a new query independently verifies its pinned artifact')
      }, { ICODE_INSTALLER_SHA256: pin })
      await invoke('--path', '', [dispatcher, root, componentId, '--path', '../outside.sh'], async (checkpoint: Assertions, work) => { await checkpoint.rejects(work(), /invalid installed platform command/) }, {}, true)
      if (process.platform !== 'win32') {
        await mkdir(join(root, 'runtime/bin'), { recursive: true })
        await symlink(process.execPath, join(root, 'runtime/bin/node'))
        await mkdir(join(root, 'app/dist/deploy'), { recursive: true })
        await cp(dispatcher, join(root, 'app/dist/deploy/platform-command.js'))
        await writeFile(join(root, 'app/package.json'), '{"type":"module"}')
        for (const entry of ['posix-start.sh', 'posix-desktop.sh']) {
          const wrapper = join(root, 'app/dist/deploy', entry)
          await cp('framework/client/installation/src/' + entry, wrapper)
          await invoke('--path', '2.0.0', [wrapper, 'client-daemon'], async (checkpoint: Assertions, work) => {
            checkpoint.equal((await work()).stdout.trim(), 'selected-native-2')
          }, { ICODE_INSTALL_ROOT: root, ICODE_INSTALLER_SHA256: '' }, false, '/bin/sh')
        }
      }
      await invoke(entry, '1.0.0', [dispatcher, root, componentId, entry], async (checkpoint: Assertions, work) => {
        checkpoint.equal((await work()).stdout.trim(), '1.0.0:1.0.0')
      }, { ICODE_INSTALLER_SHA256: pin })
      await invoke('deploy/component-runner.js', '1.0.0', [dispatcher, root, componentId, 'deploy/component-runner.js'], async (checkpoint: Assertions, work) => {
        checkpoint.equal((await work()).stdout.trim(), 'unpinned')
      }, { ICODE_INSTALLER_SHA256: pin })
      await invoke(entry, '', [dispatcher, root, componentId, entry], async (checkpoint: Assertions, work) => {
        await checkpoint.rejects(work(), /invalid platform artifact address/)
      }, { ICODE_INSTALLER_SHA256: 'invalid' }, true)
    }
    await previous.operation.checkpoint('finished', async (checkpoint: Assertions) => {
      try {
        await writeFile(release, '')
        await exited
        checkpoint.equal(child!.exitCode, 0)
        checkpoint.equal(output.trim(), '1.0.0:1.0.0')
      } finally { await previous.collect() }
    })
    if (pin) {
      const installer = join(dataDir, 'platform-artifacts/client-installer', pin)
      await writeFile(join(installer, 'deploy/windows-start.ps1'), 'corrupted launcher')
      await invoke('--pin', '', [dispatcher, root, componentId, '--pin'], async (checkpoint: Assertions, work) => {
        await checkpoint.rejects(work(), /stored platform component file mismatch/)
      }, { ICODE_INSTALLER_SHA256: pin }, true)
      await invoke('--path', '', [dispatcher, root, componentId, '--path', 'deploy/windows-start.ps1'], async (checkpoint: Assertions, work) => {
        await checkpoint.rejects(work(), /stored platform component file mismatch/)
      }, { ICODE_INSTALLER_SHA256: pin }, true)
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('installer pin rejects a verified candidate whose dispatcher cannot start', { category: 'harness', reason: 'Executes the real bootstrap dispatcher against a digest-verified candidate that throws; pin is also the upgrade startup preflight.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-installer-pin-')), dispatcher = join(root, 'command.mjs')
  try {
    await build({ entryPoints: ['framework/client/installation/src/platform-command.ts'], outfile: dispatcher, bundle: true, platform: 'node', format: 'esm', banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" } })
    const artifact = Buffer.from(JSON.stringify({ componentId: 'client-installer', version: '3.0.0', files: Object.fromEntries(clientPlatformFiles['client-installer'].map(name => [name,
      Buffer.from(name === 'deploy/platform-command.js' ? 'throw new Error("candidate-installer-cannot-start")' : 'export {};').toString('base64'),
    ])) }))
    const digest = sha256(artifact)
    await stagePlatformComponent(join(root, 'state'), { componentId: 'client-installer', version: '3.0.0', sha256: digest }, artifact)
    await checkpoint.rejects(promisify(execFile)(process.execPath, [dispatcher, root, 'client-installer', '--pin'], {
      env: { ...process.env, ICODE_INSTALLER_SHA256: digest },
    }), /candidate-installer-cannot-start/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
