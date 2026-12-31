// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { tokenizer, type Token } from 'acorn'
import { bundleFiles, type BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'

const MiB = 1024 * 1024

export async function extractPluginArchive(archive: string, workspace: string, signal: AbortSignal): Promise<Map<string, number>> {
  const { extractArchive } = await import('../../../shared/archive/safe-tar.js')
  const files = new Map<string, number>()
  await extractArchive({
    file: archive, cwd: workspace, label: 'npm plugin', signal,
    requireGzip: true, canonical: true, portable: true, privateFiles: true,
    maxEntries: 20_000, maxPathComponents: 20_000,
    maxFileBytes: 256 * MiB, maxExtractedBytes: 512 * MiB, maxDecodedBytes: 544 * MiB,
    onMember({ path, directory, size }) {
      if (!(directory && path === 'package') && !path.startsWith('package/')) throw new Error('invalid npm plugin archive path')
      if (!directory) files.set(path, size)
    },
  })
  return files
}

export async function readPluginJson(workspace: string, files: Map<string, number>, path: string) {
  const size = files.get(path)
  if (!size || size > 2 * MiB) throw new Error('missing or oversized npm plugin metadata')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(workspace, path))))
}

export async function checkPluginFiles(workspace: string, files: Map<string, number>, directory: string, manifest: BundleManifest, signal: AbortSignal) {
  const names = new Set(bundleFiles(manifest))
  for (const name of names) {
    signal.throwIfAborted()
    const path = directory + '/' + name
    if (!files.has(path)) throw new Error('npm plugin is missing a declared bundle file')
    if (name !== manifest.business && name !== manifest.contract && name !== manifest.ui && !/\.[cm]?js$/i.test(name)) continue
    const source = await readFile(join(workspace, path), { encoding: 'utf8', signal })
    type ModuleToken = Token & { value?: unknown }
    let tokens = 0, endOfArgument = false
    let before: ModuleToken | undefined, previous: ModuleToken | undefined
    for (const token of tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module' })) {
      if (++tokens % 16_384 === 0) await setImmediate(undefined, { signal })
      if (endOfArgument && ![')', ','].includes(token.type.label)) throw new Error('npm plugin runtime import is not self-contained')
      const direct = previous?.type.label === 'import' || previous?.type.label === 'name' && previous.value === 'from'
      const call = previous?.type.label === '(' && (before?.type.label === 'import' || before?.type.label === 'name' && before.value === 'require')
      if (call && token.type.label !== 'string') throw new Error('npm plugin runtime import is not self-contained')
      endOfArgument = call
      if ((direct || call) && token.type.label === 'string') {
        const specifier = (token as ModuleToken).value as string
        if (!isBuiltin(specifier) && !(specifier.startsWith('./') && names.has(specifier.slice(2)))) {
          throw new Error('npm plugin runtime import is not self-contained')
        }
      }
      before = previous
      previous = token
    }
  }
}
