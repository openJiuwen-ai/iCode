// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { utimes, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { assembleBootstrapApp } from './assemble-bootstrap.js'
import { createTarArchive as createTar } from '../../framework/shared/archive/safe-tar.js'

const [, , distRoot, appRoot, expectedVersion, ...archives] = process.argv
if (!distRoot || !appRoot) throw new Error('usage: assemble-bootstrap DIST_ROOT APP_ROOT [VERSION [ARCHIVE ...]]')
const assembled = await assembleBootstrapApp(distRoot, appRoot, expectedVersion)
if (archives.length) {
  const epoch = new Date('2000-01-01T00:00:00.000Z')
  const files = assembled.files.map(name => `dist/${name}`).sort()
  for (const file of files) await utimes(join(appRoot, file), epoch, epoch)
  for (const archive of archives) {
    await rm(archive, { force: true })
    if (archive.endsWith('.tar.gz')) await createTar({ file: resolve(archive), cwd: appRoot, gzip: true, portable: true, mtime: epoch }, files)
    else if (archive.endsWith('.zip')) execFileSync('zip', ['-X', '-q', resolve(archive), ...files], { cwd: appRoot, env: { ...process.env, TZ: 'UTC', COPYFILE_DISABLE: '1' } })
    else throw new Error('unsupported application bootstrap archive format')
  }
}
