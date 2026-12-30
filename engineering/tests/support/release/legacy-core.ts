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
  const script = join(source, 'build-legacy.mjs')
  await writeFile(script, `
    import { buildNodeArtifact } from './engineering/release/build/node-artifact.ts';
    import { clientPlatformFiles } from './engineering/release/contracts/client-platform.ts';
    import { SUPPORTED_UI_API_VERSIONS } from './framework/client/ui/src/contracts/ui.ts';
    import { readFile, writeFile, cp } from 'node:fs/promises';
    const versions = JSON.parse(await readFile('engineering/release/versions.json','utf8'));
    if (versions.components['client-core'] !== '${legacyCoreVersion}' || SUPPORTED_UI_API_VERSIONS.includes('6')) throw Error('legacy source does not establish the real UI API capability boundary');
    await buildNodeArtifact({'core/index':'framework/client/core/src/entry/client-core.ts','core/plugin-worker':'framework/shared/plugin-isolation/plugin-worker.ts'},'dist','${legacyCoreVersion}');
    await cp('node_modules/pnpm/dist/pnpm.mjs','dist/core/pnpm.mjs');
    await writeFile('legacy-core.json',JSON.stringify({componentId:'client-core',version:'${legacyCoreVersion}',supportedUiApis:[...SUPPORTED_UI_API_VERSIONS],files:Object.fromEntries(await Promise.all(clientPlatformFiles['client-core'].map(async name=>[name,(await readFile('dist/'+name)).toString('base64')])))}));
  `)
  await exec(process.execPath, ['--import', 'tsx', script], { cwd: source, maxBuffer: 1024 * 1024 })
  return readFile(join(source, 'legacy-core.json'))
}
