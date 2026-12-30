// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export async function repositoryReferences(root: string, repository: string, revision: string) {
  const link = (ref: string, path: string) => repository + '/blob/' + ref + '/' + path.split('/').map(encodeURIComponent).join('/')
  const pinned = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
  let head = ''
  const pathsByBlob = new Map<string, string[]>()
  if (revision.startsWith('worktree:')) {
    head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()
    const tree = await exec('git', ['ls-tree', '-rz', head], { cwd: root, maxBuffer: 32 * 1024 * 1024 })
    for (const entry of tree.stdout.split('\0')) {
      const tab = entry.indexOf('\t')
      const [, kind, hash] = entry.slice(0, tab).split(' ')
      if (kind !== 'blob') continue
      const paths = pathsByBlob.get(hash) ?? []
      paths.push(entry.slice(tab + 1))
      pathsByBlob.set(hash, paths)
    }
  }
  return async (path: string, title: string) => {
    const location = { path, title }
    if (pinned) return { ...location, url: link(revision, path) }
    if (!head) return location
    const contents = await readFile(resolve(root, path))
    const hash = createHash(head.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + contents.length + '\0').update(contents).digest('hex')
    const paths = pathsByBlob.get(hash)
    const original = paths?.includes(path) ? path : paths?.length === 1 ? paths[0] : undefined
    return original ? { ...location, url: link(head, original) } : location
  }
}
