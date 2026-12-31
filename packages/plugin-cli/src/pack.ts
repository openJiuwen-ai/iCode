// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPrivateKey, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { validatePluginArtifact } from '../../../engineering/release/build/plugin.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import {
  pluginPackageName,
  pluginPackageVersion,
  pluginPayload,
  pluginRelease,
  type PluginPublisher,
} from '../../../engineering/release/src/private-plugins.js'

const VALID_ID = /^[a-z][a-z0-9-]{0,127}$/

export interface SignArtifactOptions {
  input: string
  out: string
  repository: string
  commit: string
  scope: string
  prefix?: string
  sourceKind?: 'teams' | 'third-party'
  ownershipHandoff?: string[]
  keyFile?: string
}

export interface SignedArtifactResult {
  name: string
  version: string
  release: ReleaseManifest
  outDir: string
}

function parseOwnershipHandoff(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const entries = raw.split(',').map(item => item.trim()).filter(Boolean)
  if (entries.length === 0) throw new Error('--ownership-handoff requires at least one component identifier')
  for (const entry of entries) {
    if (!VALID_ID.test(entry)) {
      throw new Error(`invalid --ownership-handoff component identifier: ${entry}`)
    }
  }
  return [...new Set(entries)]
}

export async function signPluginArtifact(options: SignArtifactOptions): Promise<SignedArtifactResult> {
  const keyFile = options.keyFile ?? process.env.ICODE_PLUGIN_SIGNING_KEY_FILE
  if (!options.input || !options.out || !options.repository || !options.commit || !options.scope || !keyFile) {
    throw new Error('expected --input --out --repository --commit --scope and ICODE_PLUGIN_SIGNING_KEY_FILE (or --key-file)')
  }
  const sourceKind = options.sourceKind ?? 'teams'
  const owner: PluginPublisher = {
    repository: options.repository,
    scope: options.scope,
    sourceKind,
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    ...(options.ownershipHandoff !== undefined ? { ownershipHandoff: options.ownershipHandoff } : {}),
  }

  const rawContents = await readFile(options.input, 'utf8')
  const { artifact } = await validatePluginArtifact(rawContents, undefined, options.input, async () => sourceKind)
  const bytes = Buffer.from(JSON.stringify(artifact))
  const release = pluginRelease(owner, options.commit, bytes)
  const payload = pluginPayload(owner, options.commit, release)
  const key = createPrivateKey(await readFile(keyFile))
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('expected an Ed25519 signing key')
  }
  const signature = sign(null, Buffer.from(payload), key).toString('base64')
  const pkg = {
    name: pluginPackageName(owner),
    version: pluginPackageVersion(release.componentId, release.version),
    files: ['artifact.json'],
    teamsPlugin: {
      payload,
      signature,
    },
  }
  const outDir = resolve(options.out)
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'artifact.json'), bytes, { flag: 'wx', flush: true })
  await writeFile(join(outDir, 'package.json'), JSON.stringify(pkg), { flag: 'wx', flush: true })
  return { name: pkg.name, version: pkg.version, release, outDir }
}

export async function runLegacySignCommand(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      input: { type: 'string' },
      out: { type: 'string' },
      repository: { type: 'string' },
      commit: { type: 'string' },
      scope: { type: 'string' },
      prefix: { type: 'string' },
      'source-kind': { type: 'string' },
      'ownership-handoff': { type: 'string' },
      'key-file': { type: 'string' },
    },
  })
  const sourceKind = values['source-kind']
  if (sourceKind !== undefined && sourceKind !== 'teams' && sourceKind !== 'third-party') {
    throw new Error(`invalid --source-kind: ${sourceKind}; expected 'teams' or 'third-party'`)
  }
  const result = await signPluginArtifact({
    input: values.input ?? '',
    out: values.out ?? '',
    repository: values.repository ?? '',
    commit: values.commit ?? '',
    scope: values.scope ?? '',
    ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(values['ownership-handoff'] !== undefined ? { ownershipHandoff: parseOwnershipHandoff(values['ownership-handoff']) } : {}),
    ...(values['key-file'] !== undefined ? { keyFile: values['key-file'] } : {}),
  })
  console.log(JSON.stringify({ name: result.name, version: result.version, release: result.release }))
  return 0
}

export async function runPackCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      input: { type: 'string' },
      manifest: { type: 'string' },
      out: { type: 'string' },
      sign: { type: 'boolean', default: false },
      repository: { type: 'string' },
      commit: { type: 'string' },
      scope: { type: 'string' },
      prefix: { type: 'string' },
      'source-kind': { type: 'string' },
      'ownership-handoff': { type: 'string' },
      'key-file': { type: 'string' },
      version: { type: 'string' },
      'skip-check': { type: 'boolean', default: false },
      'external-peer-deps': { type: 'boolean' },
      'no-external-peer-deps': { type: 'boolean' },
    },
  })
  const manifestPath = values.manifest ? resolve(values.manifest) : undefined
  const target = values.input ?? positionals[0] ?? (manifestPath ? dirname(manifestPath) : '.')
  if (!values.out) {
    throw new Error('usage: teams-plugin pack [plugin-dir-or-artifact] [--manifest <path>] --out <dir> [--sign] [--repository <org/repo>] [--commit <sha>] [--scope <scope>] [--prefix <prefix>] [--source-kind teams|third-party] [--ownership-handoff <csv>] [--key-file <pem>] [--version <semver>] [--skip-check]')
  }
  const sourceKind = values['source-kind']
  if (sourceKind !== undefined && sourceKind !== 'teams' && sourceKind !== 'third-party') {
    throw new Error(`invalid --source-kind: ${sourceKind}; expected 'teams' or 'third-party'`)
  }
  const ownershipHandoff = parseOwnershipHandoff(values['ownership-handoff'])
  const resolvedTarget = resolve(target)
  const targetStat = await stat(resolvedTarget)

  if (targetStat.isFile()) {
    if (values.sign) {
      const result = await signPluginArtifact({
        input: resolvedTarget,
        out: values.out,
        repository: values.repository ?? '',
        commit: values.commit ?? '',
        scope: values.scope ?? '',
        ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
        ...(sourceKind ? { sourceKind } : {}),
        ...(ownershipHandoff ? { ownershipHandoff } : {}),
        ...(values['key-file'] !== undefined ? { keyFile: values['key-file'] } : {}),
      })
      console.log(JSON.stringify({ name: result.name, version: result.version, release: result.release }))
      return 0
    }
    const raw = await readFile(resolvedTarget, 'utf8')
    const validated = await validatePluginArtifact(raw, values.version, resolvedTarget, async () => sourceKind ?? 'teams')
    const outDir = resolve(values.out)
    await mkdir(outDir, { recursive: true })
    const outFile = join(outDir, `${validated.componentId}.json`)
    await writeFile(outFile, raw, { flush: true })
    console.log(JSON.stringify({ ok: true, componentId: validated.componentId, version: validated.version, role: validated.role, file: outFile }))
    return 0
  }

  if (!targetStat.isDirectory()) {
    throw new Error(`pack target must be a plugin directory or artifact JSON file: ${resolvedTarget}`)
  }

  if (!values['skip-check']) {
    const { checkPlugin, formatCheckResult } = await import('./check.js')
    const checkResult = await checkPlugin(resolvedTarget, {
      ...(sourceKind ? { sourceKind } : {}),
      ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
    })
    if (!checkResult.ok) {
      console.error(formatCheckResult(checkResult, false))
      return 1
    }
  }

  const { buildPlugin } = await import('./build.js')
  const externalPeerDeps = values['external-peer-deps']
    ? true
    : values['no-external-peer-deps']
      ? false
      : undefined

  if (!values.sign) {
    const built = await buildPlugin({
      pluginDir: resolvedTarget,
      ...(manifestPath ? { manifestFile: manifestPath } : {}),
      outDir: values.out,
      ...(values.version ? { version: values.version } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(externalPeerDeps !== undefined ? { externalPeerDeps } : {}),
    })
    console.log(JSON.stringify({
      ok: true,
      artifacts: built.map(({ role, componentId, version, file }) => ({ role, componentId, version, file })),
    }))
    return 0
  }

  const stageBuildDir = await mkdtemp(join(tmpdir(), 'teams-plugin-pack-build-'))
  try {
    const built = await buildPlugin({
      pluginDir: resolvedTarget,
      ...(manifestPath ? { manifestFile: manifestPath } : {}),
      outDir: stageBuildDir,
      ...(values.version ? { version: values.version } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(externalPeerDeps !== undefined ? { externalPeerDeps } : {}),
    })
    const outRoot = resolve(values.out)
    const packages: Array<{ name: string; version: string; release: ReleaseManifest; outDir: string }> = []
    for (const item of built) {
      const targetOut = built.length === 1 ? outRoot : join(outRoot, item.componentId)
      const signed = await signPluginArtifact({
        input: item.file,
        out: targetOut,
        repository: values.repository ?? '',
        commit: values.commit ?? '',
        scope: values.scope ?? '',
        ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
        ...(sourceKind ? { sourceKind } : {}),
        ...(ownershipHandoff ? { ownershipHandoff } : {}),
        ...(values['key-file'] !== undefined ? { keyFile: values['key-file'] } : {}),
      })
      packages.push(signed)
    }
    if (packages.length === 1) {
      const single = packages[0]!
      console.log(JSON.stringify({ name: single.name, version: single.version, release: single.release }))
    } else {
      console.log(JSON.stringify({
        ok: true,
        packages: packages.map(({ name, version, release, outDir }) => ({ name, version, release, outDir })),
      }))
    }
    return 0
  } finally {
    await rm(stageBuildDir, { recursive: true, force: true })
  }
}
