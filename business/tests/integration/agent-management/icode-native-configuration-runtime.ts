// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

const releases = {
  '0.29.0': { distribution: 'chrys', wheel: 'chrys-0.29.0-py3-none-any.whl', sha256: '05bdea456a333cc42afd7f42b72bccff2f419c9d4ff85e7b56c9225ad05f1e00' },
  '0.37.0': { distribution: 'icode-tui', wheel: 'icode_tui-0.37.0-py3-none-any.whl', sha256: '95e29b89ec399ef67228220783405c6beaece543184245d4cf226550dc0f9e62' },
  '0.38.0': { distribution: 'icode-tui', wheel: 'icode_tui-0.38.0-py3-none-any.whl', sha256: 'c925a237d3dfbecb459418da7249ae58f8c6726e146cdcac9ac10317fc394314' },
} as const
const execute = promisify(execFile)
const prepared = new Map<string, Promise<string>>()
const owned = new Set<string>()

caseTest.after(async () => {
  await Promise.allSettled(prepared.values())
  await Promise.all([...owned].map(path => rm(path, { recursive: true, force: true })))
})

export function nativeConfigurationPython(version: keyof typeof releases, explicit?: string): Promise<string> {
  const key = JSON.stringify([version, explicit])
  const existing = prepared.get(key)
  if (existing) return existing
  const pending = (async () => {
    const release = releases[version]
    let python: string
    if (explicit) python = resolve(explicit)
    else {
      const root = await mkdtemp(join(tmpdir(), 'teams-icode-config-runtime-'))
      owned.add(root)
      const bootstrap = process.env.ICODE_TEST_CONFIG_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
      await execute(bootstrap, ['-I', '-m', 'venv', root], { windowsHide: true, timeout: 30_000 })
      python = join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
      const artifact = `https://github.com/openJiuwen-ai/iCode/releases/download/v${version}/${release.wheel}#sha256=${release.sha256}`
      await execute(python, ['-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--index-url', 'https://pypi.org/simple', artifact], { windowsHide: true, timeout: 150_000, maxBuffer: 4 * 1024 * 1024 })
    }
    await execute(python, ['-I', '-B', '-c', 'import sys;from importlib.metadata import version;assert version(sys.argv[1])==sys.argv[2]', release.distribution, version], { windowsHide: true, timeout: 10_000 })
    return python
  })()
  prepared.set(key, pending)
  return pending
}
