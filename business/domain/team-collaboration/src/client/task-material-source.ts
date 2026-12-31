// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { checkedTaskMaterialSource, taskMaterialMaxBytes, type TaskMaterialSource } from '../../contracts/task-materials.js'

const exec = promisify(execFile)
export interface TaskMaterialSourceInput { sourcePath?: string; repositoryRoot?: string; sourceCommit?: string }

export async function observeTaskMaterialSource(input: TaskMaterialSourceInput, filePath: string, sha256: string): Promise<TaskMaterialSource | undefined> {
  if (input.repositoryRoot === undefined) {
    if (input.sourcePath !== undefined || input.sourceCommit !== undefined) throw new Error('Repository source requires repositoryRoot; omit sourcePath for temporary files')
    return undefined
  }
  if (!isAbsolute(input.repositoryRoot)) throw new Error('repositoryRoot must be absolute')
  const deadline = Date.now() + 20_000
  const git = async (args: string[]) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('Material repository source verification timed out')
    return (await exec('git', ['-C', input.repositoryRoot!, ...args], { encoding: 'buffer', timeout: remaining, maxBuffer: taskMaterialMaxBytes + 1024 })).stdout
  }
  const root = await realpath(input.repositoryRoot)
  const actualRoot = await realpath((await git(['rev-parse', '--show-toplevel'])).toString('utf8').trim())
  if (root !== actualRoot) throw new Error('repositoryRoot must identify the repository worktree root')
  const remote = (await git(['remote', 'get-url', 'origin'])).toString('utf8').trim()
  const repositoryUrl = remote.replace(/^git@([^:]+):(.+)$/, 'ssh://git@$1/$2')
  let path: string
  let commit: string
  if (input.sourceCommit !== undefined) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.sourceCommit) || input.sourcePath === undefined) throw new Error('A fixed Git source requires sourcePath and a full sourceCommit')
    path = input.sourcePath
    commit = input.sourceCommit
  } else {
    const selected = await realpath(filePath)
    const local = relative(root, selected)
    if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) throw new Error('Selected file is outside repositoryRoot; temporary copies require a fixed sourceCommit or no repository source')
    path = local.split(sep).join('/')
    if (input.sourcePath !== undefined && input.sourcePath !== path) throw new Error('sourcePath does not identify the selected repository file')
    commit = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).toString('utf8').trim()
  }
  const source = checkedTaskMaterialSource({ kind: input.sourceCommit === undefined ? 'git-worktree' : 'git-commit', repositoryUrl, path, commit, sha256, verification: 'client-observed' })
  if (source.kind === 'git-commit') {
    const resolved = (await git(['rev-parse', '--verify', commit + '^{commit}'])).toString('utf8').trim()
    if (resolved !== commit) throw new Error('sourceCommit does not identify the requested Git commit')
    const bytes = await git(['show', '--no-textconv', commit + ':' + path])
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Git source bytes do not match the selected upload')
  }
  return source
}
