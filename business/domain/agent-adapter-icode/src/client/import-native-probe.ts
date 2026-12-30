// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { ChrysInstallation } from './discovery.js'
import type { SessionImportEvidence, SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { supportsVerifiedWorkVersion } from './version.js'

export const nativeImportProbe = String.raw`
import asyncio,contextlib,gc,hashlib,importlib.util,inspect,json,os,signal,subprocess,sys,threading,time
if sys.platform == 'win32':
    import ctypes
    from ctypes import wintypes
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    class BASIC_LIMIT(ctypes.Structure):
        _fields_=[('PerProcessUserTimeLimit',ctypes.c_longlong),('PerJobUserTimeLimit',ctypes.c_longlong),('LimitFlags',wintypes.DWORD),('MinimumWorkingSetSize',ctypes.c_size_t),('MaximumWorkingSetSize',ctypes.c_size_t),('ActiveProcessLimit',wintypes.DWORD),('Affinity',ctypes.c_size_t),('PriorityClass',wintypes.DWORD),('SchedulingClass',wintypes.DWORD)]
    class IO_COUNTERS(ctypes.Structure):
        _fields_=[(name,ctypes.c_ulonglong) for name in ('ReadOperationCount','WriteOperationCount','OtherOperationCount','ReadTransferCount','WriteTransferCount','OtherTransferCount')]
    class EXTENDED_LIMIT(ctypes.Structure):
        _fields_=[('BasicLimitInformation',BASIC_LIMIT),('IoInfo',IO_COUNTERS),('ProcessMemoryLimit',ctypes.c_size_t),('JobMemoryLimit',ctypes.c_size_t),('PeakProcessMemoryUsed',ctypes.c_size_t),('PeakJobMemoryUsed',ctypes.c_size_t)]
    kernel.CreateJobObjectW.argtypes=[ctypes.c_void_p,wintypes.LPCWSTR];kernel.CreateJobObjectW.restype=wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes=[wintypes.HANDLE,ctypes.c_int,ctypes.c_void_p,wintypes.DWORD];kernel.SetInformationJobObject.restype=wintypes.BOOL
    kernel.GetCurrentProcess.restype=wintypes.HANDLE
    kernel.AssignProcessToJobObject.argtypes=[wintypes.HANDLE,wintypes.HANDLE];kernel.AssignProcessToJobObject.restype=wintypes.BOOL
    job=kernel.CreateJobObjectW(None,None)
    limits=EXTENDED_LIMIT();limits.BasicLimitInformation.LimitFlags=0x2000
    # The private, non-inherited handle kills every descendant when this helper exits.
    if not job or not kernel.SetInformationJobObject(job,9,ctypes.byref(limits),ctypes.sizeof(limits)) or not kernel.AssignProcessToJobObject(job,kernel.GetCurrentProcess()):
        raise OSError(ctypes.get_last_error(),'native-job-ownership-failed')
    def watch_input():
        sys.stdin.buffer.read(1)
        os._exit(1)
    threading.Thread(target=watch_input,daemon=True).start()
    deadline=threading.Timer(125,lambda:os._exit(1));deadline.daemon=True;deadline.start()
    def peak_rss():
        class MEMORY(ctypes.Structure):
            _fields_=[('cb',wintypes.DWORD),('PageFaultCount',wintypes.DWORD)]+[(name,ctypes.c_size_t) for name in ('PeakWorkingSetSize','WorkingSetSize','QuotaPeakPagedPoolUsage','QuotaPagedPoolUsage','QuotaPeakNonPagedPoolUsage','QuotaNonPagedPoolUsage','PagefileUsage','PeakPagefileUsage')]
        psapi=ctypes.WinDLL('psapi',use_last_error=True)
        psapi.GetProcessMemoryInfo.argtypes=[wintypes.HANDLE,ctypes.c_void_p,wintypes.DWORD];psapi.GetProcessMemoryInfo.restype=wintypes.BOOL
        info=MEMORY();info.cb=ctypes.sizeof(info)
        if not psapi.GetProcessMemoryInfo(kernel.GetCurrentProcess(),ctypes.byref(info),info.cb): raise OSError(ctypes.get_last_error(),'native-memory-evidence-failed')
        return int(info.PeakWorkingSetSize)
else:
    import resource
    watchdog = r'''
    import os,select,signal,sys,time
    signal.signal(signal.SIGTERM,signal.SIG_IGN)
    # The watchdog stays in this owned process group, preventing group-id reuse.
    # EOF means the native helper exited/crashed; timeout also handles a dead owner.
    select.select([sys.stdin],[],[],125)
    os.killpg(os.getpgrp(),signal.SIGTERM)
    time.sleep(2)
    os.killpg(os.getpgrp(),signal.SIGKILL)
    '''
    guard=subprocess.Popen([sys.executable,'-I','-c',__import__('textwrap').dedent(watchdog)],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env={})
    parent_pid=os.getppid()
    def watch_parent():
        while os.getppid() == parent_pid: time.sleep(0.5)
        os.killpg(os.getpgrp(),signal.SIGTERM)
        time.sleep(2)
        os.killpg(os.getpgrp(),signal.SIGKILL)
    threading.Thread(target=watch_parent,daemon=True).start()
    def peak_rss():
        peak=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return int(peak if sys.platform == 'darwin' else peak*1024)
import chrys

def history(state):
    from chrys.service.state.serializers import serialize_message,serialize_compressed_block
    encoder=json.JSONEncoder(ensure_ascii=False,sort_keys=True,separators=(',',':'))
    digest=hashlib.sha256()
    def clean(v):
        if isinstance(v,dict):
            return {k:clean(x) for k,x in v.items() if k != '_chrys_analytics_item_id'}
        if isinstance(v,list): return [clean(x) for x in v]
        return v
    def add(v):
        for text in encoder.iterencode(clean(v)): digest.update(text.encode('utf-8'))
        digest.update(b'\n')
    for m in state['messages']: add(serialize_message(m))
    blocks=state['compressed_msgs']
    for b in blocks: add(serialize_compressed_block(b))
    return {'liveMessages':len(state['messages']),'compressedBlocks':len(blocks),'compressedMessages':sum(len(b.messages) for b in blocks),'historySha256':digest.hexdigest()}

async def run(request):
    if sys.platform != 'win32': asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,asyncio.current_task().cancel)
    if chrys.__version__ != request['expectedVersion']: raise ValueError('unsupported-version')
    from chrys.app.cli.acp import _prepare_runtime
    from chrys.app.acp.session_manager import AcpSessionManager
    from chrys.foundation.config.spec import Source
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.state.serializers import deserialize_state
    cwd=request['cwd']; role=request['role']; model=request['model']; sid=request['sessionId']
    # Validate expected materialized native state with the installed deserializer,
    # then release it before the real host loads. No second history crosses IPC.
    with open(request['file'],encoding='utf-8') as f: raw=json.load(f)
    state=deserialize_state(raw['state'])
    source_history=history(state)
    recovered=False
    if importlib.util.find_spec('chrys.service.session.history') is not None:
        from chrys.service.session.history import SessionHistoryManager
        if hasattr(SessionHistoryManager,'close_unfinished_turn'):
            restored=SessionHistoryManager(); restored.bind(state)
            recovered=bool(restored.close_unfinished_turn())
    expected=history(state)
    turn=raw['state']['turn_counter']
    del raw,state
    gc.collect()
    params=list(inspect.signature(_prepare_runtime).parameters.values())
    needs_cwd=bool(params) and params[0].default is inspect.Parameter.empty and params[0].kind in (inspect.Parameter.POSITIONAL_ONLY,inspect.Parameter.POSITIONAL_OR_KEYWORD)
    prepared=_prepare_runtime(cwd) if needs_cwd else _prepare_runtime()
    # iCode 0.37 returns (LoadedSettings, warnings); earlier versions return LoadedSettings.
    settings=prepared[0] if isinstance(prepared,tuple) else prepared
    loaded=settings.overlay(Source.CLI,model_profile=model,model_profile_override=model)
    manager=AcpSessionManager(loaded_settings=loaded,profile_name=role,approval_mode=ApprovalMode.MANUAL,process_cwd=cwd)
    try:
        result=await manager.load_session(cwd=cwd,session_id=sid,mcp_servers=[])
        if result.reused_existing or result.recovered_from_sidecar: raise ValueError('unexpected-native-source')
        session=result.session; engine=session.host.engine
        if engine.runtime_details.model.profile_id != model:
            await manager.set_model_profile(sid,model)
        actual=history(engine.current.loaded.bindings.backend.history_state)
        if actual != expected: raise ValueError('native-history-mismatch')
        if session.session_id != sid or session.cwd != cwd or engine.session.workspace.primary_cwd != cwd or os.getcwd() != cwd: raise ValueError('native-workspace-mismatch')
        roots=[d.path for d in engine.session.workspace.working_dirs]
        if roots != request['workingDirs']: raise ValueError('native-root-mismatch')
        if session.profile_name != role or engine.runtime_details.model.profile_id != model: raise ValueError('native-configuration-mismatch')
        tracker=engine.lifecycle._workspace_change_tracker
        tracker.capture_baseline(turn)
        baseline=tracker.serialize()
        if not isinstance(baseline,dict): raise ValueError('native-baseline-unavailable')
        if not await engine.writer.save_current_session(raise_on_error=True): raise ValueError('native-save-failed')
        return dict(actual,sourceHistorySha256=source_history['historySha256'],restoredUnfinishedTurn=recovered,cwd=cwd,role=role,model=model,baseline='receiver-captured',nativePeakRssBytes=peak_rss())
    finally:
        shutdown=asyncio.create_task(manager.shutdown())
        try: await asyncio.shield(shutdown)
        except asyncio.CancelledError:
            await shutdown
            raise

try:
    request=json.loads(sys.argv[1])
    with contextlib.redirect_stdout(sys.stderr): result=asyncio.run(run(request))
    print(json.dumps(result,separators=(',',':')),flush=True)
    os._exit(0)
except Exception:
    # Native exceptions can contain profile secrets or message text.
    print(json.dumps({'error':'native-load-verification-failed'}),flush=True)
    os._exit(1)
`
export async function verifyImportedNative(installation: ChrysInstallation, receipt: SessionImportReceipt, expectedFile: string, workingDirs: string[], signal?: AbortSignal): Promise<SessionImportEvidence> {
  const python = installation.paths.python
  if (!supportsVerifiedWorkVersion(installation.version) || !python?.path || python.confidence !== 'verified') throw new Error('unsupported-capability: selected iCode does not meet the minimum supported native import baseline')
  let stdout: string
  try {
    stdout = await runImportProbe(python.path, ['-I', '-c', nativeImportProbe, JSON.stringify({ ...receipt.native, ...receipt.configuration, expectedVersion: installation.version, file: expectedFile, workingDirs })], receipt.native.cwd,
      { ...toolProcessEnvironment(), ...installation.environment, ICODE_TEAMS_CLI: '', ICODE_TEAMS_WORK_CONTEXT: '', ICODE_TEAMS_CONTEXT_PACKAGE: '', ICODE_TEAMS_INVOCATION_CONTEXT: '' }, signal)
  } catch { throw new Error('native-load-unverified: iCode could not verify complete history, receiver workspace and configuration; inspect this exact import request') }
  const r = JSON.parse(stdout) as Record<string, unknown>
  if (Object.keys(r).sort().join(',') !== 'baseline,compressedBlocks,compressedMessages,cwd,historySha256,liveMessages,model,nativePeakRssBytes,restoredUnfinishedTurn,role,sourceHistorySha256' || typeof r.restoredUnfinishedTurn !== 'boolean' || typeof r.sourceHistorySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sourceHistorySha256) || r.cwd !== receipt.native.cwd || r.role !== receipt.configuration.role || r.model !== receipt.configuration.model || r.baseline !== 'receiver-captured' || typeof r.historySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.historySha256) || ['liveMessages', 'compressedBlocks', 'compressedMessages', 'nativePeakRssBytes'].some(k => !Number.isSafeInteger(r[k]) || (r[k] as number) < 0)) throw new Error('native-load-unverified: invalid native import evidence')
  return { ...r, kind: 'icode-acp-session-load', nativeVersion: installation.version, verifiedAt: new Date().toISOString() } as SessionImportEvidence
}

async function reapProcessGroup(pgid: number): Promise<boolean> {
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    try {
      process.kill(-pgid, 0)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return true
}

export function runImportProbe(entry: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) return Promise.reject(new Error('Unsupported native import probe platform'))
  if (signal?.aborted) return Promise.reject(new Error('Native import cancelled before startup'))
  return new Promise((resolve, reject) => {
    const child = spawn(entry, args, { cwd, env: environment, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', bytes = 0, failure = false, killTimer: NodeJS.Timeout | undefined
    const terminate = () => {
      if (failure) return
      failure = true
      const kill = (sig: NodeJS.Signals) => {
        if (!child.pid) return
        if (process.platform === 'win32') { child.kill('SIGKILL'); return }
        try { process.kill(-child.pid, sig) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(sig) }
      }
      kill('SIGTERM'); killTimer = setTimeout(() => kill('SIGKILL'), 2000)
    }
    const deadline = setTimeout(terminate, 120000)
    signal?.addEventListener('abort', terminate, { once: true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (s: string) => { bytes += Buffer.byteLength(s); if (bytes > 32768) terminate(); else output += s })
    child.stderr.on('data', (s: Buffer) => { bytes += s.length; if (bytes > 32768) terminate() })
    child.once('error', () => { failure = true })
    child.once('close', code => {
      clearTimeout(deadline); clearTimeout(killTimer); signal?.removeEventListener('abort', terminate)
      const reaped = child.pid && process.platform !== 'win32' ? reapProcessGroup(child.pid) : Promise.resolve(true)
      void reaped.then(ok => {
        if (!ok || failure || code !== 0) reject(new Error('Native import process did not complete verification'))
        else resolve(output)
      })
    })
  })
}
