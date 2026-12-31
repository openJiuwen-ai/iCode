// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chmod, copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writePackageLicenses } from './package-licenses.js'
import { buildNodeArtifact } from './node-artifact.js'

export interface BuildPluginCliOptions {
  outdir?: string
  syncPackageDist?: boolean
}

export async function buildPluginCli(options: BuildPluginCliOptions = {}): Promise<string> {
  const root = join(import.meta.dirname, '../../..')
  const outdir = options.outdir ?? join(root, 'dist/plugin-cli')
  const syncPackageDist = options.syncPackageDist ?? (options.outdir === undefined)
  const pkg = JSON.parse(await readFile(join(root, 'packages/plugin-cli/package.json'), 'utf8'))
  const result = await buildNodeArtifact({ 'teams-plugin': join(import.meta.dirname, 'private-plugin.ts') }, outdir, pkg.version, {}, { sourcemap: false, notices: 'separate', workspace: 'packages/plugin-cli' })
  await writePackageLicenses(outdir, [result.metafile!])

  const bundlePath = join(outdir, 'teams-plugin.js')
  const raw = await readFile(bundlePath, 'utf8')
  const withShebang = raw.startsWith('#!') ? raw : `#!/usr/bin/env node\n${raw}`
  if (withShebang !== raw) {
    await writeFile(bundlePath, withShebang, 'utf8')
  }
  await chmod(bundlePath, 0o755)

  if (syncPackageDist) {
    const packageDistDir = join(root, 'packages/plugin-cli/dist')
    await mkdir(packageDistDir, { recursive: true })
    const packageBundlePath = join(packageDistDir, 'teams-plugin.js')
    await copyFile(bundlePath, packageBundlePath)
    await chmod(packageBundlePath, 0o755)
    for (const name of ['LICENSE', 'NOTICE']) {
      await copyFile(join(outdir, name), join(packageDistDir, name))
    }
  }
  return bundlePath
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildPluginCli()
}
