// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFile, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'
import { checkedProductionConfirmation, checkedProductionArchive } from '../../../engineering/release/src/production-archive.js'

export async function syncProductionArchive(taskDirectory: string, configFile: string) {
  const task = resolve(taskDirectory), info = await lstat(configFile)
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('production archive configuration must be private')
  const target = JSON.parse(await readFile(configFile, 'utf8')) as { ssh: string; directory: string; url: string }
  if (Object.keys(target).sort().join() !== 'directory,ssh,url' || !/^[A-Za-z0-9][A-Za-z0-9_.-]+$/.test(target.ssh)
    || !/^\/(var\/lib|opt|mnt)\/[A-Za-z0-9._/-]+$/.test(target.directory) || target.directory.split('/').includes('..')) throw new Error('invalid production archive destination')
  const confirmation = checkedProductionConfirmation(JSON.parse(await readFile(join(task, 'confirmation.request.json'), 'utf8')))
  const url = checkedProductionArchive(new URL(`releases/${confirmation.id}/confirmation.json`, target.url.endsWith('/') ? target.url : target.url + '/').href)
  const run = async (program: string, args: string[], input?: string) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 30 * 60_000 }); let stderr = ''
    child.stdout.resume(); child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-4096) })
    const done = new Promise<void>((accept, reject) => {
      child.once('error', reject)
      child.once('close', code => code === 0 ? accept() : reject(new Error(`${program} failed (${code}): ${stderr}`)))
      endChildStdin(child.stdin, input, {
        ignoreEpipe: false,
        onError: error => { child.kill('SIGKILL'); reject(error) },
      })
    })
    await done
  }
  const inventory = JSON.parse(await readFile(join(task, 'inventory.json'), 'utf8')) as Array<{ name: string; size: number; sha256: string }>
  if (!inventory.length || inventory.some(row => !/^[a-f0-9]{64}\.tgz$/.test(row.name) || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.size) || row.size <= 0)) throw new Error('invalid production transfer inventory')
  const scripts = Object.fromEntries(await Promise.all(['install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1'].map(async name => {
    const path = join(task, 'releases', confirmation.id, name)
    if (!(await lstat(path)).isFile()) throw new Error('production script must be a regular file')
    return [name, createHash('sha256').update(await readFile(path)).digest('hex')]
  })))
  const staging = `${target.directory}/.incoming-${confirmation.id}`
  await run('ssh', ['-o', 'BatchMode=yes', target.ssh, 'python3'], `import os,stat
root=${JSON.stringify(target.directory)}
if os.geteuid()!=0: raise RuntimeError('production archive synchronization requires its root operator')
path=''
for part in root.split('/'):
 if not part: continue
 path+='/'+part
 try: info=os.lstat(path)
 except FileNotFoundError: os.mkdir(path,0o755); info=os.lstat(path)
 if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_mode&0o022: raise RuntimeError('production archive traverses an unsafe directory')
for path in [root+'/packages',${JSON.stringify(staging)}]:
 try: os.mkdir(path,0o700)
 except FileExistsError:
  info=os.lstat(path)
  if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_mode&0o022: raise RuntimeError('unsafe production transfer directory')
`)

  await run('rsync', ['-a', '--no-perms', '--omit-dir-times', '--ignore-existing', '-e', 'ssh -o BatchMode=yes', `${join(task, 'packages')}/`, `${target.ssh}:${target.directory}/packages/`])
  await run('rsync', ['-a', '-e', 'ssh -o BatchMode=yes', `${join(task, 'releases', confirmation.id)}/`, `${target.ssh}:${staging}/`])
  const script = `import os,stat,hashlib,shutil
from pathlib import Path
root=Path(${JSON.stringify(target.directory)})
stage=Path(${JSON.stringify(staging)})
rows=${JSON.stringify(inventory)}
expected=${JSON.stringify(JSON.stringify(confirmation))}
scripts=${JSON.stringify(scripts)}
def digest(f):
 h=hashlib.sha256()
 for chunk in iter(lambda:f.read(1024*1024),b''): h.update(chunk)
 return h.hexdigest()
for row in rows:
 path=root/'packages'/row['name']
 info=path.lstat()
 if not stat.S_ISREG(info.st_mode) or info.st_size!=row['size']: raise RuntimeError('production package size differs')
 with path.open('rb') as f:
  if digest(f)!=row['sha256']: raise RuntimeError('production package digest differs')
  os.fsync(f.fileno())
 path.chmod(0o644)
if (stage/'confirmation.json').read_text()!=expected: raise RuntimeError('production confirmation transfer differs')
for name in ['confirmation.json',*scripts]:
 path=stage/name
 if not stat.S_ISREG(path.lstat().st_mode): raise RuntimeError('production script must be a regular file')
 with path.open('rb') as f:
  if name in scripts and digest(f)!=scripts[name]: raise RuntimeError('production script digest differs')
  os.fsync(f.fileno())
 path.chmod(0o644)
(root/'packages').chmod(0o755)
fd=os.open(root/'packages',os.O_RDONLY|os.O_DIRECTORY)
try: os.fsync(fd)
finally: os.close(fd)
(root/'releases').mkdir(mode=0o755,exist_ok=True)
stage.chmod(0o755)
final=root/'releases'/${JSON.stringify(confirmation.id)}
if final.exists():
 if (final/'confirmation.json').read_text()!=expected: raise RuntimeError('immutable production confirmation differs')
 for name in scripts:
  path=final/name
  if not stat.S_ISREG(path.lstat().st_mode) or path.read_bytes()!=(stage/name).read_bytes(): raise RuntimeError('immutable production script differs')
 for name in scripts: (final/name).chmod(0o644)
 shutil.rmtree(stage)
else: stage.rename(final)
fd=os.open(root/'releases',os.O_RDONLY|os.O_DIRECTORY)
try: os.fsync(fd)
finally: os.close(fd)
`
  await run('ssh', ['-o', 'BatchMode=yes', target.ssh, 'python3'], script)
  return { confirmationId: confirmation.id, confirmationUrl: url, synchronized: true, packages: inventory.length }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [task, config, ...extra] = process.argv.slice(2)
  if (!task || !config || extra.length) throw new Error('usage: sync-production PRIVATE_CONFIRMATION_TASK PRIVATE_ARCHIVE_CONFIG')
  console.log(JSON.stringify(await syncProductionArchive(task, config)))
}
