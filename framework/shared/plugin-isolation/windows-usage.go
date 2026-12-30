//go:build windows

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

package main

import (
    "fmt"
    "os"
    "strconv"
    "syscall"
    "unsafe"
)

var memoryInfo = syscall.NewLazyDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

type counters struct {
    size, faults uint32
    peak, working uintptr
    other [6]uintptr
}

func sample(pid uint32) {
    h, err := syscall.OpenProcess(0x1000, false, pid)
    if err != nil { return }
    defer syscall.CloseHandle(h)
    var start, end, kernel, user syscall.Filetime
    if syscall.GetProcessTimes(h, &start, &end, &kernel, &user) != nil { return }
    var c counters
    c.size = uint32(unsafe.Sizeof(c))
    ok, _, _ := memoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&c)), uintptr(c.size))
    if ok == 0 { return }
    ticks := func(t syscall.Filetime) uint64 { return uint64(t.HighDateTime)<<32 | uint64(t.LowDateTime) }
    fmt.Println(pid, c.working, (ticks(kernel)+ticks(user))/10000)
}

func main() {
    if len(os.Args) > 65 { os.Exit(2) }
    var snapshot syscall.Handle
    snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
    if err != nil { os.Exit(1) }
    defer syscall.CloseHandle(snapshot)
    var entry syscall.ProcessEntry32
    entry.Size = uint32(unsafe.Sizeof(entry))
    targets := make(map[uint32]bool)
    for _, arg := range os.Args[1:] {
        pid, err := strconv.ParseUint(arg, 10, 32)
        if err != nil { os.Exit(2) }
        targets[uint32(pid)] = true
    }
    parent := uint32(os.Getppid())
    for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
        if entry.ParentProcessID == parent && targets[entry.ProcessID] { sample(entry.ProcessID) }
    }
}
