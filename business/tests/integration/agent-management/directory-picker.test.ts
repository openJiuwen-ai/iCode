// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { chooseLinuxDirectory, chooseWindowsDirectory, cancelledDirectoryResult, windowsDirectoryDialogSource, runWindowsDirectoryDialog } from '@icode-teams/plugin-sdk/node/local-terminal'
import { AgentFilePickers, chooseWindowsAgentFile, runWindowsFileDialog, windowsFileDialogSource } from '@icode-teams/plugin-sdk/node/local-terminal'

caseTest('Agent picker operations own cancellation, cleanup and late results independently of HTTP requests', {category:'unit',reason:'Controlled native chooser lifetimes prove start is immediate, cancel waits for cleanup, failed windows stay explicit and disposal cancels every owned window.'},async()=>{
  const pending:Array<{finish:(value:{cancelled:boolean;path?:string})=>void;signal:AbortSignal}>=[]
  let cleaned=0
  const pickers=new AgentFilePickers(async(_kind,signal)=>await new Promise((resolve,reject)=>{
    pending.push({finish:resolve,signal:signal!})
    signal!.addEventListener('abort',()=>queueMicrotask(()=>{cleaned++;reject(Object.assign(new Error('cancelled'),{name:'AbortError'}))}),{once:true})
  }))
  const first=pickers.start('cli');await Promise.resolve()
  checkpoint.equal(pickers.status(first.pickerId).state,'waiting')
  checkpoint.equal((await pickers.cancel(first.pickerId)).state,'cancelled');checkpoint.equal(cleaned,1)
  pending[0].finish({cancelled:false,path:'/late.exe'});await Promise.resolve()
  checkpoint.equal(pickers.status(first.pickerId).state,'cancelled')
  const second=pickers.start('app');await Promise.resolve();pending[1].finish({cancelled:false,path:'/selected.exe'})
  await new Promise(resolve=>setImmediate(resolve));checkpoint.equal(pickers.status(second.pickerId).path,'/selected.exe')
  pickers.start('cli');pickers.start('cli');await Promise.resolve();await pickers.dispose()
  checkpoint.equal(cleaned,3);checkpoint.throws(()=>pickers.start('cli'),/stopping/)
  checkpoint.throws(()=>pickers.status('unknown'),/unknown|Unknown/)
  const failed=new AgentFilePickers(async()=>{throw Error('save dialog crashed')})
  const result=failed.start('cli');await new Promise(resolve=>setImmediate(resolve))
  checkpoint.equal(failed.status(result.pickerId).state,'failed');checkpoint.match(failed.status(result.pickerId).error!,/crashed/);await failed.dispose()
})

caseTest('Agent file selection preserves cancel and rejects non-EXE or malformed results', {category:'unit',reason:'An injected Windows system dialog checks real file identity and cancellation without opening a desktop window.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-file-picker-')),file=join(root,"中文 file's.exe")
  try {
    await writeFile(file,'fixture')
    checkpoint.deepEqual(await chooseWindowsAgentFile(async()=>file),{cancelled:false,path:await import('node:fs/promises').then(fs=>fs.realpath(file))})
    checkpoint.deepEqual(await chooseWindowsAgentFile(async()=>'CANCELLED\r\n'),{cancelled:true})
    for(const value of ['',root,'relative.exe',file+'\nother.exe'])await checkpoint.rejects(chooseWindowsAgentFile(async()=>value),/有效的 EXE/)
    const text=join(root,'not-executable.txt');await writeFile(text,'x')
    await checkpoint.rejects(chooseWindowsAgentFile(async()=>text),/有效的 EXE/)
    await checkpoint.rejects(chooseWindowsAgentFile(async()=>{throw new Error('permission denied')}),/permission denied/)
    let privateDirectory=''
    await checkpoint.rejects(runWindowsFileDialog(async(_command,args)=>{privateDirectory=dirname(args.at(-1)!);throw new Error('compile failed')}),/compile failed/)
    await checkpoint.rejects(stat(privateDirectory),{code:'ENOENT'})
    let calls=0
    await checkpoint.rejects(runWindowsFileDialog(async(_command,args,options)=>{if(++calls===1){privateDirectory=dirname(args.at(-1)!);checkpoint.equal(await readFile(args.at(-1)!,'utf8'),windowsFileDialogSource);checkpoint.ok(args.includes('/target:winexe'))}else {checkpoint.equal(options.timeout,undefined,'human selection has no execution deadline');throw Object.assign(new Error('dialog terminated'),{killed:true})}}),/dialog terminated/)
    await checkpoint.rejects(stat(privateDirectory),{code:'ENOENT'})
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Windows directory picker preserves selection and explicit cancellation while rejecting empty or failed results', { category: 'unit', reason: 'Injected native dialog results verify path validation and explicit cancellation without hiding helper failures.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-directory-picker-'))
  try {
    const selected = await chooseWindowsDirectory(root, async () => `\r\n${root}\r\n`)
    checkpoint.deepEqual(selected, { cancelled: false, cwd: root })
    const cancelled = await chooseWindowsDirectory(root, async () => `${cancelledDirectoryResult}\r\n`)
    checkpoint.deepEqual(cancelled, { cancelled: true })
    await checkpoint.rejects(chooseWindowsDirectory(root, async () => ''), /未返回有效选择结果/, 'empty output is a helper failure, not a user cancellation')
    await checkpoint.rejects(chooseWindowsDirectory(root, async () => 'unexpected\n' + root), /未返回有效选择结果/)
    const unicode = join(root, "中文 folder's path")
    await mkdir(unicode)
    checkpoint.deepEqual(await chooseWindowsDirectory(root, async () => unicode), { cancelled: false, cwd: unicode })
    await chooseWindowsDirectory(root, async () => {
      throw new Error('directory picker unavailable')
    }).then(() => checkpoint.fail('a failed dialog must not fall back to a guessed directory'), error => checkpoint.match(error.message, /unavailable/))
    const file = join(root, 'not-a-directory')
    await writeFile(file, 'x')
    await chooseWindowsDirectory(root, async () => `${file}\r\n`).then(() => checkpoint.fail('a file must not be accepted as a working directory'), error => checkpoint.match(error.message, /未返回有效目录/))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Windows folder selection uses one GUI process and cleans its private helper on completion or failure', { category: 'unit', reason: 'The production runner uses a controlled compiler and GUI executor to verify native subsystem, argument boundaries, cleanup and visible failure without opening a terminal.' }, async () => {
  const calls: Array<{ command: string; args: string[]; windowsHide: boolean }> = []
  const selected = "C:\\项目 folder's path"
  let privateDirectory = ''
  const execute = async (command: string, args: string[], options: { windowsHide: boolean }) => {
    calls.push({ command, args, windowsHide: options.windowsHide })
    if (calls.length === 1) {
      privateDirectory = dirname(args.at(-1)!)
      checkpoint.equal(await readFile(args.at(-1)!, 'utf8'), windowsDirectoryDialogSource)
      checkpoint.ok(args.includes('/target:winexe'), 'a GUI executable cannot allocate a PowerShell console')
      checkpoint.match(windowsDirectoryDialogSource, /\[STAThread\]/)
      checkpoint.match(windowsDirectoryDialogSource, /picker.ShowDialog\(owner\)/)
      return
    }
    checkpoint.equal(basename(command), 'picker.exe')
    checkpoint.deepEqual(args, [selected, join(privateDirectory, 'result.txt')])
    await writeFile(args[1], selected, 'utf8')
  }
  checkpoint.equal(await runWindowsDirectoryDialog(selected, execute, 'C:\\Windows'), selected)
  checkpoint.deepEqual(calls.map(call => [basename(call.command), call.windowsHide]), [['csc.exe', true], ['picker.exe', false]])
  await checkpoint.rejects(stat(privateDirectory), { code: 'ENOENT' })
  let attempted = 0
  await checkpoint.rejects(runWindowsDirectoryDialog(selected, async (_command, args) => {
    attempted++
    privateDirectory = dirname(args.at(-1)!)
    throw new Error('compiler denied')
  }, 'C:\\Windows'), /compiler denied/)
  checkpoint.equal(attempted, 1, 'compilation failure cannot launch a dialog or return a guessed path')
  await checkpoint.rejects(stat(privateDirectory), { code: 'ENOENT' })
})

caseTest('Linux directory picker uses zenity or kdialog, maps exit code 1 to cancel and refuses to guess without either tool', { category: 'unit', reason: 'Injected executors and a PATH holding a stub dialog verify the zenity/kdialog contract and that a host without either dialog reports it instead of silently returning another directory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linux-picker-'))
  const bin = join(root, 'bin')
  const previousPath = process.env.PATH
  try {
    await mkdir(bin)
    await writeFile(join(bin, 'zenity'), '')
    await chmod(join(bin, 'zenity'), 0o755)
    process.env.PATH = bin
    const calls: Array<{ command: string; args: string[] }> = []
    const chosen = await chooseLinuxDirectory(root, async (command, args) => {
      calls.push({ command, args })
      return `${root}\n`
    })
    checkpoint.deepEqual(chosen, { cancelled: false, cwd: root })
    checkpoint.match(calls[0]!.command, /zenity$/, 'zenity is preferred when present')
    checkpoint.ok(calls[0]!.args.includes('--directory'), 'zenity selects directories')
    const cancelled = await chooseLinuxDirectory(root, async () => {
      throw Object.assign(new Error('cancel'), { code: 1 })
    })
    checkpoint.deepEqual(cancelled, { cancelled: true }, 'exit code 1 is the documented cancel from both dialogs')
    await chooseLinuxDirectory(root, async () => {
      throw Object.assign(new Error('crash'), { code: 2 })
    }).then(() => checkpoint.fail('a real dialog failure must not be reported as a cancel'), error => checkpoint.match(error.message, /crash/))
    process.env.PATH = ''
    await chooseLinuxDirectory(root, async () => `${root}\n`).then(() => checkpoint.fail('a missing dialog must fail loudly'), error => checkpoint.match(error.message, /zenity 或 kdialog/))
  } finally {
    process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})
