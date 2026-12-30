// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { promises as fsPromises } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { assertRealDirectoryChainOrMissing, assertRealDirectoryOrMissing, atomicReadUtf8, atomicRemove, atomicRemoveIfPresent, atomicRemoveTree, atomicRename, atomicWrite, cleanupStagingPath, DEFAULT_WINDOWS_TRANSIENT_TIMEOUT_MS, ensureRealDirectoryChain, retryWindowsTransientAccess, serializeImmutablePath, writeImmutableFile } from '../../../shared/atomic-file/atomic-file.js'
import { assertContainedPath, removeContainedPath } from '../../../shared/atomic-file/permissions.js'

caseTest('atomicWrite creates parent directories, applies POSIX permissions and leaves zero temporary files', {
  category: 'unit',
  reason: 'Locks the shared flush-and-rename persistence primitive across nested creation, overwrite and permission modes.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-file-')))
  try {
    const target = join(root, 'nested', 'state', 'record.json')
    await atomicWrite(target, JSON.stringify({ revision: 1, text: '中文原子写入' }), 0o600)
    checkpoint.deepEqual(JSON.parse(await readFile(target, 'utf8')), { revision: 1, text: '中文原子写入' })
    if (process.platform !== 'win32') {
      checkpoint.equal((await stat(target)).mode & 0o777, 0o600)
    }
    await atomicWrite(target, JSON.stringify({ revision: 2, text: 'updated' }), 0o644)
    checkpoint.deepEqual(JSON.parse(await readFile(target, 'utf8')), { revision: 2, text: 'updated' })
    checkpoint.deepEqual(await readdir(join(root, 'nested', 'state')), ['record.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('atomicWrite removes its temporary file and preserves explicit failure when rename is rejected', {
  category: 'unit',
  reason: 'A rejected rename (such as a directory occupying the target path) must surface explicitly and clean up its temporary sibling.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-file-error-')))
  try {
    const directoryTarget = join(root, 'occupied-by-directory')
    await mkdir(directoryTarget)
    await checkpoint.rejects(
      atomicWrite(directoryTarget, '{"never":"committed"}', 0o600),
      (error: NodeJS.ErrnoException) => ['EISDIR', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code ?? ''),
    )
    checkpoint.deepEqual(await readdir(root), ['occupied-by-directory'], 'failed rename must not leak .icode-* temp files')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('atomicWrite never exposes a truncated or corrupt target file across SIGKILL interruption', {
  category: 'unit',
  reason: 'Spawns a tight writer loop and kills it mid-flight with SIGKILL; readers must see either the prior complete JSON or a complete newer revision.',
  timeout: 20_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-file-sigkill-')))
  try {
    const target = join(root, 'state.json')
    const initialPayload = 'A'.repeat(32_768)
    await atomicWrite(target, JSON.stringify({ seq: 0, checksum: `0:${initialPayload.length}`, body: initialPayload }), 0o600)

    const moduleHref = pathToFileURL(join(import.meta.dirname, '../../../shared/atomic-file/atomic-file.ts')).href
    const writerScript = join(root, 'writer.mjs')
    await writeFile(writerScript, `
      import { atomicWrite } from ${JSON.stringify(moduleHref)};
      const target = ${JSON.stringify(target)};
      const pad = 'B'.repeat(49_152);
      let seq = 1;
      for (;;) {
        const body = pad + ':' + seq;
        await atomicWrite(target, JSON.stringify({ seq, checksum: seq + ':' + body.length, body }), 0o600);
        if (seq === 3 && process.send) process.send('writing');
        seq++;
      }
    `)
    const child = spawn(process.execPath, ['--import', 'tsx', writerScript], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exited = once(child, 'exit')
    try {
      const [message] = await once(child, 'message')
      checkpoint.equal(message, 'writing')
      await new Promise(resolve => setTimeout(resolve, 15))
      child.kill('SIGKILL')
      await exited
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await exited
      }
    }

    const raw = await readFile(target, 'utf8')
    const parsed = JSON.parse(raw) as { seq: number; checksum: string; body: string }
    checkpoint.ok(Number.isSafeInteger(parsed.seq) && parsed.seq >= 3, `expected seq >= 3, got ${parsed.seq}`)
    checkpoint.equal(parsed.checksum, `${parsed.seq}:${parsed.body.length}`, 'committed JSON payload must be complete and self-consistent')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('atomicRemove detaches regular files without leaving temporary siblings or hiding missing/directory errors', {
  category: 'unit',
  reason: 'Verifies the rename-before-unlink removal primitive preserves ENOENT and directory rejection while letting concurrent readers observe only complete payloads or ENOENT.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-remove-')))
  try {
    const target = join(root, 'owner.json')
    await checkpoint.rejects(
      atomicRemove(target),
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    )
    const dir = join(root, 'dir-target')
    await mkdir(dir)
    await checkpoint.rejects(
      atomicRemove(dir),
      (error: NodeJS.ErrnoException) => error.code === 'EISDIR',
    )
    checkpoint.deepEqual(await readdir(root), ['dir-target'])

    let stopping = false
    const reader = (async () => {
      let reads = 0
      while (!stopping) {
        try {
          const parsed = JSON.parse(await readFile(target, 'utf8')) as { seq: number }
          checkpoint.equal(typeof parsed.seq, 'number')
        } catch (error) {
          checkpoint.equal((error as NodeJS.ErrnoException).code, 'ENOENT')
        }
        reads++
      }
      return reads
    })()

    try {
      for (let seq = 1; seq <= 40; seq++) {
        await atomicWrite(target, JSON.stringify({ seq }), 0o600)
        await atomicRemove(target)
      }
    } finally {
      stopping = true
    }
    checkpoint.ok((await reader) > 0)
    checkpoint.deepEqual(await readdir(root), ['dir-target'], 'atomicRemove must leave no .icode-remove-* files behind')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('retryWindowsTransientAccess retries bounded win32 EPERM/EBUSY only and fails immediately for persistent or non-Windows errors', {
  category: 'unit',
  reason: 'Proves the bounded win32 transient NTFS retry converges on transient EPERM/EBUSY while never masking persistent EPERM, EACCES, ENOENT, or non-Windows EPERM.',
}, async () => {
  const errno = (code: string, message: string) => Object.assign(new Error(message), { code })

  let winAttempts = 0
  const converged = await retryWindowsTransientAccess(async () => {
    winAttempts++
    if (winAttempts === 1) throw errno('EPERM', 'NTFS STATUS_DELETE_PENDING')
    if (winAttempts === 2) throw errno('EBUSY', 'transient antivirus lock')
    return 'ok'
  }, { platform: 'win32', timeoutMs: 200, delayMs: 5 })
  checkpoint.equal(converged, 'ok')
  checkpoint.equal(winAttempts, 3)

  let persistentAttempts = 0
  await checkpoint.rejects(
    retryWindowsTransientAccess(async () => {
      persistentAttempts++
      throw errno('EPERM', 'persistent ACL deny')
    }, { platform: 'win32', timeoutMs: 35, delayMs: 10 }),
    (error: NodeJS.ErrnoException) => error.code === 'EPERM' && /persistent ACL deny/.test(error.message),
  )
  checkpoint.ok(persistentAttempts >= 2, `expected bounded win32 retries before failing, saw ${persistentAttempts}`)

  let linuxAttempts = 0
  await checkpoint.rejects(
    retryWindowsTransientAccess(async () => {
      linuxAttempts++
      throw errno('EPERM', 'posix permission error')
    }, { platform: 'linux', timeoutMs: 200, delayMs: 5 }),
    (error: NodeJS.ErrnoException) => error.code === 'EPERM',
  )
  checkpoint.equal(linuxAttempts, 1, 'non-Windows EPERM must fail immediately without retry')

  let eaccesAttempts = 0
  await checkpoint.rejects(
    retryWindowsTransientAccess(async () => {
      eaccesAttempts++
      throw errno('EACCES', 'access denied')
    }, { platform: 'win32', timeoutMs: 200, delayMs: 5 }),
    (error: NodeJS.ErrnoException) => error.code === 'EACCES',
  )
  checkpoint.equal(eaccesAttempts, 1, 'non-transient EACCES must not be retried even on win32')

  let enoentAttempts = 0
  await checkpoint.rejects(
    retryWindowsTransientAccess(async () => {
      enoentAttempts++
      throw errno('ENOENT', 'missing file')
    }, { platform: 'win32', timeoutMs: 200, delayMs: 5 }),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )
  checkpoint.equal(enoentAttempts, 1, 'ENOENT must not be retried even on win32')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-read-remove-')))
  try {
    const file = join(root, 'repair.request')
    await atomicRemoveIfPresent(file)
    await atomicWrite(file, '{"id":"abc"}', 0o600)
    checkpoint.equal(await atomicReadUtf8(file), '{"id":"abc"}')
    await atomicRemoveIfPresent(file)
    await checkpoint.rejects(atomicReadUtf8(file), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('retryWindowsTransientAccess default win32 budget recovers >1s Defender lock and throws persistent EPERM at budget expiry', {
  category: 'unit',
  reason: 'Real Windows Defender scans can lock record.json for >1s during rename; the default win32 retry window must survive locks exceeding 1s with gentle backoff while still propagating persistent EPERM explicitly once budget expires.',
  timeout: 15_000,
}, async () => {
  const errno = (code: string, message: string) => Object.assign(new Error(message), { code })
  checkpoint.ok(DEFAULT_WINDOWS_TRANSIENT_TIMEOUT_MS >= 5000, `expected default win32 retry budget >= 5000ms, got ${DEFAULT_WINDOWS_TRANSIENT_TIMEOUT_MS}`)

  const lockDurationMs = 1150
  const start = Date.now()
  let attempts = 0
  const recovered = await retryWindowsTransientAccess(async () => {
    attempts++
    if (Date.now() - start < lockDurationMs) {
      throw errno('EPERM', 'Windows Defender transient scan handle lock')
    }
    return 'committed'
  }, { platform: 'win32' })
  const elapsedMs = Date.now() - start
  checkpoint.equal(recovered, 'committed')
  checkpoint.ok(elapsedMs >= lockDurationMs, `expected recovery after ${lockDurationMs}ms lock, saw ${elapsedMs}ms`)
  checkpoint.ok(attempts >= 4 && attempts <= 20, `expected gentle backoff retries across >1s window, saw ${attempts} attempts`)

  const persistentStart = Date.now()
  let persistentAttempts = 0
  await checkpoint.rejects(
    retryWindowsTransientAccess(async () => {
      persistentAttempts++
      throw errno('EPERM', 'persistent target lock')
    }, { platform: 'win32', timeoutMs: 260, delayMs: 40, maxDelayMs: 100 }),
    (error: NodeJS.ErrnoException) => error.code === 'EPERM' && /persistent target lock/.test(error.message),
  )
  const persistentElapsed = Date.now() - persistentStart
  checkpoint.ok(persistentElapsed >= 240 && persistentElapsed < 1000, `expected persistent EPERM to fail promptly near budget, saw ${persistentElapsed}ms`)
  checkpoint.ok(persistentAttempts >= 3, `expected bounded retries before throwing persistent EPERM, saw ${persistentAttempts}`)
})

caseTest('assertContainedPath and removeContainedPath prevent prefix collisions, traversal, root wipes, and symlink/junction escapes', {
  category: 'unit',
  reason: 'Verifies the shared root-contained recursive removal primitive across normal deletion, missing targets, and escape vectors without touching files outside the root.',
}, async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'icode-contained-rm-')))
  const root = join(sandbox, 'managed')
  const siblingPrefix = join(sandbox, 'managed-evil')
  const external = join(sandbox, 'external-precious')
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    await mkdir(join(root, 'nested', 'leaf'), { recursive: true })
    await writeFile(join(root, 'nested', 'leaf', 'data.txt'), 'owned')
    await mkdir(siblingPrefix, { recursive: true })
    await writeFile(join(siblingPrefix, 'keep.txt'), 'keep-sibling')
    await mkdir(join(external, 'sub'), { recursive: true })
    await writeFile(join(external, 'sub', 'keep.txt'), 'keep-external')

    const checked = await assertContainedPath(root, join(root, 'nested'))
    checkpoint.equal(checked, join(root, 'nested'))
    await removeContainedPath(root, join(root, 'nested'))
    checkpoint.deepEqual(await readdir(root), [])

    await removeContainedPath(root, join(root, 'absent-dir'), { force: true })
    await checkpoint.rejects(
      removeContainedPath(root, join(root, 'absent-dir')),
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    )

    await checkpoint.rejects(removeContainedPath(root, siblingPrefix, { force: true }), /escapes root boundary/)
    await checkpoint.rejects(removeContainedPath(root, join(root, '..', 'external-precious'), { force: true }), /escapes root boundary/)
    await checkpoint.rejects(removeContainedPath(root, root, { force: true }), /escapes root boundary/)
    await checkpoint.rejects(removeContainedPath(join(sandbox, 'absent-root'), external, { force: true }), /escapes root boundary/)
    await removeContainedPath(join(sandbox, 'absent-root'), join(sandbox, 'absent-root', 'child'), { force: true })

    const linkedLeaf = join(root, 'escape-link')
    await symlink(external, linkedLeaf, dirLinkType)
    await checkpoint.rejects(removeContainedPath(root, linkedLeaf, { force: true }), /symbolic link is not allowed/)
    await checkpoint.rejects(removeContainedPath(root, join(linkedLeaf, 'sub'), { force: true }), /symbolic link is not allowed/)

    const linkedRoot = join(sandbox, 'linked-root')
    await symlink(external, linkedRoot, dirLinkType)
    await checkpoint.rejects(removeContainedPath(linkedRoot, join(linkedRoot, 'sub'), { force: true }), /root boundary must be a real directory/)

    checkpoint.equal(await readFile(join(siblingPrefix, 'keep.txt'), 'utf8'), 'keep-sibling')
    checkpoint.equal(await readFile(join(external, 'sub', 'keep.txt'), 'utf8'), 'keep-external')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

caseTest('atomicRename, atomicRemoveTree, cleanupStagingPath and assertRealDirectoryOrMissing handle win32 transient locks and symlink rejection', {
  category: 'unit',
  reason: 'Verifies atomicRename/atomicRemoveTree retry bounded win32 EPERM/EBUSY/ENOTEMPTY locks, propagate persistent/non-transient failures verbatim, preserve primary errors during staging cleanup, and reject symlinked or non-directory immutable cache targets.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-atomic-helpers-')))
  const origRename = fsPromises.rename
  const origRm = fsPromises.rm
  const errno = (code: string, message: string) => Object.assign(new Error(message), { code })
  try {
    const staging1 = join(root, '.prepare-1')
    const dest1 = join(root, 'dest-1')
    await mkdir(staging1)
    await writeFile(join(staging1, 'payload.txt'), 'ok-1')
    let attempts1 = 0
    fsPromises.rename = (async (src, dst) => {
      if (String(src) === staging1) {
        attempts1++
        if (attempts1 === 1) throw errno('EPERM', 'transient AV lock')
        if (attempts1 === 2) throw errno('EBUSY', 'transient scanner busy')
      }
      return origRename(src, dst)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    await atomicRename(staging1, dest1, { platform: 'win32', timeoutMs: 500, delayMs: 5 })
    checkpoint.equal(attempts1, 3)
    checkpoint.equal(await readFile(join(dest1, 'payload.txt'), 'utf8'), 'ok-1')

    const staging4 = join(root, '.prepare-4')
    const dest4 = join(root, 'dest-4-missing')
    await mkdir(staging4)
    let attempts4 = 0
    fsPromises.rename = (async (src, dst) => {
      if (String(src) === staging4) {
        attempts4++
        throw errno('EPERM', 'persistent handle lock on staging')
      }
      return origRename(src, dst)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    await checkpoint.rejects(
      atomicRename(staging4, dest4, { platform: 'win32', timeoutMs: 45, delayMs: 10 }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' && /persistent handle lock on staging/.test(error.message),
    )
    checkpoint.ok(attempts4 >= 2)

    let eaccesAttempts = 0
    fsPromises.rename = (async (src, dst) => {
      if (String(src) === staging4) {
        eaccesAttempts++
        throw errno('EACCES', 'real permission denied')
      }
      return origRename(src, dst)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    await checkpoint.rejects(
      atomicRename(staging4, dest4, { platform: 'win32', timeoutMs: 200, delayMs: 10 }),
      (error: NodeJS.ErrnoException) => error.code === 'EACCES',
    )
    checkpoint.equal(eaccesAttempts, 1)

    let linuxEpermAttempts = 0
    fsPromises.rename = (async (src, dst) => {
      if (String(src) === staging4) {
        linuxEpermAttempts++
        throw errno('EPERM', 'posix EPERM')
      }
      return origRename(src, dst)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    await checkpoint.rejects(
      atomicRename(staging4, dest4, { platform: 'linux', timeoutMs: 200, delayMs: 10 }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM',
    )
    checkpoint.equal(linuxEpermAttempts, 1)

    let rmAttempts = 0
    const dirToRemove = join(root, 'remove-enotempty')
    await mkdir(dirToRemove)
    fsPromises.rm = (async (target, options) => {
      if (String(target) === dirToRemove) {
        rmAttempts++
        if (rmAttempts === 1) throw errno('ENOTEMPTY', 'NTFS STATUS_DELETE_PENDING')
      }
      return origRm(target, options)
    }) as typeof fsPromises.rm
    syncBuiltinESMExports()
    await atomicRemoveTree(dirToRemove, { platform: 'win32', timeoutMs: 500, delayMs: 5 })
    checkpoint.equal(rmAttempts, 2)

    const primary = errno('EPERM', 'original rename EPERM') as NodeJS.ErrnoException & { cleanupError?: unknown }
    fsPromises.rm = (async () => { throw errno('EBUSY', 'staging still locked during cleanup') }) as typeof fsPromises.rm
    syncBuiltinESMExports()
    await cleanupStagingPath(staging4, primary)
    checkpoint.equal(primary.code, 'EPERM')
    checkpoint.equal((primary.cleanupError as NodeJS.ErrnoException)?.code, 'EBUSY')
    await checkpoint.rejects(
      cleanupStagingPath(staging4, undefined, { platform: 'linux' }),
      (error: NodeJS.ErrnoException) => error.code === 'EBUSY',
    )

    checkpoint.equal(await assertRealDirectoryOrMissing(join(root, 'absent-dir'), 'cache'), false)
    checkpoint.equal(await assertRealDirectoryOrMissing(dest1, 'cache'), true)
    const regularFile = join(root, 'regular-file')
    await writeFile(regularFile, 'not-a-dir')
    await checkpoint.rejects(assertRealDirectoryOrMissing(regularFile, 'cache'), /must be a real directory/)
    const externalDir = join(root, 'external-dir')
    await mkdir(externalDir)
    const linkTarget = join(root, 'symlink-dir')
    await symlink(externalDir, linkTarget, process.platform === 'win32' ? 'junction' : 'dir')
    await checkpoint.rejects(assertRealDirectoryOrMissing(linkTarget, 'cache'), /must be a real directory/)
  } finally {
    fsPromises.rename = origRename
    fsPromises.rm = origRm
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('writeImmutableFile creates fresh files directly without rename, repairs interrupted partials without clobbering primary errors, and serializeImmutablePath orders concurrent writers', {
  category: 'unit',
  reason: 'Verifies the zero-directory-rename immutable cache primitive avoids directory/temp renames on fresh paths, converges on identical existing files, atomically replaces truncated partials, preserves primary rename error if temp cleanup fails, and serializes same-path in-process writers.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-immutable-file-')))
  const origRename = fsPromises.rename
  const origRm = fsPromises.rm
  try {
    let renameCalls = 0
    fsPromises.rename = (async (src, dst) => {
      renameCalls++
      return origRename(src, dst)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()

    const file = join(root, 'nested', 'payload.js')
    await writeImmutableFile(file, 'export const v = 1;\n', 0o600)
    checkpoint.equal(renameCalls, 0, 'fresh immutable write must not rename files or directories')
    checkpoint.equal(await readFile(file, 'utf8'), 'export const v = 1;\n')
    checkpoint.deepEqual(await readdir(join(root, 'nested')), ['payload.js'])

    await writeImmutableFile(file, 'export const v = 1;\n', 0o600)
    checkpoint.equal(renameCalls, 0)

    await writeFile(file, 'export con')
    await writeImmutableFile(file, 'export const v = 1;\n', 0o600)
    checkpoint.equal(renameCalls, 1)
    checkpoint.equal(await readFile(file, 'utf8'), 'export const v = 1;\n')

    await writeFile(file, 'corrupt-partial')
    fsPromises.rename = (async () => {
      throw Object.assign(new Error('primary rename EPERM'), { code: 'EPERM' })
    }) as typeof fsPromises.rename
    fsPromises.rm = (async () => {
      throw Object.assign(new Error('secondary cleanup EBUSY'), { code: 'EBUSY' })
    }) as typeof fsPromises.rm
    syncBuiltinESMExports()
    await checkpoint.rejects(
      writeImmutableFile(file, 'export const v = 1;\n', 0o600, { platform: 'linux' }),
      (error: NodeJS.ErrnoException & { cleanupError?: NodeJS.ErrnoException }) =>
        error.code === 'EPERM' && error.cleanupError?.code === 'EBUSY',
    )
    await checkpoint.rejects(
      atomicWrite(join(root, 'atomic-preserve.json'), '{"ok":true}', 0o600, { platform: 'linux' }),
      (error: NodeJS.ErrnoException & { cleanupError?: NodeJS.ErrnoException }) =>
        error.code === 'EPERM' && error.cleanupError?.code === 'EBUSY',
    )
    fsPromises.rename = origRename
    fsPromises.rm = origRm
    syncBuiltinESMExports()

    const outsideDir = join(root, 'outside')
    await mkdir(outsideDir)
    const outsidePayload = join(outsideDir, 'same-bytes.js')
    await writeFile(outsidePayload, 'export const v = 1;\n')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    if (process.platform !== 'win32') {
      const symlinkFile = join(root, 'nested', 'linked-payload.js')
      await symlink(outsidePayload, symlinkFile)
      await checkpoint.rejects(
        writeImmutableFile(symlinkFile, 'export const v = 1;\n', 0o600, { trustedRoot: root }),
        /must be a regular file/,
      )
    }
    const dirCollision = join(root, 'nested', 'dir-as-file')
    await mkdir(dirCollision)
    await checkpoint.rejects(
      writeImmutableFile(dirCollision, 'export const v = 1;\n', 0o600, { trustedRoot: root }),
      /must be a regular file/,
    )
    const trustedCache = join(root, 'trusted-cache')
    await mkdir(trustedCache)
    const linkedSubdir = join(trustedCache, 'deploy')
    await symlink(outsideDir, linkedSubdir, linkType)
    await checkpoint.rejects(
      writeImmutableFile(join(linkedSubdir, 'escaped.js'), 'never-written', 0o600, { trustedRoot: trustedCache }),
      /must be a real directory/,
    )
    checkpoint.deepEqual(await readdir(outsideDir), ['same-bytes.js'], 'symlinked subdirectory must block writes outside trustedRoot')
    await checkpoint.rejects(
      assertRealDirectoryChainOrMissing(trustedCache, join(linkedSubdir, 'deep', 'child'), 'cache'),
      /must be a real directory/,
    )
    await checkpoint.rejects(
      ensureRealDirectoryChain(trustedCache, join(linkedSubdir, 'deep', 'child'), 'cache'),
      /must be a real directory/,
    )

    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let markFirstEntered!: () => void
    const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve })
    const first = serializeImmutablePath('same-key', async () => {
      order.push('start-1')
      markFirstEntered()
      await firstGate
      order.push('end-1')
    })
    await firstEntered
    const second = serializeImmutablePath('same-key', async () => {
      order.push('start-2')
      order.push('end-2')
    })
    releaseFirst()
    await Promise.all([first, second])
    checkpoint.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'])
  } finally {
    fsPromises.rename = origRename
    fsPromises.rm = origRm
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})
