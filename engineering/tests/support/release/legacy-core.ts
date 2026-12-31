// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

export const legacyCoreSource = '3f065522b71f33fea240f4adad9f3ae8c1e4283c'
export const legacyCoreVersion = '1.0.11'

export async function legacyCoreArtifact(root: string): Promise<Buffer> {
  const exec = promisify(execFile), source = join(root, 'legacy-core-source')
  await mkdir(source)
  const archive = join(root, 'legacy-core-source.tar')
  const { stdout } = await exec('git', ['archive', '--format=tar', legacyCoreSource], { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 })
  await writeFile(archive, stdout)
  await exec('tar', ['-xf', archive, '-C', source])
  return buildLegacyCoreArtifact(source)
}

export async function buildLegacyCoreArtifact(source: string): Promise<Buffer> {
  const exec = promisify(execFile)
  const npmCli = process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    : join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')
  await exec(process.execPath, [npmCli, 'ci', '--include=dev', '--no-audit', '--no-fund'], { cwd: source, maxBuffer: 1024 * 1024 })
  const versions = JSON.parse(await readFile(join(source, 'engineering/release/versions.json'), 'utf8'))
  if (versions.components['client-core'] !== legacyCoreVersion) throw new Error('legacy source version differs')
  const plan = join(source, 'legacy-plan.json')
  await writeFile(plan, JSON.stringify({ deliveryVersion: legacyCoreVersion, new: [{ componentId: 'client-core', version: legacyCoreVersion }], reuse: [] }))
  await exec(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts', '--quiet'], {
    cwd: source, env: { ...process.env, ICODE_RELEASE_PLAN_FILE: plan }, maxBuffer: 1024 * 1024,
  })
  const artifact = await readFile(join(source, 'dist/components/client-core/artifact.json'))
  const { componentId, version, supportedUiApis } = JSON.parse(artifact.toString())
  if (componentId !== 'client-core' || version !== legacyCoreVersion || !supportedUiApis.includes('5') || supportedUiApis.includes('6')) {
    throw new Error('legacy source does not establish the real UI API capability boundary')
  }
  return artifact
}
