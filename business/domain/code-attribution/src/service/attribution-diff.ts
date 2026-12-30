// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DiffFile, DiffHunk } from '@icode-teams/plugin-sdk/host/scm'
import { canonical, sha256Hex } from '@icode-teams/plugin-sdk/node/scm'

export function addedRangesFromHunks(hunks: DiffHunk[]): Array<[number, number]> {
  const lines: number[] = []
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add' && line.newLine !== undefined) lines.push(line.newLine)
    }
  }
  lines.sort((left, right) => left - right)
  const ranges: Array<[number, number]> = []
  for (const line of lines) {
    const last = ranges[ranges.length - 1]
    if (last && line === last[1] + 1) last[1] = line
    else ranges.push([line, line])
  }
  return ranges
}

export interface DiffPayload {
  payloadVersion: 'diff-payload/1.0'
  changesDigest: string
  files: DiffFile[]
}

export function buildDiffPayload(files: DiffFile[]): DiffPayload {
  const digestInput = files.map(file => ({
    path: file.path,
    oldPath: file.oldPath,
    changeKind: file.changeKind,
    binary: file.binary,
    headBlobSha: file.headBlobSha,
    addedRanges: addedRangesFromHunks(file.hunks),
    patchDigest: file.patchDigest,
  }))
  return { payloadVersion: 'diff-payload/1.0', changesDigest: sha256Hex(canonical(digestInput)), files }
}
