// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { DIRECTORY_ENTRY_LIMIT, isAbsolutePath } from '../../../domain/workflow-designer/src/contract.js'
import { listDirectory } from '../../../domain/workflow-designer/src/client/directory.js'

async function temporary(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `wd-directory-${label}-`)))
}

async function capture(work: () => Promise<unknown>): Promise<Error> {
  try {
    await work()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the call to reject')
}

caseTest('directory.list returns the subdirectories sorted by name and excludes files and symlinks', { category: 'unit', reason: 'The picker only navigates into real directories; listing files or following a symlinked entry would let the user select a path the engine refuses.' }, async () => {
  const base = await temporary('list')
  try {
    await mkdir(join(base, 'beta'))
    await mkdir(join(base, 'alpha'))
    await writeFile(join(base, 'note.txt'), 'x')
    await writeFile(join(base, '.hidden'), 'x')
    await symlink(join(base, 'alpha'), join(base, 'linked-dir'))

    const listing = await listDirectory(base)
    assert.equal(listing.path, base)
    assert.equal(listing.parent, dirname(base))
    assert.equal(listing.truncated, false)
    assert.deepEqual(listing.directories.map(entry => entry.name), ['alpha', 'beta'])
    assert.deepEqual(listing.directories.map(entry => entry.path), [join(base, 'alpha'), join(base, 'beta')])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('directory.list refuses a symlink, a file, a relative path and a missing directory without falling back', { category: 'unit', reason: 'Every rejected shape must be named explicitly: silently listing the parent would make the breadcrumb lie about which directory is selected.' }, async () => {
  const base = await temporary('reject')
  try {
    const real = join(base, 'real-dir')
    await mkdir(real)
    const link = join(base, 'a-link')
    await symlink(real, link)
    assert.match((await capture(() => listDirectory(link))).message, /符号链接/)

    const file = join(base, 'a-file')
    await writeFile(file, 'x')
    assert.match((await capture(() => listDirectory(file))).message, /不是目录/)

    assert.match((await capture(() => listDirectory('relative/dir'))).message, /绝对路径/)
    assert.match((await capture(() => listDirectory(join(base, 'no-such-dir')))).message, /不存在/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('directory.list truncates past the entry limit instead of pretending it listed everything', { category: 'unit', reason: 'A directory with more than the cap would otherwise claim to be complete; reporting truncated: true is the honest signal the picker needs.' }, async () => {
  const base = await temporary('limit')
  try {
    for (let index = 0; index <= DIRECTORY_ENTRY_LIMIT; index += 1) {
      await mkdir(join(base, `d${String(index).padStart(4, '0')}`))
    }
    const listing = await listDirectory(base)
    assert.equal(listing.truncated, true)
    assert.equal(listing.directories.length, DIRECTORY_ENTRY_LIMIT)
    assert.equal(listing.directories[0].name, 'd0000')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('directory.list reports a null parent at the filesystem root', { category: 'unit', reason: 'The breadcrumb stops at the root; a fabricated parent there would let the picker navigate above the root.' }, async () => {
  const listing = await listDirectory('/')
  assert.equal(listing.parent, null)
  assert.equal(listing.path, '/')
})

caseTest('directory.list defaults to the platform home directory when no path is given and still rejects a relative path', { category: 'unit', reason: 'The picker opens before a directory is chosen: omitting path must list the platform home as an explicit starting point (not an error), while a typed relative path stays rejected.' }, async () => {
  const listing = await listDirectory()
  assert.equal(listing.path, resolve(homedir()))
  assert.equal(isAbsolutePath(listing.path), true)
  assert.match((await capture(() => listDirectory('relative/dir'))).message, /绝对路径/)
})
