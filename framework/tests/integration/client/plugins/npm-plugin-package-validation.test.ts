// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { tarHeader } from '../../../../../engineering/testing/tar-fixtures.js'
import { gzipSync } from 'node:zlib'
import { readTarGzipTextFiles } from '../../../../shared/archive/safe-tar.js'
import { checkedNpmPluginPackage, publishNpmPlugin } from '../../../../client/plugins/src/npm-plugin-package.js'

const name = '@teams-user-11111111-1111-4111-8111-111111111111/example'

caseTest('standard npm plugin package points to a contained Native manifest and binds exact identity', {
  category: 'unit', reason: 'Metadata validation is a pure npm package boundary check.',
}, () => {
  assert.equal(checkedNpmPluginPackage({ name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }, name, '1.0.0'), 'dist/manifest.json')
  assert.throws(() => checkedNpmPluginPackage({ name, version: '1.0.1', icodeTeams: { manifest: 'dist/manifest.json' } }, name, '1.0.0'), /identity mismatch/)
  assert.throws(() => checkedNpmPluginPackage({ name: '@icode-teams/example', version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }, '@icode-teams/example', '1.0.0'), /identity mismatch/)
  for (const path of ['../manifest.json', '/absolute.json', 'dist/../manifest.json', 'dist//manifest.json', 'dist\\manifest.json']) {
    assert.throws(() => checkedNpmPluginPackage({ name, version: '1.0.0', icodeTeams: { manifest: path } }, name, '1.0.0'), /manifest path/)
  }
  assert.throws(() => checkedNpmPluginPackage({ name, version: '1.0.0' }, name, '1.0.0'), /pointer is required/)
})

const member = (path: string, value: unknown) => {
  const bytes = Buffer.from(JSON.stringify(value))
  const header = tarHeader({ path, type: 'File', mode: 0o644, size: bytes.length })
  return Buffer.concat([header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)])
}

caseTest('npm archive text selection validates every member and retains nested notices', {
  category: 'unit', reason: 'Checks bounded reads of selected metadata from an in-memory package.',
}, () => {
  const read = (...members: Buffer[]) => readTarGzipTextFiles(gzipSync(Buffer.concat([...members, Buffer.alloc(1024)])),
    path => path.endsWith('LICENSE'), 4096)
  const license = member('package/LICENSE', 'text')
  const nested = member('package/./lib/LICENSE', 'more')
  assert.deepEqual(read(license, member('package/data', 'ignored'), nested),
    new Map([['package/LICENSE', '"text"'], ['package/lib/LICENSE', '"more"']]))
  assert.throws(() => read(license, nested, member('package/lib/LICENSE', 'copy')), /duplicate archive member/)
  assert.throws(() => read(license, member('package/../data', '')), /invalid archive member/)
  assert.throws(() => read(member('package/LICENSE', 'x'.repeat(4096))), { code: 'ERR_BUFFER_TOO_LARGE' })
})

caseTest('plugin publication refuses ambiguous or invalid archive metadata before registry access', {
  category: 'unit', reason: 'Validation of an untrusted npm archive precedes any installation or publication.',
}, async () => {
  const manifest = { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }
  const publish = (...members: Buffer[]) => publishNpmPlugin(gzipSync(Buffer.concat([...members, Buffer.alloc(1024)])), 'http://127.0.0.1:1/', 'a'.repeat(43))
  const valid = member('package/package.json', manifest)
  await assert.rejects(publish(member('package/package.json', null)), /invalid npm plugin package/)
  await assert.rejects(publish(member('package/package.json', 'x'.repeat(2 * 1024 * 1024))), /invalid archive member/)
  await assert.rejects(publish(valid, valid), /archive member/)
  await assert.rejects(publish(valid, member('package/../other', {})), /archive member/)
  await assert.rejects(publish(member('package/another.json', manifest)), /package.json is missing/)
  await assert.rejects(publish(member('package/package.json', { ...manifest, name: [name] })), /identity mismatch/)
})
