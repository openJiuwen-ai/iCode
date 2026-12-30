// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
async function ownedExecute(command:string,args:string[],options:{timeout?:number;windowsHide?:boolean;maxBuffer:number;signal?:AbortSignal}) {
  const pending=execute(command,args,options)
  const closed=new Promise<void>(resolve=>pending.child.once('close',()=>resolve()))
  try{return await pending}finally{await closed}
}
const cancelled = 'CANCELLED'
export const windowsFileDialogSource = `using System;
using System.IO;
using System.Text;
using System.Windows.Forms;
internal static class FilePicker {
 [STAThread] private static int Main(string[] args) {
  try {
   if(args.Length != 1) throw new ArgumentException("Invalid file picker arguments");
   Application.EnableVisualStyles();
   using(Form owner=new Form()) using(OpenFileDialog picker=new OpenFileDialog()) {
    owner.Text="iCode Teams 文件选择器"; owner.ShowInTaskbar=true; owner.TopMost=true;
    owner.Size=new System.Drawing.Size(1,1); owner.StartPosition=FormStartPosition.CenterScreen;
    owner.Show(); owner.Activate();
    picker.Title="选择 Agent 程序"; picker.Filter="可执行程序 (*.exe)|*.exe";
    picker.CheckFileExists=true; picker.CheckPathExists=true; picker.Multiselect=false;
    DialogResult result=picker.ShowDialog(owner);
    if(result!=DialogResult.OK && result!=DialogResult.Cancel) throw new InvalidOperationException("Unknown file picker result");
    File.WriteAllText(args[0], result==DialogResult.OK ? picker.FileName : "${cancelled}", new UTF8Encoding(false));
   } return 0;
  } catch(Exception error) { Console.Error.WriteLine(error.ToString()); return 1; }
 }
}`
type Execute = (command:string,args:string[],options:{timeout?:number;windowsHide:boolean;maxBuffer:number;signal?:AbortSignal})=>Promise<unknown>
export async function runWindowsFileDialog(run:Execute=ownedExecute,systemRoot=process.env.SystemRoot??'C:\\Windows',signal?:AbortSignal):Promise<string> {
  const root=await mkdtemp(join(tmpdir(),'icode-file-picker-')),source=join(root,'picker.cs'),binary=join(root,'picker.exe'),result=join(root,'result.txt')
  try {
    await writeFile(source,windowsFileDialogSource,{mode:0o600})
    await run(join(systemRoot,'Microsoft.NET','Framework','v4.0.30319','csc.exe'),['/nologo','/target:winexe','/codepage:65001','/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll',`/out:${binary}`,source],{timeout:20_000,windowsHide:true,maxBuffer:16_384,signal})
    await run(binary,[result],{windowsHide:false,maxBuffer:16_384,signal})
    return await readFile(result,'utf8')
  } finally { await rm(root,{recursive:true,force:true}) }
}
export async function chooseWindowsAgentFile(dialog:()=>Promise<string>=runWindowsFileDialog):Promise<{cancelled:boolean;path?:string}> {
  const selected=(await dialog()).replace(/\r?\n$/,'')
  if(selected===cancelled)return {cancelled:true}
  if(!isAbsolute(selected)||/[\r\n\0]/.test(selected)||!selected.toLowerCase().endsWith('.exe')||!(await stat(selected)).isFile())throw new Error('系统文件选择器未返回有效的 EXE 文件')
  return {cancelled:false,path:await realpath(selected)}
}
export async function chooseLocalAgentFile(kind:'app'|'cli',signal?:AbortSignal):Promise<{cancelled:boolean;path?:string}> {
  if(process.platform==='win32')return await chooseWindowsAgentFile(()=>runWindowsFileDialog(undefined,undefined,signal))
  if(process.platform!=='darwin')throw new Error('当前系统请直接填写可执行程序绝对路径')
  let output:string
  try { output=(await ownedExecute('/usr/bin/osascript',['-e',`POSIX path of (choose file with prompt "选择 Agent ${kind==='app'?'App':'CLI'}"${kind==='app'?' of type {"com.apple.application-bundle"}':''})`],{maxBuffer:16_384,signal})).stdout }
  catch(error) { if(/\(-128\)\s*$/.test((error as {stderr?:string}).stderr??''))return {cancelled:true};throw error }
  const path=output.replace(/\r?\n$/,'')
  if(!isAbsolute(path)||/[\r\n\0]/.test(path))throw new Error('系统文件选择器未返回有效路径')
  const info=await stat(path)
  if(kind==='app'?!info.isDirectory()||!path.replace(/\/$/,'').endsWith('.app'):!info.isFile())throw new Error('所选路径不符合 Agent 类型')
  if(kind==='cli')await access(path,1)
  return {cancelled:false,path:await realpath(path)}
}

export type AgentFilePickerState = {pickerId:string;state:'waiting'|'selected'|'cancelled'|'failed';path?:string;error?:string}
export class AgentFilePickers {
  private rows=new Map<string,{value:AgentFilePickerState;abort:AbortController;done:Promise<void>;at:number}>()
  private stopped=false
  constructor(private readonly choose=chooseLocalAgentFile){}
  start(kind:'app'|'cli') {
    if(this.stopped)throw new Error('File picker service is stopping')
    for(const [id,row]of this.rows)if(row.value.state!=='waiting'&&Date.now()-row.at>300_000)this.rows.delete(id)
    if(this.rows.size>=32||[...this.rows.values()].filter(row=>row.value.state==='waiting').length>=4)throw new Error('Too many file picker operations')
    const pickerId=randomUUID(),abort=new AbortController(),value:AgentFilePickerState={pickerId,state:'waiting'}
    const done=Promise.resolve().then(()=>this.choose(kind,abort.signal)).then(result=>{
      Object.assign(value,abort.signal.aborted||result.cancelled?{state:'cancelled'}:{state:'selected',path:result.path})
    },error=>{Object.assign(value,{state:abort.signal.aborted&&error?.name==='AbortError'?'cancelled':'failed',error:error instanceof Error?error.message:String(error)})})
    this.rows.set(pickerId,{value,abort,done,at:Date.now()});return {...value}
  }
  status(id:string){const row=this.rows.get(id);if(!row)throw new Error('Unknown file picker operation');return {...row.value}}
  async cancel(id:string){const row=this.rows.get(id);if(!row)throw new Error('Unknown file picker operation');if(row.value.state==='waiting'){row.abort.abort();await row.done}return {...row.value}}
  async dispose(){this.stopped=true;await Promise.all([...this.rows.keys()].map(id=>this.cancel(id)));this.rows.clear()}
}
