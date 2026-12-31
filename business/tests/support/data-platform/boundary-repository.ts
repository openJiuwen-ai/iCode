// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const runExecFile = promisify(execFile)

export const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

export const REPOSITORY_HOST = 'codehub.example.test'
export const REPOSITORY_PATH = 'Div/Team/Repo'
export const REPOSITORY_KEY = 'codehub/conn-1/div/team/repo'

export interface StubMergeRequest {
  number: number
  title: string
  state: string
  mergedAt: string | null
  updatedAt: string
  headSha: string
  commits: string[]
  files: Array<{ path: string; lines: string[] }>
}

export async function startStubCodeHub(mrs: StubMergeRequest[]): Promise<{ origin: string; paths: string[]; close(): Promise<void> }> {
  const paths: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    paths.push(url.pathname)
    const sendJson = (body: unknown, status = 200): void => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    const mrBody = (mr: StubMergeRequest) => ({
      iid: mr.number,
      title: mr.title,
      state: mr.state,
      author: { username: 'dev' },
      assignees: [],
      target_branch: 'main',
      source_branch: `feat-${mr.number}`,
      sha: mr.headSha,
      merge_commit_sha: 'a'.repeat(40),
      created_at: mr.updatedAt,
      updated_at: mr.updatedAt,
      merged_at: mr.mergedAt,
      closed_at: mr.mergedAt,
      web_url: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/${mr.number}`,
      id: `ext-${mr.number}`,
    })
    if (url.pathname === `/projects/${encodeURIComponent(REPOSITORY_PATH)}`) {
      sendJson({
        id: 42,
        path_with_namespace: REPOSITORY_PATH,
        full_path: REPOSITORY_PATH,
        default_branch: 'main',
        updated_at: '2026-10-20T08:00:00+08:00',
        visibility: 'internal',
        web_url: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}`,
      })
      return
    }
    if (url.pathname === '/projects/42/isource/merge_requests') {
      sendJson(mrs.map(mrBody))
      return
    }
    const detailMatch = /^\/projects\/42\/merge_requests\/(\d+)$/.exec(url.pathname)
    if (detailMatch) {
      const mr = mrs.find(item => item.number === Number(detailMatch[1]))
      if (!mr) { sendJson({ message: 'not found' }, 404); return }
      sendJson(mrBody(mr))
      return
    }
    const commitsMatch = /^\/projects\/42\/merge_requests\/(\d+)\/commits$/.exec(url.pathname)
    if (commitsMatch) {
      const mr = mrs.find(item => item.number === Number(commitsMatch[1]))
      sendJson((mr?.commits ?? []).map(sha => ({
        id: sha,
        short_id: sha.slice(0, 8),
        authored_date: '2026-10-19T08:00:00+08:00',
        committed_date: '2026-10-19T08:00:00+08:00',
        author_email: 'dev@example.test',
        parent_ids: [],
      })))
      return
    }
    const changesMatch = /^\/projects\/42\/merge_requests\/(\d+)\/changes$/.exec(url.pathname)
    if (changesMatch) {
      const mr = mrs.find(item => item.number === Number(changesMatch[1]))
      const files = mr?.files ?? []
      sendJson({
        changes_count: files.length,
        changes: files.map(file => ({
          old_path: file.path,
          new_path: file.path,
          diff: [
            `--- a/${file.path}`,
            `+++ b/${file.path}`,
            `@@ -0,0 +1,${file.lines.length} @@`,
            ...file.lines.map(line => `+${line}`),
          ].join('\n'),
          new_file: true,
          deleted_file: false,
          renamed_file: false,
          binary: false,
        })),
      })
      return
    }
    if (url.pathname.startsWith('/projects/42/repository/files/')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end('stub head content\n')
      return
    }
    sendJson({ message: `no route for ${url.pathname}` }, 404)
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    paths,
    close: async () => {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  }
}

export async function initTempGitRepository(repoDir: string, filePath: string, lines: string[], remoteUrl?: string): Promise<{ commitSha: string; treeSha: string; repositoryIdentity: string }> {
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await runExecFile('git', ['init'], { cwd: repoDir })
  await runExecFile('git', ['config', 'user.name', 'Boundary Test'], { cwd: repoDir })
  await runExecFile('git', ['config', 'user.email', 'boundary@example.test'], { cwd: repoDir })
  if (remoteUrl) {
    await runExecFile('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir })
  }
  await writeFile(join(repoDir, filePath), `${lines.join('\n')}\n`, 'utf8')
  await runExecFile('git', ['add', '.'], { cwd: repoDir })
  await runExecFile('git', ['commit', '-m', 'initial commit'], { cwd: repoDir })
  const commitSha = (await runExecFile('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
  const treeSha = (await runExecFile('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repoDir })).stdout.trim()
  const gitCommonDir = await realpath(join(repoDir, '.git'))
  const normalized = process.platform === 'win32' ? gitCommonDir.toLowerCase() : gitCommonDir
  return { commitSha, treeSha, repositoryIdentity: sha256Hex(normalized) }
}
