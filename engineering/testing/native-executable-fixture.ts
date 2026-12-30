// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { chmod, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

export async function writeNativeExecutable(entry:string,source:string){
  if(process.platform!=='win32'){await writeFile(entry,source);await chmod(entry,0o755);return}
  const script=entry+'.cjs',launcher=entry+'.cs'
  await writeFile(script,source)
  const literal=(text:string)=>'@"'+text.replaceAll('"','""')+'"'
  await writeFile(launcher,`
using System;using System.Diagnostics;using System.IO;using System.Runtime.InteropServices;using System.Text;using System.Threading;
class NativeFixture {
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]static extern IntPtr CreateJobObject(IntPtr attributes,string name);
 [DllImport("kernel32.dll")]static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr data,uint length);
 [DllImport("kernel32.dll")]static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr handle);
 [StructLayout(LayoutKind.Sequential)]struct Limits{public long process,user;public uint flags;public UIntPtr minimum,maximum;public uint active;public UIntPtr affinity;public uint priority,scheduling;}
 [StructLayout(LayoutKind.Sequential)]struct Extended{public Limits basic;public ulong a,b,c,d,e,f;public UIntPtr processMemory,jobMemory,peakProcess,peakJob;}
 static string Quote(string value){var b=new StringBuilder("\\\"");int slashes=0;foreach(char c in value){if(c=='\\\\'){slashes++;continue;}if(c=='"'){b.Append('\\\\',slashes*2+1);b.Append(c);}else{b.Append('\\\\',slashes);b.Append(c);}slashes=0;}b.Append('\\\\',slashes*2);return b.Append('"').ToString();}
 static int Main(string[] args){
  Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
  var job=CreateJobObject(IntPtr.Zero,null);var limits=new Extended();limits.basic.flags=0x2000;
  var memory=Marshal.AllocHGlobal(Marshal.SizeOf(limits));Marshal.StructureToPtr(limits,memory,false);
  if(job==IntPtr.Zero||!SetInformationJobObject(job,9,memory,(uint)Marshal.SizeOf(limits)))throw new Exception("fixture job creation failed");Marshal.FreeHGlobal(memory);
  var arguments=new StringBuilder(Quote(${literal(script)}));foreach(var arg in args)arguments.Append(" ").Append(Quote(arg));
  var info=new ProcessStartInfo(${literal(process.execPath)},arguments.ToString()){UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,CreateNoWindow=true,WorkingDirectory=Environment.CurrentDirectory};
  using(var child=Process.Start(info)){
   if(!AssignProcessToJobObject(job,child.Handle)){child.Kill();throw new Exception("fixture process ownership failed");}
   var output=new Thread(()=>{string line;while((line=child.StandardOutput.ReadLine())!=null)Console.Out.WriteLine(line);});output.IsBackground=true;output.Start();
   var error=new Thread(()=>{string line;while((line=child.StandardError.ReadLine())!=null)Console.Error.WriteLine(line);});error.IsBackground=true;error.Start();
   var input=new Thread(()=>{try{string line;while((line=Console.ReadLine())!=null){child.StandardInput.WriteLine(line);child.StandardInput.Flush();}child.StandardInput.Close();}catch(IOException){}catch(InvalidOperationException){}});input.IsBackground=true;input.Start();
   child.WaitForExit();output.Join();error.Join();int code=child.ExitCode;CloseHandle(job);return code;
  }
 }
}`)
  const compiler=join(process.env.WINDIR??'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe')
  await promisify(execFile)(compiler,['/nologo','/target:exe','/out:'+entry,launcher],{cwd:dirname(entry),windowsHide:true})
}

export const nativeExecutableSource=(entry:string)=>process.platform==='win32'?entry+'.cjs':entry
