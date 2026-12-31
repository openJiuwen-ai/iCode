// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { currentInstallationOwner } from '../../../support/client/installation-owner.js'
import { localOperation } from '../../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { flowTest, caseTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readInstallationLauncher } from '../../../../client/application/src/bound-installation.js'
import { checkBinding, loadInstallation, parseClientEnvironment } from '../../../../client/installation/src/management/installation.js'

flowTest('installation metadata binds custom root, profile and ports independently of caller environment', { category: 'business' }, async flow => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode 管理 root-')))
  try {
  await mkdir(join(root, 'state'))
  const binding = {
    schemaVersion: 1, root, profile: 'test', platform: process.platform,
    scope: 'user',
    owner: await currentInstallationOwner(),
    serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin', 'icode-teams-test'),
  }
  const path = join(root, 'state', 'client-management.json')
  await writeFile(path, JSON.stringify(binding))
  const env = `ICODE_INSTALL_ROOT=${root}\nICODE_PROFILE=test\nICODE_DAEMON_PORT=46832\nICODE_UI_PORT=46833\nICODE_CORE_PORT=46831\n`
  await writeFile(join(root, 'state', 'client.env'), env)
  await localOperation(flow, root, 'client.installation.load', 'ok', async (assert: Assertions) => {
    assert.deepEqual((await loadInstallation(root, 'test')).ports, { daemon: 46832, gateway: 46833, core: 46831 })
  }, { profile: 'test', daemonPort: 46832, gatewayPort: 46833, corePort: 46831 }, 'client.installation.loaded')
  const rejects = (profile: string, expected: RegExp | ErrorConstructor | { code: string }) => localOperation(flow, root, 'client.installation.load', 'error', async (assert: Assertions) => {
    await assert.rejects(loadInstallation(root, profile), expected)
  }, { profile })
  const launcher=await readInstallationLauncher(root)
  if(!launcher)throw new Error('bound launcher missing')
  await localOperation(flow,root,'client.installation.load','error',async(assert:Assertions)=>{
    assert.equal(launcher.invocation.command,join(root,process.platform==='win32'?'runtime/node.exe':'runtime/bin/node'))
    assert.deepEqual(launcher.invocation.args,[join(root,'app/dist/deploy/platform-command.js'),root,'client-cli','cli/index.js','--installation',root,'test'])
    await writeFile(path,JSON.stringify({...binding,owner:process.platform==='win32'?'S-1-5-21-1-2-3-999999':'999999'}))
    await assert.rejects(loadInstallation(root,'test'),/installation owner/)
  },{profile:'test'})
  await writeFile(path,JSON.stringify(binding))
  await rejects('prod', /does not match/)
  await writeFile(join(root, 'state', 'client.env'), env.replace('ICODE_PROFILE=test', 'ICODE_PROFILE=prod'))
  await rejects('test', /environment does not match/)
  await writeFile(join(root, 'state', 'client.env'), env.replace('46831', '46833'))
  await rejects('test', /distinct/)
  await writeFile(path, '{broken')
  await rejects('test', SyntaxError)
  await rm(path)
  await rejects('test', { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }

})

caseTest('installation schema rejects unknown versions and invalid ownership instead of guessing', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const binding = { schemaVersion: 1, root: '/custom', profile: 'prod', platform: 'darwin', scope: 'user', owner: '501', serviceDirectory: '/agents', commandPath: '/bin/icode-teams' }
  checkpoint.deepEqual(checkBinding(binding), binding)
  for (const patch of [{ schemaVersion: 2 }, { profile: '' }, { owner: '-1' }, { scope: 'system' }, { root: '/root\nother' }, { extra: true }]) {
    checkpoint.throws(() => checkBinding({ ...binding, ...patch }))
  }
  for (const env of ['BROKEN', '1KEY=x', 'KEY=a\nKEY=b', 'KEY=bad\0']) checkpoint.throws(() => parseClientEnvironment(env), /invalid/)
  checkpoint.deepEqual({ ...parseClientEnvironment('KEY=a=b\r\nOTHER=a b\n') }, { KEY: 'a=b', OTHER: 'a b' })
})

caseTest('Windows binding requires a user SID and rejects SYSTEM bindings', { category: 'unit', reason: 'Validates the persisted Windows identity contract independently of OS permissions.' }, () => {
  const binding = { schemaVersion: 1, root: 'C:\\Teams', profile: 'prod', platform: 'win32', scope: 'user', owner: 'S-1-5-21-1-2-3-1001', serviceDirectory: '\\', commandPath: 'C:\\commands\\icode-teams.cmd' }
  checkpoint.deepEqual(checkBinding(binding), binding)
  checkpoint.doesNotThrow(() => checkBinding({ ...binding, owner: 'S-1-12-1-1-2-3-4' }))
  for (const patch of [{ owner: 'SYSTEM' }, { owner: 'S-1-5-18' }, { owner: 'S-1-5-32-544' }, { owner: 'DOMAIN\\user' }, { scope: 'system' }, { owner: 'S-1-5-21-1-2-3-1001\n' }]) {
    checkpoint.throws(() => checkBinding({ ...binding, ...patch }), /Windows|owner/)
  }
  const legacy = { ...binding, scope: 'system', owner: 'SYSTEM' }
  checkpoint.throws(() => checkBinding(legacy), /user SID binding/)
})

caseTest('named installation bindings are valid on all client platforms and reject unsafe names', { category: 'unit', reason: 'Validates the persisted cross-platform instance identity.' }, () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const binding = { schemaVersion: 1, root: '/custom', profile: 'test', platform, scope: 'user', owner: platform === 'win32' ? 'S-1-5-21-1-2-3-1001' : '501', serviceDirectory: '/services', commandPath: '/bin/icode-teams-test-blue', instance: 'blue' }
    checkpoint.deepEqual(checkBinding(binding), binding)
    for (const instance of ['', 'Blue', '../blue', 'blue space', 'a'.repeat(33)]) checkpoint.throws(() => checkBinding({ ...binding, instance }), /invalid installation instance/)
  }
})
