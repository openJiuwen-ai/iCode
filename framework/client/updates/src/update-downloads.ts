// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { downloadArtifactFile } from './resumable-download.js'

export class UpdateDownloads {
  constructor(private root: string) {}
  private directory(group: string) {
    if (!/^[a-f0-9]{64}$/.test(group)) throw new Error('invalid update download group')
    return join(this.root, 'update-downloads', group)
  }
  async downloadFile(release: ReleaseManifest, signal?: AbortSignal): Promise<string> {
    return downloadArtifactFile(this.root, release, signal)
  }
  async read(group: string, release: ReleaseManifest, signal: AbortSignal): Promise<Buffer> {
    const directory = this.directory(group)
    const frozen = { ...release }
    const file = await this.downloadFile(frozen, signal)
    signal.throwIfAborted()
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid update download group directory')
    await atomicWrite(join(directory, frozen.sha256), String(frozen.size), 0o600)
    return readFile(file)
  }
  async remove(group: string) { await rm(this.directory(group), { recursive: true, force: true }) }
}
