// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { DesiredComponent } from '../../../shared/installation-contracts/platform-update-state.js'
import { isCoreBundleFile, sha256 } from '../../../../engineering/release/src/releases.js'
import { clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import { checkPlatformUiApiMetadata } from '../../../../engineering/release/contracts/ui-api.js'

export class PermanentUpdateError extends Error {}
export const candidateArtifactFile = '.candidate-artifact.json'
export const candidateReleaseFile = '.candidate-release.json'

export function validateCoreArtifact(desired: DesiredComponent, artifact: Buffer): Map<string, Buffer> {
  const release = desired?.release
  if (desired?.id !== 'client-core' || typeof desired.version !== 'string' || !desired.version
    || !release || release.componentId !== 'client-core' || release.version !== desired.version || release.hostApi !== 'component-v1'
    || typeof release.sha256 !== 'string') throw new PermanentUpdateError('invalid Core candidate release')
  if (artifact.length > 100 * 1024 * 1024 || sha256(artifact) !== release.sha256.toLowerCase()) throw new PermanentUpdateError('Core candidate integrity check failed')
  let bundle: { componentId?: unknown; version?: unknown; files?: unknown; supportedUiApis?: unknown }
  try { bundle = JSON.parse(artifact.toString('utf8')) as typeof bundle } catch { throw new PermanentUpdateError('invalid Core candidate bundle') }
  if (bundle.componentId !== 'client-core' || bundle.version !== desired.version || !bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) throw new PermanentUpdateError('Core candidate identity mismatch')
  try { checkPlatformUiApiMetadata(bundle, release) } catch (error) { throw new PermanentUpdateError(error instanceof Error ? error.message : String(error)) }
  const encoded = bundle.files as Record<string, unknown>
  const entries = new Set<string>(clientPlatformFiles['client-core'])
  if ([...entries].some(name => !Object.hasOwn(encoded, name)) || Object.keys(encoded).some(name => (!entries.has(name) && !isCoreBundleFile(name)) || typeof encoded[name] !== 'string')) throw new PermanentUpdateError('invalid Core candidate files')
  const files = new Map<string, Buffer>()
  let total = 0
  for (const [name, contents] of Object.entries(encoded)) {
    const bytes = Buffer.from(contents as string, 'base64')
    if (!bytes.length || bytes.length > 20 * 1024 * 1024 || bytes.toString('base64') !== contents) throw new PermanentUpdateError('invalid Core candidate file size')
    total += bytes.length
    if (total > 100 * 1024 * 1024) throw new PermanentUpdateError('Core candidate is too large')
    files.set(name, bytes)
  }
  return files
}

async function listCandidateFiles(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(resolve(directory, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...await listCandidateFiles(directory, name))
    else if (entry.isFile()) files.push(name)
    else throw new PermanentUpdateError('invalid Core candidate entry')
  }
  return files
}

export async function readStoredCoreCandidate(directory: string | undefined, version: string | undefined, coreComponentRoot: string | undefined): Promise<DesiredComponent> {
  if (!directory || !version || !coreComponentRoot || dirname(resolve(directory)) !== coreComponentRoot) throw new PermanentUpdateError('invalid Core candidate state')
  let desired: DesiredComponent
  try { desired = JSON.parse(await readFile(join(directory, candidateReleaseFile), 'utf8')) as DesiredComponent } catch { throw new PermanentUpdateError('invalid Core candidate metadata') }
  if (desired.version !== version) throw new PermanentUpdateError('Core candidate metadata version mismatch')
  const artifact = await readFile(join(directory, candidateArtifactFile)).catch(() => { throw new PermanentUpdateError('invalid Core candidate artifact') })
  const files = validateCoreArtifact(desired, artifact)
  const expected = [...files.keys(), candidateArtifactFile, candidateReleaseFile].sort()
  const actual = (await listCandidateFiles(directory)).sort()
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) throw new PermanentUpdateError('Core candidate directory contains unexpected files')
  for (const [name, bytes] of files) if (!bytes.equals(await readFile(resolve(directory, name)))) throw new PermanentUpdateError('Core candidate file does not match signed artifact')
  return desired
}
