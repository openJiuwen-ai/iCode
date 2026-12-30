// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '../../../../business/domain/data-platform/src/client/hash.js'
import { resolveRepository, boundIgnoredEntries, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { MAX_DISCOVERED_REPOSITORIES, containingKnownRepositories, discoverRepositoryRoot, isWithin, mapContainingRepositories } from '@icode-teams/internal-data-tools/repository-discovery'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import {
  buildWorkspaceStateBlob, captureWorkspaceState, parseWorkspaceStateBlob, WORKSPACE_STATE_SCHEMA,
  type WorkspaceIo, type WorkspaceStateManifest,
} from '../../../../business/domain/data-platform/src/client/workspace-state.js'
import { WORKSPACE_FILE_MAX_BYTES, type WorkspaceCaptureStatus } from '../../../../business/domain/data-platform/src/contract.js'
import { checkedBodyDownload, checkedWorkspaceStatePut } from '../../../../business/domain/data-platform/src/service/ingest.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


const git = (cwd: string, args: string[]): string => {
  const result = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

const gitCheck = (cwd: string, args: string[]): string => git(cwd, args).trim()

const initRepo = async (parent: string, name: string, remote?: string): Promise<string> => {
  const root = join(parent, name)
  await mkdir(root, { recursive: true })
  git(root, ['init'])
  if (remote) git(root, ['remote', 'add', 'origin', remote])
  await writeFile(join(root, 'base.txt'), 'base\n')
  await writeFile(join(root, 'keep.txt'), 'keep\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-m', 'init'])
  return root
}

const logger = { info() {}, warn() {}, error() {} }

const workspacePayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: WORKSPACE_STATE_SCHEMA,
  sessionId: 'sess-1',
  repositoryIdentity: 'a'.repeat(64),
  repositoryRootDigest: 'b'.repeat(64),
  headSha: 'c'.repeat(40),
  headTreeSha: 'd'.repeat(40),
  branch: 'main',
  detached: false,
  remoteKind: 'origin',
  counts: { staged: 1, worktree: 2, untracked: 3, omitted: 0 },
  complete: true,
  sessionStartedAt: '2026-10-17T00:00:00.000Z',
  capturedAt: '2026-10-17T00:00:01.000Z',
  captureDurationMs: 12,
  blob: { sha256: 'e'.repeat(64), size: 128 },
  ...overrides,
})

caseTest('workspace-state blob container roundtrips manifest and content stream', {
  category: 'unit',
  reason: 'Isolated calculation on the container format; no runtime business flow is exercised.',
}, () => {
  const contents = [Buffer.from('hello'), Buffer.from('world')]
  const manifest: WorkspaceStateManifest = {
    schema: WORKSPACE_STATE_SCHEMA,
    createdAt: '2026-10-17T00:00:00.000Z',
    session: { sessionId: 'sess-1', cwd: 'C:\\work', relativeCwd: 'pkg' },
    capture: { startedAt: '2026-10-17T00:00:00.000Z', completedAt: '2026-10-17T00:00:00.100Z', durationMs: 100, complete: true, budgetMs: 3000 },
    repository: {
      root: 'C:\\work', commonDir: 'C:\\work\\.git', isWorktree: false, identity: 'a'.repeat(64),
      head: { sha: 'c'.repeat(40), treeSha: 'd'.repeat(40), branch: 'main', detached: false },
      remote: { kind: 'origin', url: 'https://example.invalid/a.git' },
    },
    staged: { base: 'head', entries: [{ path: 'a.txt', status: 'M', mode: '100644', content: { offset: 0, length: 5, sha256: sha256Hex(contents[0]!) } }] },
    worktree: { base: 'index', entries: [{ path: 'b.txt', status: 'D', mode: '100644', content: null }] },
    untracked: { entries: [{ path: 'c.txt', mode: '100644', content: { offset: 5, length: 5, sha256: sha256Hex(contents[1]!) } }] },
    omitted: [],
  }
  const blob = buildWorkspaceStateBlob(manifest, contents)
  const parsed = parseWorkspaceStateBlob(blob)
  checkpoint.equal(parsed.manifest.schema, WORKSPACE_STATE_SCHEMA)
  checkpoint.equal(parsed.manifest.staged.entries[0]!.path, 'a.txt')
  checkpoint.equal(parsed.content(parsed.manifest.staged.entries[0]!.content!).toString(), 'hello')
  checkpoint.equal(parsed.content(parsed.manifest.untracked.entries[0]!.content!).toString(), 'world')
  checkpoint.equal(blob.toString('ascii', 0, 4), 'IGWS')
  checkpoint.throws(() => parseWorkspaceStateBlob(Buffer.from('nope')), /magic/)
  const corrupted = Buffer.from(blob)
  corrupted.writeUInt32LE(0xffff_fff0, 8)
  checkpoint.throws(() => parseWorkspaceStateBlob(corrupted), /越界|manifest/)
})

caseTest('captureWorkspaceState mirrors staged, worktree and untracked state of a real repository', {
  category: 'unit',
  reason: 'Isolated read-only git commands against a temporary repository; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-state-')))
  try {
    const repo = await initRepo(root, 'repo', 'https://example.invalid/team/repo.git')
    await writeFile(join(repo, 'staged.txt'), 'staged content\n')
    await writeFile(join(repo, 'base.txt'), 'base staged\n')
    git(repo, ['add', 'staged.txt', 'base.txt'])
    await writeFile(join(repo, 'keep.txt'), 'keep modified\n')
    await writeFile(join(repo, 'untracked.txt'), 'untracked content\n')
    const identity = await resolveRepository(repo)
    checkpoint.ok(identity !== undefined, '测试仓库必须可解析身份')

    const outcome = await captureWorkspaceState({
      repository: identity!, sessionId: 'sess-1', sessionCwd: join(repo, 'pkg'), deadline: Date.now() + 10_000,
    })
    const summary = outcome.summary
    checkpoint.equal(summary.staged, 2, '暂存区两个条目')
    checkpoint.equal(summary.worktree, 1, '工作区一个未暂存条目')
    checkpoint.equal(summary.untracked, 1, '一个未跟踪文件')
    checkpoint.equal(summary.complete, true, '无省略即完整')
    checkpoint.equal(summary.omitted, 0)
    checkpoint.equal(summary.headSha, gitCheck(repo, ['rev-parse', 'HEAD']))
    checkpoint.equal(summary.branch, gitCheck(repo, ['symbolic-ref', '--short', 'HEAD']))
    checkpoint.equal(summary.remoteKind, 'origin')

    const parsed = parseWorkspaceStateBlob(outcome.unit.blobs![0]!.bytes as Buffer)
    const manifest = parsed.manifest
    checkpoint.equal(manifest.session.relativeCwd, 'pkg', '会话目录在仓库内时记录相对路径')
    checkpoint.equal(manifest.staged.base, 'head')
    checkpoint.equal(manifest.worktree.base, 'index')
    const stagedPaths = manifest.staged.entries.map(entry => `${entry.status} ${entry.path}`).sort()
    checkpoint.deepEqual(stagedPaths, ['A staged.txt', 'M base.txt'])
    const stagedContent = manifest.staged.entries.find(entry => entry.path === 'staged.txt')!
    checkpoint.equal(parsed.content(stagedContent.content!).toString(), 'staged content\n')
    checkpoint.equal(stagedContent.blobOid, gitCheck(repo, ['rev-parse', ':staged.txt']), '暂存条目带 index 侧对象 id')
    const worktreeEntry = manifest.worktree.entries[0]!
    checkpoint.equal(worktreeEntry.path, 'keep.txt')
    checkpoint.equal(parsed.content(worktreeEntry.content!).toString(), 'keep modified\n')
    checkpoint.equal(manifest.untracked.entries[0]!.path, 'untracked.txt')
    checkpoint.equal(parsed.content(manifest.untracked.entries[0]!.content!).toString(), 'untracked content\n')

    checkpoint.equal(outcome.unit.kind, 'workspace_state')
    checkpoint.equal(outcome.unit.idempotencyKey, `workspace-state:sess-1:${identity!.identity}:${summary.blobSha256}`)
    const payload = JSON.parse(outcome.unit.payload) as Record<string, unknown>
    checkpoint.equal(payload.schema, WORKSPACE_STATE_SCHEMA)
    checkpoint.equal(payload.repositoryIdentity, identity!.identity)
    checkpoint.deepEqual(payload.counts, { staged: 2, worktree: 1, untracked: 1, omitted: 0 })
    checkpoint.deepEqual(payload.blob, { sha256: summary.blobSha256, size: summary.blobSize })
    checkpoint.equal(payload.repositoryRootDigest, sha256Hex(repo))
    checkpoint.ok(!('repositoryRoot' in payload) && !('cwd' in payload), '载荷不得携带本地绝对路径')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('oversized files are omitted explicitly and mark the mirror incomplete', {
  category: 'unit',
  reason: 'Isolated bound enforcement against a temporary repository; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-state-cap-')))
  try {
    const repo = await initRepo(root, 'repo', 'https://example.invalid/team/repo.git')
    await writeFile(join(repo, 'big.bin'), Buffer.alloc(WORKSPACE_FILE_MAX_BYTES + 1, 7))
    const identity = await resolveRepository(repo)
    const outcome = await captureWorkspaceState({ repository: identity!, sessionId: 'sess-1', sessionCwd: repo, deadline: Date.now() + 10_000 })
    checkpoint.equal(outcome.summary.complete, false, '有省略即不完整')
    checkpoint.equal(outcome.summary.omitted, 1)
    const parsed = parseWorkspaceStateBlob(outcome.unit.blobs![0]!.bytes as Buffer)
    checkpoint.deepEqual(parsed.manifest.omitted, [{ path: 'big.bin', reason: 'size-cap', sizeBytes: WORKSPACE_FILE_MAX_BYTES + 1 }])
    checkpoint.equal(parsed.manifest.untracked.entries.length, 1, '省略的文件仍保留无内容的条目')
    checkpoint.equal(parsed.manifest.untracked.entries[0]!.content, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent modification is detected, retried once and flagged as raced', {
  category: 'unit',
  reason: 'Isolated race-detection logic with injected file IO; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-state-race-')))
  try {
    const repo = await initRepo(root, 'repo', 'https://example.invalid/team/repo.git')
    await writeFile(join(repo, 'keep.txt'), 'churning\n')
    const identity = await resolveRepository(repo)
    let clock = 0
    const racingIo: WorkspaceIo = {
      stat: async path => { clock += 1; return { size: 9, mtimeMs: clock, isSymbolicLink: false, mode: 0o644 } },
      readFile: async () => Buffer.from('churning\n'),
      readlink: async () => { throw new Error('not a symlink') },
    }
    const outcome = await captureWorkspaceState({ repository: identity!, sessionId: 'sess-1', sessionCwd: repo, deadline: Date.now() + 10_000, io: racingIo })
    checkpoint.equal(outcome.summary.raced, 1, '未暂存条目读到了竞态')
    const parsed = parseWorkspaceStateBlob(outcome.unit.blobs![0]!.bytes as Buffer)
    checkpoint.equal(parsed.manifest.worktree.entries[0]!.raced, true, '竞态必须显式标记')
    checkpoint.equal(parsed.content(parsed.manifest.worktree.entries[0]!.content!).toString(), 'churning\n', '取最后一次读取')
    checkpoint.equal(parsed.manifest.capture.complete, true, '竞态不是省略：镜像仍完整，可信度由 raced 表达')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('workspace-state.put ingest contract accepts a valid summary and rejects malformed input', {
  category: 'unit',
  reason: 'Isolated static contract check; no runtime business flow is exercised.',
}, () => {
  const valid = checkedWorkspaceStatePut(workspacePayload(), 'user-1')
  checkpoint.equal(valid.sessionId, 'sess-1')
  checkpoint.equal(valid.userId, 'user-1')
  checkpoint.equal(valid.detached, false)
  checkpoint.deepEqual(valid.body, { sha256: 'e'.repeat(64), size: 128 })
  checkpoint.equal(valid.ignored, undefined, '未上报忽略清单即省略（不是空清单）')
  const unborn = checkedWorkspaceStatePut(workspacePayload({ headSha: undefined, headTreeSha: undefined, branch: undefined }), 'user-1')
  checkpoint.equal(unborn.headSha, undefined)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ remoteKind: 'github' }), 'u'), /remoteKind/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ counts: { staged: -1, worktree: 0, untracked: 0, omitted: 0 } }), 'u'), /counts.staged/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ complete: 'yes' }), 'u'), /complete/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ detached: undefined }), 'u'), /detached/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ repositoryIdentity: 'not-hex' }), 'u'), /repositoryIdentity/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ blob: { sha256: 'e'.repeat(64), size: 0 } }), 'u'), /blob.size/)
  const withIgnored = checkedWorkspaceStatePut(workspacePayload({
    ignored: { count: 3, truncated: true, entries: [{ path: 'node_modules', kind: 'dir' }, { path: 'debug.log', kind: 'file' }] },
  }), 'user-1')
  checkpoint.equal(withIgnored.ignored?.count, 3)
  checkpoint.equal(withIgnored.ignored?.truncated, true)
  checkpoint.equal(withIgnored.ignored?.entries.length, 2)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ ignored: { count: 1, truncated: false, entries: [{ path: 'a', kind: 'dir' }, { path: 'b', kind: 'file' }] } }), 'u'), /ignored.count/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ ignored: { count: 2, truncated: false, entries: [{ path: 'a', kind: 'symlink' }] } }), 'u'), /kind/)
  checkpoint.throws(() => checkedWorkspaceStatePut(workspacePayload({ ignored: { count: 2, truncated: 'no', entries: [] } }), 'u'), /ignored.truncated/)
})

caseTest('ignored path list reports folded directories only, without contents and without touching the container', {
  category: 'unit',
  reason: 'Isolated read-only git commands against a temporary repository; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workspace-ignored-'))
  try {
    const repo = await initRepo(root, 'repo', 'https://example.invalid/team/repo.git')
    await writeFile(join(repo, '.gitignore'), 'node_modules/\n*.log\n')
    await mkdir(join(repo, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(repo, 'node_modules', 'pkg', 'x.js'), 'module.exports = 1\n')
    await writeFile(join(repo, 'debug.log'), 'log content\n')
    await writeFile(join(repo, 'fresh.txt'), 'untracked but not ignored\n')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-m', 'ignore rules'])
    const identity = await resolveRepository(repo)

    const outcome = await captureWorkspaceState({ repository: identity!, sessionId: 'sess-1', sessionCwd: repo, deadline: Date.now() + 10_000 })
    const payload = JSON.parse(outcome.unit.payload) as Record<string, unknown>
    const ignored = payload.ignored as { count: number; truncated: boolean; entries: Array<{ path: string; kind: string }> }
    checkpoint.equal(ignored.count, 2, '折叠后的总条数')
    checkpoint.equal(ignored.truncated, false)
    checkpoint.deepEqual(ignored.entries, [{ path: 'debug.log', kind: 'file' }, { path: 'node_modules', kind: 'dir' }], '按路径字典序：整目录折叠、子项不再枚举')
    const blobText = (outcome.unit.blobs![0]!.bytes as Buffer).toString('utf8')
    checkpoint.ok(!blobText.includes('module.exports = 1'), '被忽略目录的内容不得进容器')
    checkpoint.ok(!blobText.includes('log content'), '被忽略文件的内容不得进容器')
    const parsed = parseWorkspaceStateBlob(outcome.unit.blobs![0]!.bytes as Buffer)
    checkpoint.ok(!('ignored' in parsed.manifest), '忽略清单只随索引载荷上报，不改变容器字节格式')
    checkpoint.ok(parsed.manifest.untracked.entries.every(entry => entry.path === 'fresh.txt'), '未忽略的未跟踪文件仍在镜像里')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ignored path list is bounded by serialized bytes so the inline envelope cannot overflow', {
  category: 'unit',
  reason: 'Pure budget arithmetic over the documented payload bound; no filesystem or runtime flow is involved.',
}, () => {
  const long = Array.from({ length: 200 }, (_, index) => ({ path: `${String(index).padStart(3, '0')}${'x'.repeat(500)}`, kind: 'file' as const }))
  const bounded = boundIgnoredEntries(long, long.length, 200, 8 * 1024)
  checkpoint.ok(bounded.entries.length < long.length, '按字节截断必须生效')
  checkpoint.equal(bounded.count, 200, 'count 是折叠后的真值，不随截断变化')
  checkpoint.equal(bounded.truncated, true, '截断必须显式')
  checkpoint.ok(Buffer.byteLength(JSON.stringify(bounded.entries), 'utf8') <= 8 * 1024, '上报条目必须落在字节预算内')
  const short = [{ path: 'debug.log', kind: 'file' as const }, { path: 'node_modules', kind: 'dir' as const }]
  checkpoint.deepEqual(boundIgnoredEntries(short, 2, 200, 8 * 1024), { count: 2, truncated: false, entries: short })
  checkpoint.equal(boundIgnoredEntries(short, 2, 1, 8 * 1024).entries.length, 1)
})

caseTest('body.download locates workspace state bodies only with an explicit repository identity', {
  category: 'unit',
  reason: 'Isolated static contract check; no runtime business flow is exercised.',
}, () => {
  const request = checkedBodyDownload({ sessionId: 'sess-1', role: 'workspaceState', repositoryIdentity: 'a'.repeat(64) })
  checkpoint.equal(request.role, 'workspaceState')
  checkpoint.equal(request.repositoryIdentity, 'a'.repeat(64))
  checkpoint.throws(() => checkedBodyDownload({ sessionId: 'sess-1', role: 'workspaceState' }), /repositoryIdentity/)
  checkpoint.throws(() => checkedBodyDownload({ sessionId: 'sess-1', role: 'snapshot', repositoryIdentity: 'a'.repeat(64) }), /repositoryIdentity/)
  checkpoint.throws(() => checkedBodyDownload({ sessionId: 'sess-1', role: 'workspaceState', repositoryIdentity: 'nope' }), /repositoryIdentity/)
})

caseTest('session repository discovery never scans subdirectories while bounded path mapping reports truncation explicitly', {
  category: 'unit',
  reason: 'Isolated filesystem discovery over temporary directories; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-discovery-')))
  try {
    const work = join(root, 'work')
    await mkdir(work, { recursive: true })
    const repos: string[] = []
    for (let index = 0; index <= MAX_DISCOVERED_REPOSITORIES; index += 1) {
      const repo = join(work, `repo-${index}`)
      await mkdir(repo, { recursive: true })
      git(repo, ['init'])
      repos.push(repo)
    }
    checkpoint.equal(await discoverRepositoryRoot(work), undefined, '会话开始只向上认仓库，不扫描工作目录的子目录')

    const mapped = await mapContainingRepositories(repos.map(repo => join(repo, 'a.txt')))
    checkpoint.equal(mapped.roots.length, MAX_DISCOVERED_REPOSITORIES)
    checkpoint.equal(mapped.truncated, 1, '超出上限的路径数必须显式返回')
    checkpoint.equal(mapped.byPath.size, MAX_DISCOVERED_REPOSITORIES, '被截断的路径不得进入映射')
    checkpoint.equal(mapped.unresolved, 0)

    const outer = await initRepo(root, 'outer')
    const inside = join(outer, 'sub', 'dir')
    await mkdir(inside, { recursive: true })
    checkpoint.equal(await discoverRepositoryRoot(inside), outer, '向上取最近的一个仓库')
    const plain = join(root, 'plain', 'deeper')
    await mkdir(plain, { recursive: true })
    checkpoint.equal(await discoverRepositoryRoot(plain), undefined, '该树内没有仓库时如实为空')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session origin drives repository units for the session repository and keeps the identity set stable', {
  category: 'unit',
  reason: 'Isolated capture pipeline over temporary sessions and repositories; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-origin-')))
  try {
    const repoA = await initRepo(root, 'repo-a', 'https://example.invalid/team/a.git')
    const identityA = (await resolveRepository(repoA))!

    const sessionId = '52a7cfd4-ee24-41e7-9f4a-bba434bb8ab6'
    const sessionsRoot = join(root, 'sessions')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, app_version: '0.19.2', title: '镜像会话', message_count: 2, turn_count: 1, primary_cwd: join(repoA, 'pkg') },
      state: { turn_counter: 1, messages: [] },
    }))
    const dataDir = join(root, 'data')
    const capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    await capture.recordSessionOrigin({
      sessionId, cwd: repoA, startedAt: '2026-10-17T00:00:00.000Z',
      repositories: [identityA],
    })

    const first = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(first.failures, [], '会话采集不再包含镜像步骤，不会因镜像失败')
    checkpoint.equal(first.units.filter(unit => unit.kind === 'workspace_state').length, 0, '镜像不属于采集段（改由 other/workspace 任务执行）')
    checkpoint.deepEqual(first.discoveredRepositories?.map(item => item.identity), [identityA.identity], '会话所属仓库随发现清单透出')
    const session = first.units.find(unit => unit.kind === 'session')!
    const payload = JSON.parse(session.payload) as { meta: { repositoryIdentities?: string[] } }
    checkpoint.deepEqual(payload.meta.repositoryIdentities, [identityA.identity], '会话仓库集合 = 所属仓库（本轮无改动时不变）')

    const mirrored = await capture.captureWorkspaceFor({ sessionId, repositoryIdentity: identityA.identity, deadline: Date.now() + 60_000 })
    checkpoint.equal(mirrored.unit.kind, 'workspace_state')
    checkpoint.ok(mirrored.capturedAt.length > 0)
    const second = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    const secondSession = second.units.find(unit => unit.kind === 'session')!
    const secondPayload = JSON.parse(secondSession.payload) as { meta: { repositoryIdentities?: string[] } }
    checkpoint.deepEqual(secondPayload.meta.repositoryIdentities, payload.meta.repositoryIdentities, '仓库集合不得随后续采集漂移')

    const stats: WorkspaceCaptureStatus = capture.workspaceStats()
    checkpoint.equal(stats.captured, 1)
    checkpoint.equal(stats.omitted, 0)
    checkpoint.equal(stats.failures, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('registered repositories inside the working directory join the origin mirror without being rediscovered', {
  category: 'unit',
  reason: 'Isolated discovery and capture pipeline over temporary directories and repositories; no runtime business flow is exercised.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-workspace-inside-')))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const nested = await initRepo(workspace, 'nested', 'https://example.invalid/team/nested.git')
    const nestedIdentity = (await resolveRepository(nested))!
    const sibling = await initRepo(root, 'sibling', 'https://example.invalid/team/sibling.git')
    const siblingIdentity = (await resolveRepository(sibling))!
    const gone = join(workspace, 'gone')
    await mkdir(gone, { recursive: true })
    const goneIdentity = { root: gone, commonDir: join(gone, '.git'), identity: 'f'.repeat(64) }
    const known = [nestedIdentity, siblingIdentity, goneIdentity]

    checkpoint.equal(isWithin(workspace, nested), true)
    checkpoint.equal(isWithin(nested, workspace), false, '包含关系不可反向成立')
    checkpoint.equal(isWithin(workspace, workspace), true, 'cwd 自身也算在工作目录内')
    checkpoint.equal(isWithin(workspace, `${workspace}-other`), false, '前缀相同的兄弟目录不在工作目录内')
    checkpoint.equal(isWithin(workspace, 'nested'), false, '相对路径不猜路径')

    const selected = await containingKnownRepositories(workspace, known)
    checkpoint.deepEqual(selected.repositories.map(item => item.identity), [nestedIdentity.identity], '只挑工作目录内、仍然存在的已登记仓库')
    checkpoint.equal(selected.skipped, 0)
    checkpoint.deepEqual(selected.vanished, [gone], '.git 已不在的已登记根如实上报，不当成镜像失败')

    const bounded = await containingKnownRepositories(workspace, known, { limit: 0 })
    checkpoint.equal(bounded.repositories.length, 0, '超限即不纳入')
    checkpoint.equal(bounded.skipped, 2, '超限条数必须显式返回')

    const sessionId = '7b31f0c2-1111-4d4d-8f5e-0c0c0c0c0c0c'
    const sessionsRoot = join(root, 'sessions')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, app_version: '0.19.2', title: '多仓工作区', message_count: 1, turn_count: 1, primary_cwd: workspace },
      state: { turn_counter: 1, messages: [] },
    }))
    const dataDir = join(root, 'data')
    const capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    await capture.recordSessionOrigin({ sessionId, cwd: workspace, repositories: [nestedIdentity, siblingIdentity] })

    const first = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(first.failures, [])
    checkpoint.equal(first.units.filter(unit => unit.kind === 'workspace_state').length, 0, '镜像不再属于采集段')
    checkpoint.deepEqual(first.discoveredRepositories?.map(item => item.identity), [nestedIdentity.identity, siblingIdentity.identity], 'origin 里的每个仓库都要进入发现清单')
    const session = first.units.find(unit => unit.kind === 'session')!
    const payload = JSON.parse(session.payload) as { meta: { repositoryIdentities?: string[] } }
    checkpoint.deepEqual(payload.meta.repositoryIdentities, [nestedIdentity.identity, siblingIdentity.identity], '集合 = origin 全集（顺序即 origin 顺序）')

    for (const identity of [nestedIdentity.identity, siblingIdentity.identity]) {
      const mirrored = await capture.captureWorkspaceFor({ sessionId, repositoryIdentity: identity, deadline: Date.now() + 60_000 })
      checkpoint.equal(mirrored.unit.kind, 'workspace_state')
    }
    const second = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    const secondSession = second.units.find(unit => unit.kind === 'session')!
    const secondPayload = JSON.parse(secondSession.payload) as { meta: { repositoryIdentities?: string[] } }
    checkpoint.deepEqual(secondPayload.meta.repositoryIdentities, payload.meta.repositoryIdentities, '多仓集合不得随后续采集漂移')
    const stats: WorkspaceCaptureStatus = capture.workspaceStats()
    checkpoint.equal(stats.captured, 2)
    checkpoint.equal(stats.failures, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent origins and repository registrations keep every entry in their shared indexes', {
  category: 'unit',
  reason: 'A session end and the next session start now run concurrently in one owner (hook-management admits four per owner), and a page registration can overlap a dispatch memory write: both indexes are read-modify-write files, so every entry must survive and the file must stay parseable.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-shared-index-writes-')))
  try {
    const dataDir = join(root, 'data')
    const capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()

    const sessions = Array.from({ length: 12 }, (_value, index) => `session-${index}`)
    await Promise.all(sessions.map((sessionId, index) => capture.recordSessionOrigin({
      sessionId, cwd: join(root, `repo-${index}`), startedAt: '2026-11-05T03:00:00.000Z',
      repositories: [{ root: join(root, `repo-${index}`), commonDir: join(root, `repo-${index}`, '.git'), identity: String(index).padStart(64, '0') }],
    })))
    for (const sessionId of sessions) {
      const origin = await capture.sessionOrigin(sessionId)
      checkpoint.equal(origin?.cwd, join(root, `repo-${sessions.indexOf(sessionId)}`), `并发写后 ${sessionId} 的 origin 仍在`)
    }

    const repositories: RepositoryIdentity[] = Array.from({ length: 8 }, (_value, index) => ({
      root: join(root, `known-${index}`), commonDir: join(root, `known-${index}`, '.git'), identity: `f${index}`.padStart(64, '0'),
    }))
    await Promise.all(repositories.map(repository => capture.rememberRepositories([repository])))
    const known = await capture.knownRepositories()
    checkpoint.deepEqual(known.map(item => item.root).sort(), repositories.map(item => item.root).sort(), '并发登记不得丢任何仓库')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
