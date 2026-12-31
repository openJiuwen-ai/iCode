// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chown, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractInstaller, replaceChrysLauncher, runChrysCommand } from '../../../domain/agent-adapter-icode/src/client/runtime.js'

const root = await mkdtemp(join(tmpdir(), 'icode-archive-owner-'))
try {
  const source = join(root, 'source')
  await mkdir(source)
  await writeFile(join(source, 'icode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const archive = join(root, 'icode.tar.gz')
  const packed = await runChrysCommand('tar', ['--owner=1001', '--group=1001', '-czf', archive, '-C', source, 'icode'], { timeoutMs: 5000 })
  if (packed.code !== 0) throw new Error(`Ownership fixture archive failed: ${packed.output}`)
  const extracted = await extractInstaller(archive, join(root, 'extracted'), 'linux', join(root, 'install.log'))
  const extractedOwner = await stat(extracted)
  await chown(extracted, 1001, 1001)
  const foreignOwner = await stat(extracted)
  const binary = join(root, 'installed/icode')
  await replaceChrysLauncher(extracted, binary)
  const installed = await stat(binary)
  process.stdout.write(JSON.stringify({
    platform: process.platform, node: process.version, uid: process.getuid!(), gid: process.getgid!(), archiveExitCode: packed.code,
    extractedUid: extractedOwner.uid, extractedGid: extractedOwner.gid,
    foreignUid: foreignOwner.uid, foreignGid: foreignOwner.gid,
    installedUid: installed.uid, installedGid: installed.gid, installedMode: installed.mode & 0o777,
  }) + '\n')
} finally { await rm(root, { recursive: true, force: true }) }
