# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param([switch]$LibraryOnly)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class ICodeTaskJob {
    [StructLayout(LayoutKind.Sequential)] internal struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits info, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool CloseHandle(IntPtr handle);
    static IntPtr ownedJob;
    internal static void SetLimits(IntPtr job, bool sealedJob) {
        var limits = new ExtendedLimits();
        limits.BasicLimitInformation.LimitFlags = sealedJob ? 0x2008u : 0x2000u;
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    internal static IntPtr CreateOwnedJob() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try { SetLimits(job, false); return job; }
        catch { CloseHandle(job); throw; }
    }

    public static void RequireExistingJob() {
        bool member;
        if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out member)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!member) throw new InvalidOperationException("managed launcher is outside its Windows Job");
    }

    public static void Attach() {
        if (ownedJob != IntPtr.Zero) throw new InvalidOperationException("task job already attached");
        IntPtr job = CreateOwnedJob();
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) {
            int error = Marshal.GetLastWin32Error(); CloseHandle(job); throw new Win32Exception(error);
        }
        ownedJob = job;
    }
}

public sealed class ICodeManagedJob : SafeHandleZeroOrMinusOneIsInvalid {
    const uint QueryProcess = 0x1000;
    const uint Synchronize = 0x100000;
    const uint WaitObject = 0;
    const uint WaitTimeout = 258;
    const uint ExtendedStartupInfo = 0x00080000;
    const uint CreateNoWindow = 0x08000000;
    const uint JobListAttribute = 0x0002000d;
    const uint DuplicateProcessHandle = 0x40;
    const uint QueryProcessInformation = 0x400;
    const uint QueryAndSetJob = 0x6;
    const uint CaptureHandleNames = 0x1c;
    const int WalkHandles = 2;
    const uint NoMoreItems = 259;

    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, FillAttribute, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Stdin, Stdout, Stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [StructLayout(LayoutKind.Sequential, Size=136)] struct SnapshotHandle {
        public IntPtr Handle;
        public uint Flags, ObjectType;
        public long CaptureTime;
        public uint Attributes, Access, HandleCount, PointerCount, PagedPoolCharge, NonPagedPoolCharge;
        public long CreationTime;
        public ushort TypeNameBytes;
        public IntPtr TypeName;
    }

    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref UIntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, UIntPtr attribute, IntPtr value, UIntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)] static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(ICodeManagedJob job, int kind, out Accounting info, uint length, IntPtr returnedSize);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(ICodeManagedJob job, int kind, IntPtr buffer, uint length, IntPtr returnedSize);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, ICodeManagedJob job, out bool member);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long birth, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(ICodeManagedJob job, uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr source, IntPtr sourceHandle, IntPtr target, out IntPtr result, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(ICodeManagedJob job, int kind, out ICodeTaskJob.ExtendedLimits info, uint length, IntPtr returnedSize);
    [DllImport("kernel32.dll")] static extern uint PssCaptureSnapshot(IntPtr process, uint flags, uint context, out IntPtr snapshot);
    [DllImport("kernel32.dll")] static extern uint PssFreeSnapshot(IntPtr process, IntPtr snapshot);
    [DllImport("kernel32.dll")] static extern uint PssWalkMarkerCreate(IntPtr allocator, out IntPtr marker);
    [DllImport("kernel32.dll")] static extern uint PssWalkMarkerFree(IntPtr marker);
    [DllImport("kernel32.dll")] static extern uint PssWalkSnapshot(IntPtr snapshot, int kind, IntPtr marker, IntPtr destination, uint size);

    readonly bool canTerminateJob;
    ICodeManagedJob() : base(true) { SetHandle(ICodeTaskJob.CreateOwnedJob()); canTerminateJob = true; }
    ICodeManagedJob(IntPtr adopted) : base(true) { SetHandle(adopted); canTerminateJob = false; }
    protected override bool ReleaseHandle() { return ICodeTaskJob.CloseHandle(handle); }
    public uint ProcessId { get; private set; }

    public static ICodeManagedJob Start(string application, string[] args, string directory) {
        if (!Path.IsPathRooted(application) || !Path.IsPathRooted(directory)) throw new ArgumentException("native job requires absolute program and working directory paths");
        var job = new ICodeManagedJob();
        try {
            job.ProcessId = job.StartProcess(application, args, directory);
            return job;
        } catch {
            job.Dispose();
            throw;
        }
    }

    public static ICodeManagedJob CaptureLegacy(int pid, long expectedBirth, string expectedSid) {
        if (IntPtr.Size != 8 || pid <= 1 || expectedBirth <= 0) throw new ArgumentException("invalid legacy launcher identity");
        IntPtr process = OpenProcess(QueryProcessInformation | DuplicateProcessHandle | Synchronize, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr current = GetCurrentProcess(), snapshot = IntPtr.Zero, marker = IntPtr.Zero, buffer = IntPtr.Zero;
        ICodeManagedJob matched = null;
        try {
            long birth, exit, kernel, user;
            if (!GetProcessTimes(process, out birth, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (birth != expectedBirth || WaitForSingleObject(process, 0) != WaitTimeout) throw new InvalidOperationException("legacy launcher identity changed");
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                using (var identity = new WindowsIdentity(token)) {
                    if (!String.Equals(expectedSid, identity.User.Value, StringComparison.Ordinal)) throw new InvalidOperationException("legacy launcher belongs to another user");
                }
            } finally { ICodeTaskJob.CloseHandle(token); }
            CheckSnapshot(PssCaptureSnapshot(process, CaptureHandleNames, 0, out snapshot));
            CheckSnapshot(PssWalkMarkerCreate(IntPtr.Zero, out marker));
            uint size = (uint)Marshal.SizeOf(typeof(SnapshotHandle));
            buffer = Marshal.AllocHGlobal((int)size);
            for (;;) {
                uint result = PssWalkSnapshot(snapshot, WalkHandles, marker, buffer, size);
                if (result == NoMoreItems) break;
                CheckSnapshot(result);
                var entry = (SnapshotHandle)Marshal.PtrToStructure(buffer, typeof(SnapshotHandle));
                if (entry.TypeName == IntPtr.Zero || (entry.TypeNameBytes != 6 && entry.TypeNameBytes != 8) ||
                    Marshal.PtrToStringUni(entry.TypeName, entry.TypeNameBytes / 2).TrimEnd('\0') != "Job") continue;
                IntPtr handle;
                if (!DuplicateHandle(process, entry.Handle, current, out handle, QueryAndSetJob, false, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
                var job = new ICodeManagedJob(handle);
                try {
                    bool owned;
                    if (!IsProcessInJob(process, job, out owned)) throw new Win32Exception(Marshal.GetLastWin32Error());
                    if (!owned) continue;
                    ICodeTaskJob.ExtendedLimits limits;
                    if (!QueryInformationJobObject(job, 9, out limits, (uint)Marshal.SizeOf(typeof(ICodeTaskJob.ExtendedLimits)), IntPtr.Zero))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    if (limits.BasicLimitInformation.LimitFlags != 0x2000 || matched != null)
                        throw new InvalidOperationException("legacy Job ownership cannot be proved");
                    job.ProcessId = (uint)pid;
                    matched = job;
                } finally { if (!Object.ReferenceEquals(matched, job)) job.Dispose(); }
            }
            if (matched == null) throw new InvalidOperationException("legacy launcher has no verifiable Job");
            return matched;
        } catch {
            if (matched != null) matched.Dispose();
            throw;
        } finally {
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
            if (marker != IntPtr.Zero) PssWalkMarkerFree(marker);
            if (snapshot != IntPtr.Zero) PssFreeSnapshot(current, snapshot);
            ICodeTaskJob.CloseHandle(process);
        }
    }

    static void CheckSnapshot(uint code) { if (code != 0) throw new Win32Exception((int)code); }

    public uint ActiveProcesses() {
        Accounting info;
        if (!QueryInformationJobObject(this, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return info.ActiveProcesses;
    }

    public bool Owns(int pid) {
        if (pid <= 0) throw new ArgumentOutOfRangeException("pid");
        IntPtr process = OpenProcess(QueryProcess | Synchronize, false, pid);
        if (process == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error == 87) return false;
            throw new Win32Exception(error);
        }
        try {
            bool member;
            if (!IsProcessInJob(process, this, out member)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!member) return false;
            uint state = WaitForSingleObject(process, 0);
            if (state == WaitObject) return false;
            if (state == WaitTimeout) return true;
            throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { ICodeTaskJob.CloseHandle(process); }
    }

    public void Seal() { ICodeTaskJob.SetLimits(handle, true); }

    public static SafeWaitHandle TrackManager(int pid, long expectedBirth) {
        IntPtr process = OpenProcess(QueryProcess | Synchronize, false, pid);
        if (process == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error == 87) return new SafeWaitHandle(IntPtr.Zero, true);
            throw new Win32Exception(error);
        }
        var handle = new SafeWaitHandle(process, true);
        long birth, exit, kernel, user;
        if (!GetProcessTimes(process, out birth, out exit, out kernel, out user)) {
            int error = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new Win32Exception(error);
        }
        if (birth == expectedBirth) return handle;
        handle.Dispose();
        return new SafeWaitHandle(IntPtr.Zero, true);
    }

    public static bool ManagerStopped(SafeWaitHandle manager) {
        if (manager.IsInvalid) return true;
        uint state = WaitForSingleObject(manager.DangerousGetHandle(), 0);
        if (state == WaitObject) return true;
        if (state == WaitTimeout) return false;
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static void CommitDrain(string file, string reservation, string contents) {
        string temporary = file + "." + reservation + ".tmp";
        try {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] bytes = Encoding.UTF8.GetBytes(contents);
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            File.Replace(temporary, file, null);
        } finally {
            File.Delete(temporary);
        }
    }

    public void Drain(int timeoutMs) {
        if (timeoutMs <= 0) throw new ArgumentOutOfRangeException("timeoutMs");
        var clock = Stopwatch.StartNew();
        Seal();
        var members = new List<IntPtr>();
        var terminable = new List<IntPtr>();
        bool needsJobTerminate = false;
        int accessDeniedError = 0;
        try {
            foreach (int pid in MemberPids()) {
                IntPtr process = OpenProcess(QueryProcess | Synchronize | 1, false, pid);
                bool canTerminate = true;
                if (process == IntPtr.Zero) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 87) continue;
                    if (error != 5) throw new Win32Exception(error);
                    canTerminate = false;
                    accessDeniedError = error;
                    needsJobTerminate = true;
                    process = OpenProcess(QueryProcess | Synchronize, false, pid);
                    if (process == IntPtr.Zero) {
                        int queryError = Marshal.GetLastWin32Error();
                        if (queryError == 87) continue;
                        if (queryError != 5) throw new Win32Exception(queryError);
                        continue;
                    }
                }
                bool owned = false;
                try {
                    if (!IsProcessInJob(process, this, out owned)) throw new Win32Exception(Marshal.GetLastWin32Error());
                    if (owned) {
                        members.Add(process);
                        if (canTerminate) terminable.Add(process);
                    }
                } finally { if (!owned) ICodeTaskJob.CloseHandle(process); }
            }
            foreach (IntPtr process in terminable) {
                if (WaitForSingleObject(process, 0) == WaitObject || TerminateProcess(process, 1)) continue;
                int error = Marshal.GetLastWin32Error();
                if (WaitForSingleObject(process, 0) == WaitObject) continue;
                if (error == 5) {
                    accessDeniedError = error;
                    needsJobTerminate = true;
                    continue;
                }
                throw new Win32Exception(error);
            }
            if (needsJobTerminate && canTerminateJob && !TerminateJobObject(this, 1)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            foreach (IntPtr process in members) {
                uint remaining = (uint)Math.Max(0, timeoutMs - clock.ElapsedMilliseconds);
                uint state = WaitForSingleObject(process, remaining);
                if (state == WaitTimeout) {
                    if (accessDeniedError != 0) throw new Win32Exception(accessDeniedError);
                    throw new TimeoutException("Windows Job process did not exit");
                }
                if (state != WaitObject) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        } finally { foreach (IntPtr process in members) ICodeTaskJob.CloseHandle(process); }
        while (ActiveProcesses() != 0) {
            if (clock.ElapsedMilliseconds >= timeoutMs) {
                if (accessDeniedError != 0) throw new Win32Exception(accessDeniedError);
                throw new TimeoutException("Windows Job still has active processes");
            }
            System.Threading.Thread.Sleep(10);
        }
    }

    int[] MemberPids() {
        for (int capacity = 32; capacity <= 1 << 16; capacity *= 2) {
            int bytes = checked(8 + capacity * IntPtr.Size);
            IntPtr list = Marshal.AllocHGlobal(bytes);
            try {
                if (!QueryInformationJobObject(this, 3, list, (uint)bytes, IntPtr.Zero)) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 234) continue;
                    throw new Win32Exception(error);
                }
                int assigned = Marshal.ReadInt32(list), count = Marshal.ReadInt32(list, 4);
                if (assigned != count) continue;
                if (count < 0 || count > capacity) throw new InvalidOperationException("invalid Windows Job process list");
                var pids = new int[count];
                for (int i = 0; i < count; i++) pids[i] = checked((int)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt64());
                return pids;
            } finally { Marshal.FreeHGlobal(list); }
        }
        throw new InvalidOperationException("could not obtain the complete Windows Job process list");
    }

    uint StartProcess(string application, string[] args, string directory) {
        var command = new StringBuilder(Quote(application));
        foreach (string arg in args) command.Append(' ').Append(Quote(arg));
        UIntPtr bytes = UIntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        IntPtr attributes = Marshal.AllocHGlobal(checked((int)bytes.ToUInt64()));
        IntPtr jobs = IntPtr.Zero;
        bool initialized = false;
        try {
            initialized = InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes);
            if (!initialized) throw new Win32Exception(Marshal.GetLastWin32Error());
            jobs = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobs, handle);
            if (!UpdateProcThreadAttribute(attributes, 0, (UIntPtr)JobListAttribute, jobs, (UIntPtr)(uint)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var startup = new StartupInfoEx();
            startup.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Attributes = attributes;
            ProcessInfo process;
            if (!CreateProcessW(application, command, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfo | CreateNoWindow, IntPtr.Zero, directory, ref startup, out process)) throw new Win32Exception(Marshal.GetLastWin32Error());
            ICodeTaskJob.CloseHandle(process.Thread);
            ICodeTaskJob.CloseHandle(process.Process);
            return process.ProcessId;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (jobs != IntPtr.Zero) Marshal.FreeHGlobal(jobs);
            Marshal.FreeHGlobal(attributes);
        }
    }

    static string Quote(string argument) {
        if (argument.IndexOf('\0') >= 0) throw new ArgumentException("native job argument contains NUL");
        var quoted = new StringBuilder("\"");
        int separators = 0;
        foreach (char character in argument) {
            if (character == '\\') { separators++; continue; }
            quoted.Append('\\', character == '"' ? 2 * separators + 1 : separators).Append(character);
            separators = 0;
        }
        return quoted.Append('\\', 2 * separators).Append('"').ToString();
    }
}
'@
if (!$LibraryOnly) { [ICodeTaskJob]::Attach() }
