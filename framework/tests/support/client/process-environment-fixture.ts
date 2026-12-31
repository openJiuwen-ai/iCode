// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import versions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { buildClientProcessRunners } from '../../../../engineering/release/build/client-process-runners.js'
import { ensureWindowsControlPipeHelper } from './windows-control-pipe-helper.js'
import { packAgentManagement } from '../../../../business/foundation/agent-management/pack.js'
import { packAgentAdapterIcode } from '../../../../business/domain/agent-adapter-icode/pack.js'
import { packAgentAdapterOpenCode } from '../../../../business/domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../../../business/domain/agent-adapter-pi/pack.js'
import { packAgentAdapterCodex } from '../../../../business/domain/agent-adapter-codex/pack.js'
import { join, resolve } from 'node:path'
import { processEnvironmentRunner } from './process-environment-runner.js'

export async function buildProcessEnvironmentFixture(directory: string) {
  const root = resolve(import.meta.dirname, '../../../..')
  const options = { bundle: true, platform: 'node' as const, format: 'esm' as const, target: 'node24',
    banner: { js: "import { createRequire as __fixtureRequire } from 'node:module';const require=__fixtureRequire(import.meta.url);" } }
  const tools = {
    'agent-adapter-icode': packAgentAdapterIcode,
    'agent-adapter-codex': packAgentAdapterCodex,
    'agent-adapter-opencode': packAgentAdapterOpenCode,
    'agent-adapter-pi': packAgentAdapterPi,
    'agent-management': packAgentManagement,
  }
  for (const id of Object.keys(tools) as Array<keyof typeof tools>) {
    const bundleDir = join(directory, 'bundles', id)
    await mkdir(bundleDir, { recursive: true })
    const artifact = await tools[id](versions.components[id], join(directory, id + '.json'))
    await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [file, contents] of Object.entries(artifact.files)) await writeFile(join(bundleDir, file), contents)
  }
  await build({ ...options, entryPoints: [join(root, 'framework/client/cli/src/index.ts')], outfile: join(directory, 'daemon/cli.mjs') })
  await build({ ...options, entryPoints: [processEnvironmentRunner], outfile: join(directory, 'daemon/run.mjs') })
  await build({ ...options, entryPoints: [join(root, 'framework/client/core/src/entry/client-core.ts')], outfile: join(directory, 'core/index.js') })
  await build({ ...options, entryPoints: [join(root, 'framework/shared/plugin-isolation/plugin-worker.ts')], outfile: join(directory, 'core/plugin-worker.js') })
  const fixtureHelperDir = join(directory, 'deploy', 'win32-x64')
  await mkdir(fixtureHelperDir, { recursive: true })
  const builtHelper = await ensureWindowsControlPipeHelper()
  if (builtHelper) {
    await copyFile(builtHelper, join(fixtureHelperDir, 'control-pipe.exe'))
  } else {
    await buildClientProcessRunners(
      { has: id => id === 'client-installer', version: '2.0.0', finalVersions: new Map(), declaredSkillVersions: {}, componentVersion: () => '2.0.0' },
      { outputRoot: directory, onlyWindowsControlPipe: true },
    )
  }
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`

export function processEnvironmentFixtureScript(directory: string, node: string, user: string): string {
  return `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
# The CI parent runs pwsh; its inherited PSModulePath can select Core modules in Windows PowerShell 5.1.
foreach($module in @('Microsoft.PowerShell.Security','CimCmdlets')) {
  Import-Module (Join-Path $PSHOME ('Modules\\'+$module+'\\'+$module+'.psd1')) -ErrorAction Stop
}
$root=${literal(directory)}
$node=${literal(node)}
$name=${literal(user)}
$created=$false
$registered=$false
$batchGranted=$false
$sid=$null
$task='teams-environment-'+$name
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class TeamsEnvironmentTestAccount {
  [StructLayout(LayoutKind.Sequential)] struct Attributes { public uint Length; public IntPtr Root,Name; public uint Flags; public IntPtr Descriptor,Quality; }
  [StructLayout(LayoutKind.Sequential)] struct Text { public ushort Length,MaximumLength; public IntPtr Buffer; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attributes, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, Text[] rights, uint count);
  [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, bool all, Text[] rights, uint count);
  [DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  [DllImport("ntdll.dll")] static extern uint RtlAdjustPrivilege(uint id,[MarshalAs(UnmanagedType.U1)]bool enable,[MarshalAs(UnmanagedType.U1)]bool thread,[MarshalAs(UnmanagedType.U1)]out bool previous);
  [DllImport("ntdll.dll")] static extern uint NtUnloadKey2(ref Attributes attributes,uint flags);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Check(uint status) { if(status!=0) throw new System.ComponentModel.Win32Exception((int)LsaNtStatusToWinError(status)); }
  public static void Stop(uint pid,string accountSid) {
    bool debug; Check(RtlAdjustPrivilege(20,true,false,out debug));
    try {
      IntPtr process=OpenProcess(0x101001,false,pid);
      if(process==IntPtr.Zero) { int error=Marshal.GetLastWin32Error(); if(error==87) return; throw new System.ComponentModel.Win32Exception(error); }
      try {
        IntPtr token;
        if(!OpenProcessToken(process,8,out token)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try { using(var identity=new WindowsIdentity(token)) { if(identity.User.Value!=accountSid) return; } }
        finally { CloseHandle(token); }
        if(WaitForSingleObject(process,0)==0) return;
        if(!TerminateProcess(process,1)) { int error=Marshal.GetLastWin32Error(); if(WaitForSingleObject(process,0)!=0) throw new System.ComponentModel.Win32Exception(error); }
        if(WaitForSingleObject(process,10000)!=0) throw new InvalidOperationException("Temporary account process did not stop");
      } finally { CloseHandle(process); }
    } finally { bool ignored; Check(RtlAdjustPrivilege(20,debug,false,out ignored)); }
  }
  public static void Batch(string accountSid, bool grant) {
    var sid=new SecurityIdentifier(accountSid); var bytes=new byte[sid.BinaryLength]; sid.GetBinaryForm(bytes,0);
    var attributes=new Attributes(); attributes.Length=(uint)Marshal.SizeOf(attributes);
    IntPtr policy; Check(LsaOpenPolicy(IntPtr.Zero,ref attributes,0x810,out policy));
    IntPtr buffer=Marshal.StringToHGlobalUni("SeBatchLogonRight");
    try {
      var rights=new[]{new Text { Length=34,MaximumLength=36,Buffer=buffer }};
      Check(grant?LsaAddAccountRights(policy,bytes,rights,1):LsaRemoveAccountRights(policy,bytes,false,rights,1));
    } finally { Marshal.FreeHGlobal(buffer); LsaClose(policy); }
  }
  public static void Unload(string accountSid) {
    if(new SecurityIdentifier(accountSid).Value==WindowsIdentity.GetCurrent().User.Value) throw new InvalidOperationException("Cannot unload the caller profile");
    bool backup; Check(RtlAdjustPrivilege(17,true,false,out backup));
    try {
      bool restore; Check(RtlAdjustPrivilege(18,true,false,out restore));
      try { foreach(string key in new[]{accountSid+"_Classes",accountSid}) {
        string name=@"\\Registry\\User\\"+key;
        var value=new Text{Length=(ushort)(name.Length*2),MaximumLength=(ushort)(name.Length*2+2),Buffer=Marshal.StringToHGlobalUni(name)};
        IntPtr text=Marshal.AllocHGlobal(Marshal.SizeOf(value)); Marshal.StructureToPtr(value,text,false);
        try {
          var attributes=new Attributes{Length=(uint)Marshal.SizeOf(typeof(Attributes)),Name=text,Flags=0x40};
          uint status=NtUnloadKey2(ref attributes,1),error=LsaNtStatusToWinError(status);
          if(error!=2&&error!=3) Check(status);
        } finally { Marshal.FreeHGlobal(text); Marshal.FreeHGlobal(value.Buffer); }
      }} finally { bool ignored; Check(RtlAdjustPrivilege(18,restore,false,out ignored)); }
    } finally { bool ignored; Check(RtlAdjustPrivilege(17,backup,false,out ignored)); }
  }
}
'@
try {
  $password=ConvertTo-SecureString (([Guid]::NewGuid().ToString('N'))+'aA1!') -AsPlainText -Force
  $account=New-LocalUser -Name $name -Password $password -AccountNeverExpires -PasswordNeverExpires
  $created=$true
  $sid=$account.Sid.Value
  [TeamsEnvironmentTestAccount]::Batch($sid,$true)
  $batchGranted=$true
  Add-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-545') -Member $account
  Copy-Item -LiteralPath $node -Destination (Join-Path $root 'node.exe')
  $node=Join-Path $root 'node.exe'
  # Even a PID from an earlier ownership query must be rechecked on the held process handle.
  $sentinel=Start-Process -FilePath $node -ArgumentList '-e "setInterval(function(){},1000)"' -PassThru -WindowStyle Hidden
  try {
    [TeamsEnvironmentTestAccount]::Stop([uint32]$sentinel.Id,$sid)
    if($sentinel.HasExited){throw 'Temporary account cleanup terminated a foreign process'}
  } finally {
    [TeamsEnvironmentTestAccount]::Stop([uint32]$sentinel.Id,[Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    $sentinel.Dispose()
  }
  & "$env:SystemRoot\\System32\\icacls.exe" $root /grant (('*'+$sid)+':(OI)(CI)F') | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Could not grant the temporary account access to its fixture'}
  $command='@echo off'+[Environment]::NewLine+'chcp 65001 >nul'+[Environment]::NewLine+'set "ICODE_FILE_LOCK_HELPER='+(Join-Path $root 'deploy\\win32-x64\\control-pipe.exe')+'"'+[Environment]::NewLine+'"'+$node+'" "'+(Join-Path $root 'daemon\\run.mjs')+'" "'+$root+'" 1>"'+(Join-Path $root 'stdout.log')+'" 2>"'+(Join-Path $root 'stderr.log')+'"'+[Environment]::NewLine+'exit /b %errorlevel%'+[Environment]::NewLine
  [IO.File]::WriteAllText((Join-Path $root 'run.cmd'),$command,[Text.Encoding]::ASCII)
  $action=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\cmd.exe" -Argument ('/d /v:off /c "'+(Join-Path $root 'run.cmd')+'"') -WorkingDirectory $root
  $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(3)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $clear=[Net.NetworkCredential]::new('',$password).Password
  Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -User ($env:COMPUTERNAME+'\\'+$name) -Password $clear | Out-Null
  $registered=$true
  $clear=$null
  $scheduler=New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $scheduler.GetFolder('\\').GetTask($task).RunEx($null,2,0,$null) | Out-Null
  $deadline=[DateTime]::UtcNow.AddSeconds(150)
  do {
    Start-Sleep -Milliseconds 200
    $state=Get-ScheduledTask -TaskName $task
    $info=Get-ScheduledTaskInfo -TaskName $task
    if(($info.LastRunTime.Year -gt 2000 -or $info.LastTaskResult -notin @(267011,267009)) -and $state.State -ne 'Running') { break }
    if([DateTime]::UtcNow -ge $deadline) { throw 'Temporary account environment regression timed out' }
  } while($true)
  if($info.LastTaskResult -ne 0) {
    Get-Content -LiteralPath (Join-Path $root 'stderr.log') -Encoding UTF8
    throw ('Temporary account environment regression failed: '+$info.LastTaskResult)
  }
  Get-Content -LiteralPath (Join-Path $root 'result.json') -Raw -Encoding UTF8
} finally {
  try {
    if($registered) {
      if((Get-ScheduledTask -TaskName $task).State -eq 'Running') { Stop-ScheduledTask -TaskName $task }
      Unregister-ScheduledTask -TaskName $task -Confirm:$false
    }
  } finally {
    if($created) {
      try {
        if($batchGranted) { [TeamsEnvironmentTestAccount]::Batch($sid,$false) }
        # A per-user task engine may outlive its last action and keep the profile loaded.
        $owned=Get-CimInstance Win32_Process
        foreach($process in $owned) {
          try { $identity=Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid }
          catch {
            if(!(Get-CimInstance Win32_Process -Filter ('ProcessId='+$process.ProcessId))) { continue }
            throw
          }
          if($identity.ReturnValue -eq 0 -and $identity.Sid -ceq $sid) {
            [TeamsEnvironmentTestAccount]::Stop([uint32]$process.ProcessId,$sid)
          }
        }
        [TeamsEnvironmentTestAccount]::Unload($sid)
        $profile=Get-CimInstance Win32_UserProfile -Filter ("SID='"+$sid+"'")
        if($profile) { $profile | Remove-CimInstance }
      } finally { Remove-LocalUser -SID $sid }
    }
  }
}
`
}
