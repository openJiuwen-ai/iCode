// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { access, copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const sdkDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(sdkDir, '../..')
const tscEntry = resolve(repoRoot, 'node_modules/typescript/bin/tsc')
const args = process.argv.slice(2)
const quiet = args.includes('--quiet')
const packageDirIndex = args.indexOf('--package-dir')
let packageDir = sdkDir
if (packageDirIndex !== -1) {
  const value = args[packageDirIndex + 1]
  if (!value || value.startsWith('-')) {
    throw new Error('--package-dir requires a target directory path')
  }
  packageDir = resolve(value)
}
const distDir = resolve(packageDir, 'dist')

if (packageDir !== sdkDir) {
  await rm(packageDir, { recursive: true, force: true })
  await mkdir(packageDir, { recursive: true })
  await copyFile(resolve(sdkDir, 'package.json'), resolve(packageDir, 'package.json'))
  await copyFile(resolve(sdkDir, 'README.md'), resolve(packageDir, 'README.md'))
} else {
  await rm(distDir, { recursive: true, force: true })
}

const tscArgs = [tscEntry, '-p', resolve(sdkDir, 'tsconfig.build.json')]
if (packageDir !== sdkDir) {
  tscArgs.push('--outDir', distDir)
}

await execFileAsync(process.execPath, tscArgs, {
  cwd: repoRoot,
  maxBuffer: 10 * 1024 * 1024,
})

await copyFile(resolve(repoRoot, 'LICENSE'), resolve(distDir, 'LICENSE'))

const pkg = JSON.parse(await readFile(resolve(packageDir, 'package.json'), 'utf8'))

const verifiedTargets = []
for (const [subpath, target] of Object.entries(pkg.exports)) {
  for (const kind of ['import', 'types']) {
    const file = resolve(packageDir, target[kind])
    await access(file)
    verifiedTargets.push(`${subpath}:${kind}`)
  }
}

if (!quiet) {
  console.log(JSON.stringify({ ok: true, package: pkg.name, version: pkg.version, packageDir, outputs: verifiedTargets }))
}
