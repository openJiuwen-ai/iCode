// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, execFileSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { acquireFileLock, tryAcquireFileLock, fileLockHeld, posixFileLockCommand, posixFileLockProbe, shouldRetryFileLockError, toWindowsExtendedPath, windowsFileLockAcquireScript, windowsFileLockCommand, windowsFileLockHeld, windowsFileLockHelper, windowsFileLockProbeScript, windowsSystemRoot } from '../../../../shared/file-lock/file-lock.js'

caseTest('Windows SystemRoot admission accepts case variants and rejects absence or conflicting values', {
  category: 'unit', reason: 'The Windows environment name retains its OS contract in a case-sensitive Worker copy, without inventing a directory or accepting conflicting configuration.',
}, () => {
  for (const name of ['SystemRoot', 'SYSTEMROOT', 'systemroot']) checkpoint.equal(windowsSystemRoot({ [name]: 'C:\\Windows' }), 'C:\\Windows')
  checkpoint.equal(windowsSystemRoot({ SystemRoot: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows' }), 'C:\\Windows')
  checkpoint.throws(() => windowsSystemRoot({ WINDIR: 'C:\\Windows' }), /SystemRoot is required/)
  checkpoint.throws(() => windowsSystemRoot({ SYSTEMROOT: '' }), /SystemRoot is required/)
  checkpoint.throws(() => windowsSystemRoot({ SystemRoot: 'C:\\Windows', SYSTEMROOT: 'D:\\Windows' }), /conflicting SystemRoot/)
})

caseTest('Windows extended-length path normalization covers drive, UNC, already-prefixed and device paths', {
  category: 'unit', reason: 'PowerShell 5.1 / .NET File.Open fails above 260 characters without \\\\?\\ or \\\\?\\UNC\\ prefixes, and extended paths disable OS-level dot-segment and slash normalization.',
}, () => {
  const longDrivePath = `C:\\Users\\alice\\AppData\\Local\\icode-teams\\configuration-sessions\\${'a'.repeat(64)}\\${'b'.repeat(64)}\\${'c'.repeat(64)}.json.lock`
  checkpoint.ok(longDrivePath.length > 260)
  checkpoint.equal(toWindowsExtendedPath(longDrivePath), `\\\\?\\${longDrivePath}`)
  checkpoint.equal(toWindowsExtendedPath("c:/dir/sub/../nested/./operation's.lock"), "\\\\?\\c:\\dir\\nested\\operation's.lock")
  checkpoint.equal(toWindowsExtendedPath('\\\\server\\share\\dir\\file.lock'), '\\\\?\\UNC\\server\\share\\dir\\file.lock')
  checkpoint.equal(toWindowsExtendedPath('//server/share/dir/../sub/./file.lock'), '\\\\?\\UNC\\server\\share\\sub\\file.lock')
  checkpoint.equal(toWindowsExtendedPath('\\\\?\\C:\\already\\prefixed.lock'), '\\\\?\\C:\\already\\prefixed.lock')
  checkpoint.equal(toWindowsExtendedPath('\\\\?\\C:/mixed/../prefixed.lock'), '\\\\?\\C:\\prefixed.lock')
  checkpoint.equal(toWindowsExtendedPath('//?/C:/already/prefixed.lock'), '\\\\?\\C:\\already\\prefixed.lock')
  checkpoint.equal(toWindowsExtendedPath('\\\\?\\UNC\\server\\share\\dir\\file.lock'), '\\\\?\\UNC\\server\\share\\dir\\file.lock')
  checkpoint.equal(toWindowsExtendedPath('//?/UNC/server/share/dir/../file.lock'), '\\\\?\\UNC\\server\\share\\file.lock')
  checkpoint.equal(toWindowsExtendedPath('\\\\.\\pipe\\icode-test'), '\\\\.\\pipe\\icode-test')
  checkpoint.equal(toWindowsExtendedPath('//./pipe/icode-test'), '\\\\.\\pipe\\icode-test')
})

caseTest('Windows file-lock scripts force UTF-8 output and classify sharing violations separately from permanent errors', {
  category: 'unit', reason: 'Chinese Windows emits GBK on stderr unless OutputEncoding is UTF-8, and permanent failures like UnauthorizedAccessException must exit 1 and fail fast instead of burning the 8s contention retry budget.',
}, () => {
  const acquireScript = windowsFileLockAcquireScript("C:\\ProgramData\\iCode's\\tools\\.chrys-management.lock")
  const probeScript = windowsFileLockProbeScript("C:\\ProgramData\\iCode's\\tools\\.chrys-management.lock")
  for (const script of [acquireScript, probeScript]) {
    checkpoint.ok(script.includes('[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)'), 'PowerShell script must force UTF-8 without BOM')
    checkpoint.ok(script.includes("\\\\?\\C:\\ProgramData\\iCode''s\\tools\\.chrys-management.lock"), 'PowerShell script must escape single quotes in extended path')
    checkpoint.ok(script.includes('$e -is [IO.IOException] -and (($e.HResult -band 65535) -in @(32,33))'), 'PowerShell script must match Win32 sharing/lock violations (32, 33)')
    checkpoint.ok(script.includes('exit 75'), 'sharing violations must exit with contention code 75')
    checkpoint.ok(script.includes('exit 1'), 'non-contention errors must exit with code 1')
    checkpoint.ok(script.includes('[Console]::Error.WriteLine('), 'error details must be emitted via UTF-8 stderr')
  }
  checkpoint.equal(shouldRetryFileLockError('win32', Object.assign(new Error('sharing violation'), { exitCode: 75 })), true)
  checkpoint.equal(shouldRetryFileLockError('win32', Object.assign(new Error('access denied'), { exitCode: 1 })), false)
  checkpoint.equal(shouldRetryFileLockError('win32', Object.assign(new Error('killed'), { exitCode: null })), false)
  checkpoint.equal(shouldRetryFileLockError('win32', new Error('timed out')), false)
  checkpoint.equal(shouldRetryFileLockError('linux', Object.assign(new Error('locked'), { exitCode: 75 })), false)
  checkpoint.equal(shouldRetryFileLockError('darwin', Object.assign(new Error('locked'), { exitCode: 75 })), false)
})

caseTest('Windows native file-lock helper selection respects case-insensitive env, extended paths and fails explicitly without fallback', {
  category: 'unit', reason: 'Installed Windows clients configure ICODE_FILE_LOCK_HELPER pointing to control-pipe.exe so lock acquisition avoids spawning PowerShell; invalid or conflicting helper configuration must fail fast instead of silently falling back.',
}, () => {
  const helper = 'C:\\Users\\alice\\AppData\\Local\\icode-teams\\app\\dist\\deploy\\win32-x64\\control-pipe.exe'
  const longLock = `C:\\Users\\alice\\AppData\\Local\\icode-teams\\configuration-sessions\\${'a'.repeat(64)}\\${'b'.repeat(64)}\\${'c'.repeat(64)}.lock`
  for (const key of ['ICODE_FILE_LOCK_HELPER', 'icode_file_lock_helper', 'Icode_File_Lock_Helper']) {
    checkpoint.equal(windowsFileLockHelper({ [key]: helper }), helper)
  }
  checkpoint.equal(windowsFileLockHelper({}), undefined)
  checkpoint.equal(windowsFileLockHelper({ ICODE_FILE_LOCK_HELPER: '   ' }), undefined)
  checkpoint.throws(() => windowsFileLockHelper({ ICODE_FILE_LOCK_HELPER: helper, icode_file_lock_helper: 'D:\\other\\control-pipe.exe' }), /conflicting ICODE_FILE_LOCK_HELPER/)
  checkpoint.throws(() => windowsFileLockHelper({ ICODE_FILE_LOCK_HELPER: 'relative\\control-pipe.exe' }), /must be an absolute path/)

  const acquireCmd = windowsFileLockCommand('acquire', longLock, { environment: { ICODE_FILE_LOCK_HELPER: helper } })
  checkpoint.equal(acquireCmd.file, `\\\\?\\${helper}`)
  checkpoint.deepEqual(acquireCmd.args, ['file-lock', `\\\\?\\${longLock}`])
  checkpoint.equal(acquireCmd.timeoutMs, 10_000)

  const probeCmd = windowsFileLockCommand('probe', longLock, { helper })
  checkpoint.equal(probeCmd.file, `\\\\?\\${helper}`)
  checkpoint.deepEqual(probeCmd.args, ['file-lock-probe', `\\\\?\\${longLock}`])
  checkpoint.equal(probeCmd.timeoutMs, 10_000)

  checkpoint.throws(() => windowsFileLockCommand('acquire', longLock, { helper: '' }), /must be an absolute path/)
  checkpoint.throws(() => windowsFileLockCommand('probe', longLock, { helper: 'relative\\control-pipe.exe' }), /must be an absolute path/)

  const psCmd = windowsFileLockCommand('acquire', longLock, { environment: { SystemRoot: 'C:\\Windows' } })
  checkpoint.ok(psCmd.file.endsWith('powershell.exe'))
  checkpoint.ok(psCmd.args.includes('-Command'))
})

caseTest('acquireFileLock fails fast when the parent directory does not exist instead of exhausting the retry budget', {
  category: 'unit', reason: 'Permanent filesystem errors (such as missing parent directories or permission denial) must fail immediately rather than retrying for 8 seconds.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lock-fast-fail-'))
  try {
    const missingLockPath = join(root, 'missing-parent', '.teams-configuration.lock')
    const started = Date.now()
    await checkpoint.rejects(acquireFileLock(missingLockPath), /client operation lock failed/)
    const elapsedMs = Date.now() - started
    const maxBudgetMs = process.platform === 'win32' ? 7_500 : 3_000
    checkpoint.ok(elapsedMs < maxBudgetMs, `expected fast fail (<${maxBudgetMs}ms), took ${elapsedMs}ms`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('native file locks acquire, contend, probe and release cleanly on paths exceeding 260 characters', {
  category: 'harness', reason: 'Configuration session locks under hashed subdirectories exceed Windows legacy 260-char MAX_PATH; real OS lock acquisition, contention, probing and release must work beyond 260 chars.',
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-long-lock-'))
  try {
    const parentDir = join(root, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64))
    await mkdir(parentDir, { recursive: true })
    const lockPath = join(parentDir, `${'d'.repeat(64)}.json.lock`)
    checkpoint.ok(lockPath.length > 260, `expected >260 char lock path, got ${lockPath.length}`)
    const windows = process.platform === 'win32'
    const probe = async () => {
      if (windows) return windowsFileLockHeld(lockPath)
      const { file, args } = posixFileLockProbe(lockPath)
      try {
        execFileSync(file, args, { stdio: 'pipe', timeout: 5_000 })
        return false
      } catch (error) {
        if ((error as { status?: number }).status === 75) return true
        throw error
      }
    }
    if (windows) checkpoint.equal(await probe(), false)
    else await checkpoint.rejects(probe)
    await checkpoint.rejects(lstat(lockPath), { code: 'ENOENT' })
    const release = await acquireFileLock(lockPath)
    try {
      checkpoint.doesNotThrow(() => release.assertHeld())
      checkpoint.equal(await probe(), true)
      await checkpoint.rejects(acquireFileLock(lockPath, { waitMs: 200 }), /client operation lock failed/)
    } finally {
      await release()
    }
    checkpoint.throws(() => release.assertHeld(), /lock was lost/)
    checkpoint.equal(await probe(), false)
    const reacquired = await acquireFileLock(lockPath)
    await reacquired()
  } finally {
    await rm(root, { recursive: true })
  }
})

caseTest('native file locks in Workers respect Windows environment casing and retain exclusive ownership', {
  category: 'harness', reason: 'Real compiled Workers receive an uppercase Windows environment key, own a kernel lock, reject a competing owner and release it for reacquisition.', timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-lock-'))
  let worker: Worker | undefined
  let exited: Promise<number> | undefined
  try {
    const entry = join(root, 'worker.mjs'), lock = join(root, 'operation.lock')
    const source = fileURLToPath(new URL('../../../../shared/file-lock/file-lock.ts', import.meta.url))
    await build({ stdin: { contents: `import {parentPort,workerData} from 'node:worker_threads';
      import {acquireFileLock} from ${JSON.stringify(source)};
      let continueRelease; const released=new Promise(resolve=>continueRelease=resolve);parentPort.once('message',continueRelease);
      const release=await acquireFileLock(workerData); parentPort.postMessage('locked');
      await released; await release(); parentPort.close();`, resolveDir: process.cwd(), sourcefile: 'worker-lock.ts' },
      outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24' })
    const environment = { ...process.env }
    const systemRoot = process.env.SystemRoot
    for (const key of Object.keys(environment)) if (key.toLowerCase() === 'systemroot') delete environment[key]
    if (systemRoot) environment.SYSTEMROOT = systemRoot
    worker = new Worker(entry, { workerData: lock, env: environment, execArgv: [] })
    exited = new Promise(resolve => worker!.once('exit', resolve))
    checkpoint.deepEqual(await once(worker, 'message', { signal: t.signal }), ['locked'])
    t.signal.throwIfAborted()
    await checkpoint.rejects(acquireFileLock(lock), /client operation lock failed/)
    worker.postMessage('release')
    checkpoint.equal(await exited, 0)
    t.signal.throwIfAborted()
    const release = await acquireFileLock(lock)
    await release()
  } finally {
    if (worker) {
      worker.postMessage('release')
      if (t.signal.aborted) await worker.terminate()
      await exited
    }
    await rm(root, { recursive: true })
  }
})

caseTest('单次申请文件锁只把真实争用报告为忙，释放后可重试，路径错误明确失败', {
  category: 'unit', reason: '隔离临时文件上的多写端需要区分其他持有者、可用锁和文件系统异常。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-try-lock-'))
  try {
    const path = join(root, 'write.lock')
    const first = await acquireFileLock(path)
    try {
      checkpoint.equal(await tryAcquireFileLock(path), undefined)
      first.assertHeld()
    } finally { await first() }
    const second = await tryAcquireFileLock(path)
    if (!second) throw new Error('释放后应能重新取得文件锁')
    try { second.assertHeld() } finally { await second() }
    await checkpoint.rejects(tryAcquireFileLock(join(root, 'absent', 'write.lock')))
  } finally { await rm(root, { recursive: true }) }
})

caseTest('a completed release hands the file back for an immediate re-acquire', {
  category: 'unit', reason: 'Back-to-back catalog updates are the normal store cadence: on Windows the helper process releases FileShare.None a few ms after answering release, so an acquire right after a completed release must succeed (the Windows retry covers exactly that exit window); on Linux/macOS flock/lockf are free again as soon as release resolves.', timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lock-handoff-'))
  try {
    const lock = join(root, 'operation.lock')
    const first = await acquireFileLock(lock)
    await first()
    const second = await acquireFileLock(lock)
    await second()
    const third = await acquireFileLock(lock)
    await third()
  } finally {
    await rm(root, { recursive: true })
  }
})

caseTest('native lock inspection never creates a missing lock file', {
  category: 'harness', reason: 'The lock may disappear between the status lookup and the native probe during uninstall. A read-only probe must not recreate it.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lock-probe-'))
  try {
    const path = join(root, "operation's lock")
    const windows = process.platform === 'win32'
    const probe = async () => {
      if (windows) return windowsFileLockHeld(path)
      const { file, args } = posixFileLockProbe(path)
      try {
        execFileSync(file, args, { stdio: 'pipe', timeout: 5_000 })
        return false
      } catch (error) {
        if ((error as { status?: number }).status === 75) return true
        throw error
      }
    }
    if (windows) checkpoint.equal(await probe(), false)
    else await checkpoint.rejects(probe)
    checkpoint.equal(await fileLockHeld(path), false)
    await checkpoint.rejects(lstat(path), { code: 'ENOENT' })
    const release = await acquireFileLock(path)
    let launch: Promise<unknown> | undefined
    try {
      checkpoint.equal(await probe(), true)
      checkpoint.equal(await fileLockHeld(path), true)
      if (!windows) {
        const trueCommand = process.platform === 'darwin' ? '/usr/bin/true' : '/bin/true'
        const { file, args } = posixFileLockCommand(path, trueCommand, [], 3)
        launch = promisify(execFile)(file, args, { timeout: 5_000 })
        void launch.catch(() => undefined)
        await delay(250)
      }
    } finally { await release() }
    if (launch) await checkpoint.doesNotReject(launch)
    checkpoint.equal(await probe(), false)
    checkpoint.equal(await fileLockHeld(path), false)
  } finally {
    await rm(root, { recursive: true })
  }
})

caseTest('owned filesystem permissions enforce POSIX mode/ownership and reject symlinks across platforms without Windows runtime ACL mutation', {
  category: 'unit', reason: 'Exercises real POSIX uid/mode/chmod enforcement and cross-platform symlink/junction rejection against the production path helper without Windows PowerShell ACL calls.', timeout: 60000,
}, async () => {
  const { chmod, mkdir, stat, symlink, writeFile } = await import('node:fs/promises')
  const {
    assertOwnedPathPermissions,
    assertOwnedPathsPermissions,
    ensurePrivateDirectory,
    protectPrivatePath,
  } = await import('../../../../shared/atomic-file/permissions.js')
  const root = await mkdtemp(join(tmpdir(), "icode-owned-'path-"))
  let failure: unknown
  try {
    if (process.platform !== 'win32') {
      const safeSibling = join(root, 'safe-dir'), unsafeSibling = join(root, 'unsafe-dir')
      await mkdir(safeSibling, { mode: 0o700 }); await mkdir(unsafeSibling, { mode: 0o777 })
      await chmod(safeSibling, 0o700); await chmod(unsafeSibling, 0o777)
      await chmod(root, 0o700); await assertOwnedPathPermissions(root, true)
      await assertOwnedPathsPermissions([root, safeSibling], true)
      await checkpoint.rejects(assertOwnedPathsPermissions([root, unsafeSibling]), /filesystem ownership or permissions/)
      await chmod(root, 0o755); await assertOwnedPathPermissions(root)
      await checkpoint.rejects(assertOwnedPathPermissions(root, true), /private filesystem/)
      await chmod(root, 0o777)
      await checkpoint.rejects(assertOwnedPathPermissions(root), /filesystem ownership or permissions \(directory mode=0777, gid=\d+\)/)
      await checkpoint.rejects(assertOwnedPathPermissions(root, true), /private filesystem ownership or permissions required \(directory mode=0777, gid=\d+\)/)

      const linkPath = join(root, 'linked-safe')
      await symlink(safeSibling, linkPath)
      await checkpoint.rejects(assertOwnedPathPermissions(linkPath, 'standard'), /symbolic link/)
      await checkpoint.rejects(assertOwnedPathPermissions(linkPath, 'private'), /symbolic link/)

      const protectedDir = join(root, 'teams-private-dir')
      await mkdir(protectedDir, { mode: 0o755 })
      await chmod(protectedDir, 0o755)
      await ensurePrivateDirectory(protectedDir)
      checkpoint.equal((await stat(protectedDir)).mode & 0o777, 0o700)
      await assertOwnedPathPermissions(protectedDir, 'private')
      const protectedFile = join(protectedDir, 'secret.json')
      await writeFile(protectedFile, '{}', { mode: 0o644 })
      await chmod(protectedFile, 0o644)
      await protectPrivatePath(protectedFile)
      checkpoint.equal((await stat(protectedFile)).mode & 0o777, 0o600)
      await assertOwnedPathPermissions(protectedFile, 'private')
      await checkpoint.rejects(protectPrivatePath(linkPath), /symbolic link/)
    } else {
      const directoryPath = join(root, 'teams-private-dir')
      await ensurePrivateDirectory(directoryPath)
      const filePath = join(directoryPath, 'receipt.json')
      await writeFile(filePath, '{}')
      await protectPrivatePath(filePath)
      await assertOwnedPathsPermissions([directoryPath, filePath], 'private')
      await assertOwnedPathsPermissions([directoryPath, filePath], 'standard')

      await checkpoint.rejects(assertOwnedPathPermissions(join(root, 'missing-entry'), 'private'), { code: 'ENOENT' })

      const junctionPath = join(root, 'linked-dir')
      await symlink(directoryPath, junctionPath, 'junction')
      await checkpoint.rejects(assertOwnedPathPermissions(junctionPath, 'standard'), /symbolic link/)
      await checkpoint.rejects(assertOwnedPathPermissions(junctionPath, 'private'), /symbolic link/)
      await checkpoint.rejects(protectPrivatePath(junctionPath), /symbolic link/)
      await checkpoint.rejects(ensurePrivateDirectory(junctionPath), /regular directory/)
    }
  } catch (error) {
    failure = error
    throw error
  } finally {
    try { await rm(root, {recursive:true,force:true}) } catch (cleanupError) {
      if (failure !== undefined) throw new AggregateError([failure, cleanupError], 'Permission verification and fixture cleanup both failed')
      throw cleanupError
    }
  }
})

caseTest('POSIX UPG evaluation permits standard group-writable mode only for verified exclusive user private groups', {
  category: 'unit', reason: 'Verifies Linux umask 0002 (0775/0664) UPG exclusivity logic across local and NSS/LDAP accounts, parser boundaries, and fail-closed rejection for shared/root/private cases.', timeout: 60000,
}, async () => {
  const { chmod, mkdir, readFile, writeFile } = await import('node:fs/promises')
  const {
    assertOwnedPathPermissions,
    evaluateUserPrivateGroup,
    parsePosixGroupEntries,
    parsePosixPasswdEntries,
  } = await import('../../../../shared/atomic-file/permissions.js')

  const groups = parsePosixGroupEntries([
    '# comment',
    'root:x:0:',
    'shared-group:x:100:testuser,colleague',
    'testuser:x:21003:',
    'staff:x:20:testuser, alice',
    'malformed:line',
    'bad:x:notanumber:',
  ].join('\n'))
  checkpoint.deepEqual(groups, [
    { name: 'root', gid: 0, members: [] },
    { name: 'shared-group', gid: 100, members: ['testuser', 'colleague'] },
    { name: 'testuser', gid: 21003, members: [] },
    { name: 'staff', gid: 20, members: ['testuser', 'alice'] },
  ])

  const passwd = parsePosixPasswdEntries([
    '# comment',
    'root:x:0:0:root:/root:/bin/bash',
    'testuser:x:21003:21003::/home/testuser:/bin/bash',
    'colleague:x:21004:21004::/home/colleague:/bin/bash',
    '+::::::',
  ].join('\n'))
  checkpoint.deepEqual(passwd, [
    { username: 'root', uid: 0, gid: 0 },
    { username: 'testuser', uid: 21003, gid: 21003 },
    { username: 'colleague', uid: 21004, gid: 21004 },
  ])

  const baseFacts = {
    currentUid: 21003,
    currentGid: 21003,
    targetGid: 21003,
    passwdEntries: passwd,
    groupEntries: groups,
  }

  checkpoint.deepEqual(evaluateUserPrivateGroup(baseFacts), { exclusive: true })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    ...baseFacts,
    groupEntries: [{ name: 'testuser', gid: 21003, members: ['testuser'] }],
  }), { exclusive: true })

  checkpoint.deepEqual(evaluateUserPrivateGroup({
    currentUid: 21003,
    currentGid: 21003,
    targetGid: 21003,
    passwdEntries: [{ username: 'root', uid: 0, gid: 0 }],
    groupEntries: [{ name: 'root', gid: 0, members: [] }, { name: 'shared-group', gid: 100, members: [] }],
  }), { exclusive: true })

  checkpoint.deepEqual(evaluateUserPrivateGroup({ ...baseFacts, currentUid: 0, currentGid: 0, targetGid: 0 }), { exclusive: false, reason: 'root-uid' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({ ...baseFacts, targetGid: 100 }), { exclusive: false, reason: 'non-primary-gid' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({ ...baseFacts, groupEntries: [] }), { exclusive: false, reason: 'group-not-found' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    ...baseFacts,
    groupEntries: [{ name: 'staff', gid: 21003, members: [] }],
  }), { exclusive: false, reason: 'group-name-mismatch' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    ...baseFacts,
    groupEntries: [{ name: 'testuser', gid: 21003, members: ['testuser', 'colleague'] }],
  }), { exclusive: false, reason: 'shared-group-members' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    ...baseFacts,
    passwdEntries: [...passwd, { username: 'impostor', uid: 21005, gid: 21003 }],
  }), { exclusive: false, reason: 'shared-primary-gid' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    currentUid: 500,
    currentGid: 500,
    targetGid: 500,
    passwdEntries: [{ username: 'root', uid: 0, gid: 0 }],
    groupEntries: [],
  }), { exclusive: false, reason: 'system-uid' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    currentUid: 21003,
    currentGid: 10000,
    targetGid: 10000,
    passwdEntries: [{ username: 'root', uid: 0, gid: 0 }],
    groupEntries: [],
  }), { exclusive: false, reason: 'unverified-nss-gid' })
  checkpoint.deepEqual(evaluateUserPrivateGroup({
    currentUid: 21003,
    currentGid: 21003,
    targetGid: 21003,
    passwdEntries: [{ username: 'root', uid: 0, gid: 0 }],
    groupEntries: [{ name: 'shared-team', gid: 21003, members: ['colleague'] }],
  }), { exclusive: false, reason: 'local-group-conflict' })

  if (process.platform !== 'win32') {
    const root = await mkdtemp(join(tmpdir(), 'icode-upg-perm-'))
    try {
      const dir775 = join(root, 'sessions-dir')
      const file664 = join(dir775, 'session.json')
      await mkdir(dir775, { mode: 0o775 })
      await chmod(dir775, 0o775)
      await writeFile(file664, '{"ok":true}\n', { mode: 0o664 })
      await chmod(file664, 0o664)

      await checkpoint.rejects(assertOwnedPathPermissions(dir775, 'private'), /private filesystem ownership or permissions required \(directory mode=0775, gid=\d+\)/)
      await checkpoint.rejects(assertOwnedPathPermissions(file664, 'private'), /private filesystem ownership or permissions required \(file mode=0664, gid=\d+\)/)

      if (process.platform === 'darwin') {
        await checkpoint.rejects(assertOwnedPathPermissions(dir775, 'standard'), /filesystem ownership or permissions \(directory mode=0775, gid=\d+\)/)
        await checkpoint.rejects(assertOwnedPathPermissions(file664, 'standard'), /filesystem ownership or permissions \(file mode=0664, gid=\d+\)/)
      } else if (process.platform === 'linux') {
        const uid = process.getuid!()
        const gid = process.getgid!()
        const expectedExclusive = uid !== 0 && evaluateUserPrivateGroup({
          currentUid: uid,
          currentGid: gid,
          targetGid: gid,
          passwdEntries: parsePosixPasswdEntries(await readFile('/etc/passwd', 'utf8')),
          groupEntries: parsePosixGroupEntries(await readFile('/etc/group', 'utf8')),
        }).exclusive
        if (expectedExclusive) {
          await assertOwnedPathPermissions(dir775, 'standard')
          await assertOwnedPathPermissions(file664, 'standard')
        } else {
          await checkpoint.rejects(assertOwnedPathPermissions(dir775, 'standard'), /filesystem ownership or permissions \(directory mode=0775, gid=\d+, /)
          await checkpoint.rejects(assertOwnedPathPermissions(file664, 'standard'), /filesystem ownership or permissions \(file mode=0664, gid=\d+, /)
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})
