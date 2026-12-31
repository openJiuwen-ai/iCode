//go:build windows

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	messageLimit                        = 16_384
	managedCommandLimit                 = 256 * 1024
	pipeDuplex                          = 3
	firstPipeInstance                   = 0x00080000
	rejectRemoteClients                 = 8
	securityIdentification              = 0x10000
	securityQOSPresent                  = 0x100000
	processTerminate                    = 0x0001
	processQueryLimitedInformation      = 0x1000
	synchronize                         = 0x100000
	pipeConnected                       = syscall.Errno(535)
	pipeBusy                            = syscall.Errno(231)
	errorAccessDenied                   = syscall.Errno(5)
	errorInvalidParameter               = syscall.Errno(87)
	errorMoreData                       = syscall.Errno(234)
	errorSharingViolation               = syscall.Errno(32)
	errorLockViolation                  = syscall.Errno(33)
	errorNoMoreItems                    = syscall.Errno(259)
	lockContentionExitCode              = 75
	prefetchParametersKey               = `SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`
	machineEnvironmentKey               = `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`
	userEnvironmentKey                  = `Environment`
	volatileEnvironmentKey              = `Volatile Environment`
	jobInfoBasicAccounting              = 1
	jobInfoBasicProcessIDList           = 3
	jobInfoExtendedLimit                = 9
	jobObjectLimitActiveProcess         = 0x00000008
	jobObjectLimitKillOnJobClose        = 0x00002000
	extendedStartupInfoPresent          = 0x00080000
	createNoWindow                      = 0x08000000
	createUnicodeEnvironment            = 0x00000400
	procThreadAttributeHandleList       = 0x00020002
	procThreadAttributeJobList          = 0x0002000D
	moveFileReplaceExisting             = 0x00000001
	moveFileWriteThrough                = 0x00000008
)

var (
	kernel                          = syscall.NewLazyDLL("kernel32.dll")
	advapi                          = syscall.NewLazyDLL("advapi32.dll")
	createPipe                      = kernel.NewProc("CreateNamedPipeW")
	connectPipe                     = kernel.NewProc("ConnectNamedPipe")
	disconnect                      = kernel.NewProc("DisconnectNamedPipe")
	peek                            = kernel.NewProc("PeekNamedPipe")
	serverPID                       = kernel.NewProc("GetNamedPipeServerProcessId")
	createJobObject                 = kernel.NewProc("CreateJobObjectW")
	setInformationJobObject         = kernel.NewProc("SetInformationJobObject")
	queryInformationJobObject       = kernel.NewProc("QueryInformationJobObject")
	isProcessInJob                  = kernel.NewProc("IsProcessInJob")
	terminateJobObject              = kernel.NewProc("TerminateJobObject")
	initializeProcThreadAttrList    = kernel.NewProc("InitializeProcThreadAttributeList")
	updateProcThreadAttribute       = kernel.NewProc("UpdateProcThreadAttribute")
	deleteProcThreadAttributeList   = kernel.NewProc("DeleteProcThreadAttributeList")
	createProcessW                  = kernel.NewProc("CreateProcessW")
	moveFileExW                     = kernel.NewProc("MoveFileExW")
	querySystem                     = syscall.NewLazyDLL("ntdll.dll").NewProc("NtQuerySystemInformation")
	securityDescriptor              = advapi.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	regEnumValueW                   = advapi.NewProc("RegEnumValueW")
	localFree                       = kernel.NewProc("LocalFree")
	errNoPipe                       = errors.New("supervisor named pipe is absent")
	errLockContention               = errors.New("file lock is held by another process")
	pipeKey                         = regexp.MustCompile(`^[a-f0-9]{64}$`)
	userSID                         = regexp.MustCompile(`^S-1-(5-21-[0-9]+-[0-9]+-[0-9]+-[1-9][0-9]*|12-1-[0-9]+-[0-9]+-[0-9]+-[0-9]+)$`)
	reservationPattern              = regexp.MustCompile(`^[a-f0-9-]{36}$`)
	bootGUIDPattern                 = regexp.MustCompile(`^[a-f0-9]{32}$`)
	bootCounterPattern              = regexp.MustCompile(`^[1-9][0-9]*$`)
)

type jobObjectBasicLimitInformation struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	_                       uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	_                       uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInformation struct {
	BasicLimitInformation jobObjectBasicLimitInformation
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type jobObjectBasicAccountingInformation struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

type startupInfoEx struct {
	StartupInfo   syscall.StartupInfo
	AttributeList uintptr
}

var (
	_ [144 - unsafe.Sizeof(jobObjectExtendedLimitInformation{})]byte
	_ [unsafe.Sizeof(jobObjectExtendedLimitInformation{}) - 144]byte
	_ [48 - unsafe.Sizeof(jobObjectBasicAccountingInformation{})]byte
	_ [unsafe.Sizeof(jobObjectBasicAccountingInformation{}) - 48]byte
	_ [112 - unsafe.Sizeof(startupInfoEx{})]byte
	_ [unsafe.Sizeof(startupInfoEx{}) - 112]byte
)

type runnerReceiptIdentity struct {
	PID   int    `json:"pid"`
	Birth string `json:"birth"`
}

type windowsServiceReceipt struct {
	Boot    string                 `json:"boot"`
	Launch  string                 `json:"launch"`
	Drained bool                   `json:"drained"`
	Runner  *runnerReceiptIdentity `json:"runner,omitempty"`
}

type clientManagementBinding struct {
	SchemaVersion int    `json:"schemaVersion"`
	Platform      string `json:"platform"`
	Scope         string `json:"scope"`
	Root          string `json:"root"`
	Owner         string `json:"owner"`
}

type managedCommand struct {
	Cmd       string            `json:"cmd"`
	Exec      string            `json:"exec,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	PID       int               `json:"pid,omitempty"`
	TimeoutMs int               `json:"timeoutMs,omitempty"`
}

type managedEvent struct {
	Event string `json:"event"`
	PID   int    `json:"pid,omitempty"`
	Owned *bool  `json:"owned,omitempty"`
	Code  *int   `json:"code,omitempty"`
	Data  string `json:"data,omitempty"`
	Error string `json:"error,omitempty"`
}

type regEnvEntry struct {
	Name  string `json:"name"`
	Value string `json:"value"`
	Kind  string `json:"kind"`
}

type windowsEnvSnapshot struct {
	Machine  []regEnvEntry `json:"machine"`
	User     []regEnvEntry `json:"user"`
	Volatile []regEnvEntry `json:"volatile"`
}

func sidOf(token syscall.Token) (string, error) {
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String()
}

func create(name *uint16, owner string) (syscall.Handle, error) {
	sddl, err := syscall.UTF16PtrFromString("D:P(A;;GA;;;" + owner + ")")
	if err != nil {
		return 0, err
	}
	var descriptor uintptr
	ok, _, callErr := securityDescriptor.Call(uintptr(unsafe.Pointer(sddl)), 1, uintptr(unsafe.Pointer(&descriptor)), 0)
	if ok == 0 {
		return 0, callErr
	}
	defer localFree.Call(descriptor)
	attributes := syscall.SecurityAttributes{SecurityDescriptor: descriptor}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	value, _, callErr := createPipe.Call(uintptr(unsafe.Pointer(name)), pipeDuplex|firstPipeInstance, rejectRemoteClients, 1,
		messageLimit+1, messageLimit+1, 0, uintptr(unsafe.Pointer(&attributes)))
	if value == uintptr(syscall.InvalidHandle) {
		return 0, callErr
	}
	return syscall.Handle(value), nil
}

func send(w io.Writer, message []byte) error {
	if len(message) == 0 || len(message) > messageLimit || bytes.ContainsRune(message, '\n') {
		return errors.New("invalid pipe frame")
	}
	_, err := w.Write(append(append([]byte{}, message...), '\n'))
	return err
}

func receive(handle syscall.Handle, timeout time.Duration) ([]byte, error) {
	var result []byte
	var buffer [4096]byte
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var available uint32
		ok, _, err := peek.Call(uintptr(handle), 0, 0, 0, uintptr(unsafe.Pointer(&available)), 0)
		if ok == 0 {
			return nil, err
		}
		if available == 0 {
			time.Sleep(10 * time.Millisecond)
			continue
		}
		var read uint32
		if err := syscall.ReadFile(handle, buffer[:min(int(available), len(buffer))], &read, nil); err != nil {
			return nil, err
		}
		result = append(result, buffer[:read]...)
		if len(result) > messageLimit+1 {
			return nil, errors.New("oversized pipe frame")
		}
		if end := bytes.IndexByte(result, '\n'); end >= 0 {
			if end != len(result)-1 {
				return nil, errors.New("unexpected trailing pipe bytes")
			}
			return result[:end], nil
		}
	}
	return nil, errors.New("pipe frame timed out")
}

func serve(name *uint16, owner string) error {
	handle, err := create(name, owner)
	if err != nil {
		return err
	}
	pipe := os.NewFile(uintptr(handle), "supervisor pipe")
	defer pipe.Close()
	responses := make(chan []byte, 1)
	go func() {
		input := bufio.NewScanner(os.Stdin)
		input.Buffer(make([]byte, messageLimit+len("close ")+1), messageLimit+len("close ")+1)
		for input.Scan() {
			responses <- bytes.Clone(input.Bytes())
		}
		if input.Err() != nil {
			fmt.Fprintln(os.Stderr, input.Err())
			os.Exit(1)
		}
		os.Exit(0)
	}()
	if err := send(os.Stdout, []byte("ready")); err != nil {
		return err
	}
	for {
		ok, _, err := connectPipe.Call(uintptr(handle), 0)
		if ok == 0 && !errors.Is(err, pipeConnected) {
			return err
		}
		request, err := receive(handle, 5*time.Second)
		closing := false
		if err == nil && json.Valid(request) {
			if err := send(os.Stdout, request); err != nil {
				return err
			}
			response, closeAfterReply := bytes.CutPrefix(<-responses, []byte("close "))
			closing = closeAfterReply
			if !json.Valid(response) {
				return errors.New("invalid response from supervisor")
			}
			if err := send(pipe, response); err == nil {
				_, _ = receive(handle, 5*time.Second)
			}
		}
		ok, _, err = disconnect.Call(uintptr(handle))
		if ok == 0 && !errors.Is(err, syscall.Errno(233)) {
			return err
		}
		if closing {
			return nil
		}
	}
}

func authenticateServer(handle syscall.Handle, expected string) error {
	var pid uint32
	ok, _, err := serverPID.Call(uintptr(handle), uintptr(unsafe.Pointer(&pid)))
	if ok == 0 {
		return err
	}
	process, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(process)
	var token syscall.Token
	if err := syscall.OpenProcessToken(process, syscall.TOKEN_QUERY, &token); err != nil {
		return err
	}
	defer token.Close()
	owner, err := sidOf(token)
	if err != nil {
		return err
	}
	if owner != expected {
		return errors.New("named pipe server belongs to another user")
	}
	return nil
}

func request(name *uint16, owner string) error {
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, messageLimit+1), messageLimit+1)
	if !input.Scan() || !json.Valid(input.Bytes()) {
		return errors.New("invalid supervisor request")
	}
	var handle syscall.Handle
	deadline := time.Now().Add(55 * time.Second)
	for {
		var err error
		handle, err = syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil,
			syscall.OPEN_EXISTING, securityQOSPresent|securityIdentification, 0)
		if err == nil {
			break
		}
		if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
			return errNoPipe
		}
		if !errors.Is(err, pipeBusy) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(25 * time.Millisecond)
	}
	pipe := os.NewFile(uintptr(handle), "supervisor pipe")
	defer pipe.Close()
	if err := authenticateServer(handle, owner); err != nil {
		return fmt.Errorf("authenticate supervisor named pipe: %w", err)
	}
	if err := send(pipe, input.Bytes()); err != nil {
		return err
	}
	response, err := receive(handle, 65*time.Second)
	if err != nil {
		return err
	}
	if !json.Valid(response) {
		return errors.New("invalid supervisor response")
	}
	if err := send(pipe, []byte("ack")); err != nil {
		return err
	}
	return send(os.Stdout, response)
}

func isLockContentionError(err error) bool {
	return errors.Is(err, errorSharingViolation) || errors.Is(err, errorLockViolation)
}

func fileLockAcquire(path string) error {
	if path == "" {
		return errors.New("file lock path is required")
	}
	ptr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	handle, err := syscall.CreateFile(ptr, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil,
		syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		if isLockContentionError(err) {
			return fmt.Errorf("%w: %v", errLockContention, err)
		}
		return err
	}
	defer syscall.CloseHandle(handle)
	if _, err := io.WriteString(os.Stdout, "locked\n"); err != nil {
		return err
	}
	_, err = io.Copy(io.Discard, os.Stdin)
	return err
}

func fileLockProbe(path string) error {
	if path == "" {
		return errors.New("file lock path is required")
	}
	ptr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	handle, err := syscall.CreateFile(ptr, syscall.GENERIC_READ, 0, nil,
		syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err == nil {
		syscall.CloseHandle(handle)
		return nil
	}
	if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
		return nil
	}
	if isLockContentionError(err) {
		return fmt.Errorf("%w: %v", errLockContention, err)
	}
	return err
}

func processBirth(handle syscall.Handle) (uint64, error) {
	var birth, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(handle, &birth, &exit, &kernel, &user); err != nil {
		return 0, err
	}
	return uint64(birth.HighDateTime)<<32 | uint64(birth.LowDateTime), nil
}

func currentProcessBirthISO() (string, error) {
	current, err := syscall.GetCurrentProcess()
	if err != nil {
		return "", err
	}
	var birth, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(current, &birth, &exit, &kernel, &user); err != nil {
		return "", err
	}
	return time.Unix(0, birth.Nanoseconds()).UTC().Format("2006-01-02T15:04:05.0000000Z"), nil
}

func managerHandle(owner string, pid string) (syscall.Handle, uint64, error) {
	value, err := strconv.ParseUint(pid, 10, 32)
	if err != nil || value < 2 {
		return 0, 0, errors.New("invalid supervisor process ID")
	}
	handle, err := syscall.OpenProcess(processQueryLimitedInformation|synchronize, false, uint32(value))
	if err != nil {
		return 0, 0, err
	}
	failure := func(err error) (syscall.Handle, uint64, error) {
		syscall.CloseHandle(handle)
		return 0, 0, err
	}
	var token syscall.Token
	if err := syscall.OpenProcessToken(handle, syscall.TOKEN_QUERY, &token); err != nil {
		return failure(err)
	}
	defer token.Close()
	sid, err := sidOf(token)
	if err != nil {
		return failure(err)
	}
	if sid != owner {
		return failure(errors.New("supervisor process belongs to another user"))
	}
	birth, err := processBirth(handle)
	if err != nil {
		return failure(err)
	}
	return handle, birth, nil
}

func trackManager(owner, pidText, expectedBirth string) (syscall.Handle, error) {
	value, err := strconv.ParseUint(pidText, 10, 32)
	if err != nil || value < 2 {
		return 0, errors.New("invalid supervisor process ID")
	}
	handle, err := syscall.OpenProcess(processQueryLimitedInformation|synchronize, false, uint32(value))
	if err != nil {
		if errors.Is(err, errorInvalidParameter) {
			return 0, nil
		}
		return 0, err
	}
	var token syscall.Token
	if err := syscall.OpenProcessToken(handle, syscall.TOKEN_QUERY, &token); err != nil {
		syscall.CloseHandle(handle)
		return 0, err
	}
	sid, sidErr := sidOf(token)
	token.Close()
	if sidErr != nil {
		syscall.CloseHandle(handle)
		return 0, sidErr
	}
	if sid != owner {
		syscall.CloseHandle(handle)
		return 0, errors.New("supervisor process belongs to another user")
	}
	birth, err := processBirth(handle)
	if err != nil {
		syscall.CloseHandle(handle)
		return 0, err
	}
	if strconv.FormatUint(birth, 10) != expectedBirth {
		syscall.CloseHandle(handle)
		return 0, nil
	}
	return handle, nil
}

func managerStopped(handle syscall.Handle) (bool, error) {
	if handle == 0 {
		return true, nil
	}
	state, err := syscall.WaitForSingleObject(handle, 0)
	if err != nil {
		return false, err
	}
	if state == syscall.WAIT_OBJECT_0 {
		return true, nil
	}
	if state == syscall.WAIT_TIMEOUT {
		return false, nil
	}
	return false, fmt.Errorf("unexpected manager wait state %d", state)
}

func validWindowsBoot(boot string) bool {
	parts := strings.Split(boot, ":")
	if len(parts) != 2 || !bootGUIDPattern.MatchString(parts[0]) || parts[0] == strings.Repeat("0", 32) || !bootCounterPattern.MatchString(parts[1]) {
		return false
	}
	counter, err := strconv.ParseUint(parts[1], 10, 32)
	return err == nil && counter > 0
}

func readServiceReceipt(path string) (windowsServiceReceipt, error) {
	var value windowsServiceReceipt
	data, err := os.ReadFile(path)
	if err != nil {
		return value, err
	}
	if err := json.Unmarshal(data, &value); err != nil {
		return value, err
	}
	return value, nil
}

func commitWindowsReceipt(path, tag string, value windowsServiceReceipt) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	temporary := path + "." + tag + ".tmp"
	file, err := os.OpenFile(temporary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(temporary)
	_, writeErr := file.Write(encoded)
	syncErr := file.Sync()
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if syncErr != nil {
		return syncErr
	}
	if closeErr != nil {
		return closeErr
	}
	src, err := syscall.UTF16PtrFromString(temporary)
	if err != nil {
		return err
	}
	dst, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	ok, _, callErr := moveFileExW.Call(uintptr(unsafe.Pointer(src)), uintptr(unsafe.Pointer(dst)), moveFileReplaceExisting|moveFileWriteThrough)
	if ok == 0 {
		return callErr
	}
	return nil
}

func setJobLimits(job syscall.Handle, sealed bool) error {
	var limits jobObjectExtendedLimitInformation
	if sealed {
		limits.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose | jobObjectLimitActiveProcess
	} else {
		limits.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose
	}
	ok, _, err := setInformationJobObject.Call(uintptr(job), jobInfoExtendedLimit,
		uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		return err
	}
	return nil
}

func createOwnedJob() (syscall.Handle, error) {
	value, _, err := createJobObject.Call(0, 0)
	if value == 0 {
		return 0, err
	}
	job := syscall.Handle(value)
	if err := setJobLimits(job, false); err != nil {
		syscall.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func jobActiveProcesses(job syscall.Handle) (uint32, error) {
	var info jobObjectBasicAccountingInformation
	ok, _, err := queryInformationJobObject.Call(uintptr(job), jobInfoBasicAccounting,
		uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), 0)
	if ok == 0 {
		return 0, err
	}
	return info.ActiveProcesses, nil
}

func jobOwnsProcess(job syscall.Handle, pid int) (bool, error) {
	if pid <= 0 {
		return false, errors.New("invalid process ID")
	}
	process, err := syscall.OpenProcess(processQueryLimitedInformation|synchronize, false, uint32(pid))
	if err != nil {
		if errors.Is(err, errorInvalidParameter) {
			return false, nil
		}
		return false, err
	}
	defer syscall.CloseHandle(process)
	var member int32
	ok, _, callErr := isProcessInJob.Call(uintptr(process), uintptr(job), uintptr(unsafe.Pointer(&member)))
	if ok == 0 {
		return false, callErr
	}
	if member == 0 {
		return false, nil
	}
	state, err := syscall.WaitForSingleObject(process, 0)
	if err != nil {
		return false, err
	}
	if state == syscall.WAIT_OBJECT_0 {
		return false, nil
	}
	if state == syscall.WAIT_TIMEOUT {
		return true, nil
	}
	return false, fmt.Errorf("unexpected process wait state %d", state)
}

func jobMemberPIDs(job syscall.Handle) ([]uint32, error) {
	ptrSize := int(unsafe.Sizeof(uintptr(0)))
	for capacity := 32; capacity <= 1<<16; capacity *= 2 {
		buf := make([]byte, 8+capacity*ptrSize)
		ok, _, callErr := queryInformationJobObject.Call(uintptr(job), jobInfoBasicProcessIDList,
			uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0)
		if ok == 0 {
			if errors.Is(callErr, errorMoreData) {
				continue
			}
			return nil, callErr
		}
		assigned := int(binary.LittleEndian.Uint32(buf[0:4]))
		count := int(binary.LittleEndian.Uint32(buf[4:8]))
		if assigned != count {
			continue
		}
		if count < 0 || count > capacity {
			return nil, errors.New("invalid Windows Job process list")
		}
		pids := make([]uint32, count)
		for i := 0; i < count; i++ {
			offset := 8 + i*ptrSize
			var raw uintptr
			if ptrSize == 8 {
				raw = uintptr(binary.LittleEndian.Uint64(buf[offset : offset+8]))
			} else {
				raw = uintptr(binary.LittleEndian.Uint32(buf[offset : offset+4]))
			}
			pids[i] = uint32(raw)
		}
		return pids, nil
	}
	return nil, errors.New("could not obtain the complete Windows Job process list")
}

func drainJob(job syscall.Handle, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	if err := setJobLimits(job, true); err != nil {
		return err
	}
	pids, err := jobMemberPIDs(job)
	if err != nil {
		return err
	}
	var members []syscall.Handle
	var terminable []syscall.Handle
	needsJobTerminate := false
	var accessDeniedErr error
	defer func() {
		for _, h := range members {
			syscall.CloseHandle(h)
		}
	}()
	for _, pid := range pids {
		canTerminate := true
		proc, openErr := syscall.OpenProcess(processQueryLimitedInformation|synchronize|processTerminate, false, pid)
		if openErr != nil {
			if errors.Is(openErr, errorInvalidParameter) {
				continue
			}
			if !errors.Is(openErr, errorAccessDenied) {
				return openErr
			}
			canTerminate = false
			accessDeniedErr = openErr
			needsJobTerminate = true
			proc, openErr = syscall.OpenProcess(processQueryLimitedInformation|synchronize, false, pid)
			if openErr != nil {
				if errors.Is(openErr, errorInvalidParameter) || errors.Is(openErr, errorAccessDenied) {
					continue
				}
				return openErr
			}
		}
		var member int32
		ok, _, callErr := isProcessInJob.Call(uintptr(proc), uintptr(job), uintptr(unsafe.Pointer(&member)))
		if ok == 0 {
			syscall.CloseHandle(proc)
			return callErr
		}
		if member == 0 {
			syscall.CloseHandle(proc)
			continue
		}
		members = append(members, proc)
		if canTerminate {
			terminable = append(terminable, proc)
		}
	}
	for _, proc := range terminable {
		state, _ := syscall.WaitForSingleObject(proc, 0)
		if state == syscall.WAIT_OBJECT_0 {
			continue
		}
		if err := syscall.TerminateProcess(proc, 1); err != nil {
			state, _ = syscall.WaitForSingleObject(proc, 0)
			if state == syscall.WAIT_OBJECT_0 {
				continue
			}
			if errors.Is(err, errorAccessDenied) {
				accessDeniedErr = err
				needsJobTerminate = true
				continue
			}
			return err
		}
	}
	if needsJobTerminate {
		ok, _, callErr := terminateJobObject.Call(uintptr(job), 1)
		if ok == 0 {
			return callErr
		}
	}
	for _, proc := range members {
		remaining := time.Until(deadline)
		if remaining < 0 {
			remaining = 0
		}
		state, err := syscall.WaitForSingleObject(proc, uint32(remaining.Milliseconds()))
		if err != nil {
			return err
		}
		if state == syscall.WAIT_TIMEOUT {
			if accessDeniedErr != nil {
				return accessDeniedErr
			}
			return errors.New("Windows Job process did not exit")
		}
		if state != syscall.WAIT_OBJECT_0 {
			return fmt.Errorf("unexpected Job process wait state %d", state)
		}
	}
	for {
		active, err := jobActiveProcesses(job)
		if err != nil {
			return err
		}
		if active == 0 {
			return nil
		}
		if !time.Now().Before(deadline) {
			if accessDeniedErr != nil {
				return accessDeniedErr
			}
			return errors.New("Windows Job still has active processes")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func quoteWindowsArg(argument string) (string, error) {
	if strings.ContainsRune(argument, '\x00') {
		return "", errors.New("native job argument contains NUL")
	}
	var b strings.Builder
	b.WriteByte('"')
	separators := 0
	for i := 0; i < len(argument); i++ {
		ch := argument[i]
		if ch == '\\' {
			separators++
			continue
		}
		if ch == '"' {
			for j := 0; j < 2*separators+1; j++ {
				b.WriteByte('\\')
			}
			b.WriteByte('"')
		} else {
			for j := 0; j < separators; j++ {
				b.WriteByte('\\')
			}
			b.WriteByte(ch)
		}
		separators = 0
	}
	for j := 0; j < 2*separators; j++ {
		b.WriteByte('\\')
	}
	b.WriteByte('"')
	return b.String(), nil
}

func buildUnicodeEnvBlock(env map[string]string) ([]uint16, error) {
	keys := make([]string, 0, len(env))
	for k, v := range env {
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, '\x00') || strings.ContainsRune(v, '\x00') {
			return nil, fmt.Errorf("invalid environment entry %q", k)
		}
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		return strings.ToUpper(keys[i]) < strings.ToUpper(keys[j])
	})
	var block []uint16
	for _, k := range keys {
		entry := k + "=" + env[k]
		block = append(block, utf16.Encode([]rune(entry))...)
		block = append(block, 0)
	}
	if len(block) == 0 {
		block = append(block, 0)
	}
	block = append(block, 0)
	return block, nil
}

type activeManagedChild struct {
	mu      sync.Mutex
	pid     uint32
	process syscall.Handle
	stdin   *os.File
	done    chan struct{}
}

func (c *activeManagedChild) closeStdin() {
	c.mu.Lock()
	stdin := c.stdin
	c.stdin = nil
	c.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
}

func (c *activeManagedChild) terminate() error {
	c.mu.Lock()
	proc := c.process
	c.mu.Unlock()
	if proc == 0 {
		return nil
	}
	state, _ := syscall.WaitForSingleObject(proc, 0)
	if state == syscall.WAIT_OBJECT_0 {
		return nil
	}
	err := syscall.TerminateProcess(proc, 1)
	if err != nil {
		state, _ = syscall.WaitForSingleObject(proc, 0)
		if state == syscall.WAIT_OBJECT_0 {
			return nil
		}
	}
	return err
}

func startProcessInJob(job syscall.Handle, application string, args []string, directory string, env map[string]string) (*activeManagedChild, *os.File, *os.File, error) {
	if !filepath.IsAbs(application) || !filepath.IsAbs(directory) {
		return nil, nil, nil, errors.New("native job requires absolute program and working directory paths")
	}
	quotedApp, err := quoteWindowsArg(application)
	if err != nil {
		return nil, nil, nil, err
	}
	cmdParts := make([]string, 0, 1+len(args))
	cmdParts = append(cmdParts, quotedApp)
	for _, arg := range args {
		q, err := quoteWindowsArg(arg)
		if err != nil {
			return nil, nil, nil, err
		}
		cmdParts = append(cmdParts, q)
	}
	appUTF16, err := syscall.UTF16PtrFromString(application)
	if err != nil {
		return nil, nil, nil, err
	}
	cmdUTF16, err := syscall.UTF16FromString(strings.Join(cmdParts, " "))
	if err != nil {
		return nil, nil, nil, err
	}
	dirUTF16, err := syscall.UTF16PtrFromString(directory)
	if err != nil {
		return nil, nil, nil, err
	}
	envBlock, err := buildUnicodeEnvBlock(env)
	if err != nil {
		return nil, nil, nil, err
	}

	var stdinR, stdinW, stdoutR, stdoutW, stderrR, stderrW syscall.Handle
	cleanupPipes := func() {
		for _, h := range []syscall.Handle{stdinR, stdinW, stdoutR, stdoutW, stderrR, stderrW} {
			if h != 0 {
				syscall.CloseHandle(h)
			}
		}
	}
	if err := syscall.CreatePipe(&stdinR, &stdinW, nil, 0); err != nil {
		return nil, nil, nil, err
	}
	if err := syscall.CreatePipe(&stdoutR, &stdoutW, nil, 0); err != nil {
		cleanupPipes()
		return nil, nil, nil, err
	}
	if err := syscall.CreatePipe(&stderrR, &stderrW, nil, 0); err != nil {
		cleanupPipes()
		return nil, nil, nil, err
	}
	for _, h := range []syscall.Handle{stdinR, stdoutW, stderrW} {
		if err := syscall.SetHandleInformation(h, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT); err != nil {
			cleanupPipes()
			return nil, nil, nil, err
		}
	}

	var attrSize uintptr
	initializeProcThreadAttrList.Call(0, 2, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		cleanupPipes()
		return nil, nil, nil, errors.New("could not size Win32 process attribute list")
	}
	attrBuf := make([]byte, attrSize)
	attrPtr := uintptr(unsafe.Pointer(&attrBuf[0]))
	ok, _, callErr := initializeProcThreadAttrList.Call(attrPtr, 2, 0, uintptr(unsafe.Pointer(&attrSize)))
	if ok == 0 {
		cleanupPipes()
		return nil, nil, nil, callErr
	}
	defer deleteProcThreadAttributeList.Call(attrPtr)

	jobList := [1]syscall.Handle{job}
	ok, _, callErr = updateProcThreadAttribute.Call(attrPtr, 0, procThreadAttributeJobList,
		uintptr(unsafe.Pointer(&jobList[0])), unsafe.Sizeof(jobList), 0, 0)
	if ok == 0 {
		cleanupPipes()
		return nil, nil, nil, callErr
	}
	inheritList := [3]syscall.Handle{stdinR, stdoutW, stderrW}
	ok, _, callErr = updateProcThreadAttribute.Call(attrPtr, 0, procThreadAttributeHandleList,
		uintptr(unsafe.Pointer(&inheritList[0])), unsafe.Sizeof(inheritList), 0, 0)
	if ok == 0 {
		cleanupPipes()
		return nil, nil, nil, callErr
	}

	var startup startupInfoEx
	startup.StartupInfo.Cb = uint32(unsafe.Sizeof(startup))
	startup.StartupInfo.Flags = syscall.STARTF_USESTDHANDLES
	startup.StartupInfo.StdInput = stdinR
	startup.StartupInfo.StdOutput = stdoutW
	startup.StartupInfo.StdErr = stderrW
	startup.AttributeList = attrPtr

	var pi syscall.ProcessInformation
	flags := uintptr(extendedStartupInfoPresent | createNoWindow | createUnicodeEnvironment)
	ok, _, callErr = createProcessW.Call(
		uintptr(unsafe.Pointer(appUTF16)),
		uintptr(unsafe.Pointer(&cmdUTF16[0])),
		0, 0, 1, flags,
		uintptr(unsafe.Pointer(&envBlock[0])),
		uintptr(unsafe.Pointer(dirUTF16)),
		uintptr(unsafe.Pointer(&startup)),
		uintptr(unsafe.Pointer(&pi)),
	)
	runtime.KeepAlive(attrBuf)
	runtime.KeepAlive(jobList)
	runtime.KeepAlive(inheritList)
	runtime.KeepAlive(cmdUTF16)
	runtime.KeepAlive(envBlock)
	if ok == 0 {
		cleanupPipes()
		return nil, nil, nil, callErr
	}

	syscall.CloseHandle(pi.Thread)
	syscall.CloseHandle(stdinR)
	syscall.CloseHandle(stdoutW)
	syscall.CloseHandle(stderrW)

	child := &activeManagedChild{
		pid:     pi.ProcessId,
		process: pi.Process,
		stdin:   os.NewFile(uintptr(stdinW), "child-stdin"),
		done:    make(chan struct{}),
	}
	return child, os.NewFile(uintptr(stdoutR), "child-stdout"), os.NewFile(uintptr(stderrR), "child-stderr"), nil
}

func validateWindowsBinding(root, owner string) error {
	data, err := os.ReadFile(filepath.Join(root, "state", "client-management.json"))
	if err != nil {
		return fmt.Errorf("read Windows user binding: %w", err)
	}
	var binding clientManagementBinding
	if err := json.Unmarshal(data, &binding); err != nil {
		return fmt.Errorf("parse Windows user binding: %w", err)
	}
	if binding.SchemaVersion != 1 || binding.Platform != "win32" || binding.Scope != "user" || binding.Root != root || !userSID.MatchString(binding.Owner) {
		return errors.New("invalid Windows user binding; SYSTEM installations require explicit migration")
	}
	if binding.Owner != owner {
		return errors.New("entrypoint must run as the bound Windows user")
	}
	return nil
}

func runManagedService(args []string, owner string) error {
	if len(args) != 8 || !filepath.IsAbs(args[3]) || (args[4] != "client-daemon" && args[4] != "client-web-gateway") || !reservationPattern.MatchString(args[5]) {
		return errors.New("invalid managed service arguments")
	}
	root := args[3]
	component := args[4]
	reservation := args[5]
	managerPID := args[6]
	managerBirth := args[7]

	canonicalRoot, err := filepath.EvalSymlinks(root)
	if err != nil || canonicalRoot != root {
		return errors.New("service runner requires a canonical installation root")
	}
	if err := validateWindowsBinding(root, owner); err != nil {
		return err
	}

	serviceName := "gateway"
	if component == "client-daemon" {
		serviceName = "daemon"
	}
	receiptPath := filepath.Join(root, "installation", "supervisor", serviceName+".json")
	lease, err := readServiceReceipt(receiptPath)
	if err != nil {
		return err
	}
	if lease.Launch != reservation || !validWindowsBoot(lease.Boot) || lease.Drained {
		return errors.New("Windows service runner has no matching reservation")
	}
	selfBirth, err := currentProcessBirthISO()
	if err != nil {
		return err
	}
	lease.Runner = &runnerReceiptIdentity{PID: os.Getpid(), Birth: selfBirth}
	current, err := readServiceReceipt(receiptPath)
	if err != nil {
		return err
	}
	if current.Launch != reservation || current.Drained {
		return errors.New("service runner reservation changed")
	}
	if err := commitWindowsReceipt(receiptPath, reservation, lease); err != nil {
		return err
	}

	_ = os.Unsetenv("ICODE_INSTALLER_SHA256")
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}

	var job syscall.Handle
	var manager syscall.Handle
	var childMu sync.Mutex
	var outputWG sync.WaitGroup
	var activeChild *activeManagedChild
	var stdoutMu sync.Mutex
	emit := func(event managedEvent) error {
		encoded, err := json.Marshal(event)
		if err != nil {
			return err
		}
		stdoutMu.Lock()
		defer stdoutMu.Unlock()
		_, err = os.Stdout.Write(append(encoded, '\n'))
		return err
	}

	drainAndCommit := func() error {
		var drainErr error
		if job != 0 {
			drainErr = drainJob(job, 10*time.Second)
		}
		lease.Drained = true
		commitErr := commitWindowsReceipt(receiptPath, reservation, lease)
		if job != 0 {
			syscall.CloseHandle(job)
			job = 0
		}
		if manager != 0 {
			syscall.CloseHandle(manager)
			manager = 0
		}
		return errors.Join(drainErr, commitErr)
	}

	manager, err = trackManager(owner, managerPID, managerBirth)
	if err != nil {
		return errors.Join(err, drainAndCommit())
	}
	stopped, err := managerStopped(manager)
	if err != nil || stopped {
		return errors.Join(err, drainAndCommit())
	}
	job, err = createOwnedJob()
	if err != nil {
		return errors.Join(err, drainAndCommit())
	}

	if err := emit(managedEvent{Event: "ready", PID: os.Getpid()}); err != nil {
		return errors.Join(err, drainAndCommit())
	}

	commands := make(chan managedCommand, 8)
	stdinClosed := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 8192), managedCommandLimit)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var cmd managedCommand
			if err := json.Unmarshal(line, &cmd); err != nil {
				stdinClosed <- fmt.Errorf("invalid managed service command: %w", err)
				return
			}
			commands <- cmd
		}
		stdinClosed <- scanner.Err()
	}()

	managerWatcher := time.NewTicker(100 * time.Millisecond)
	defer managerWatcher.Stop()

	gracefulStopActiveChild := func(timeout time.Duration, notifyEscalation bool) {
		childMu.Lock()
		c := activeChild
		childMu.Unlock()
		if c == nil {
			return
		}
		c.closeStdin()
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		select {
		case <-c.done:
		case <-timer.C:
			if notifyEscalation {
				_ = emit(managedEvent{Event: "termination-escalated", PID: int(c.pid)})
			}
			_ = c.terminate()
			hard := time.NewTimer(5 * time.Second)
			defer hard.Stop()
			select {
			case <-c.done:
			case <-hard.C:
			}
		}
	}

	var runErr error
	draining := false
	for !draining {
		select {
		case cmd := <-commands:
			switch cmd.Cmd {
			case "spawn":
				childMu.Lock()
				alreadyRunning := activeChild != nil
				childMu.Unlock()
				if alreadyRunning {
					_ = emit(managedEvent{Event: "spawn-error", Error: "managed service child is already running"})
					continue
				}
				childEnv := make(map[string]string, len(cmd.Env)+2)
				for k, v := range cmd.Env {
					if strings.EqualFold(k, "ICODE_INSTALLER_SHA256") {
						continue
					}
					childEnv[k] = v
				}
				childEnv["ICODE_INSTALL_ROOT"] = root
				childEnv["ICODE_FILE_LOCK_HELPER"] = selfExe
				cwd := cmd.Cwd
				if cwd == "" {
					cwd = root
				}
				child, stdoutFile, stderrFile, spawnErr := startProcessInJob(job, cmd.Exec, cmd.Args, cwd, childEnv)
				if spawnErr != nil {
					_ = emit(managedEvent{Event: "spawn-error", Error: spawnErr.Error()})
					continue
				}
				childMu.Lock()
				activeChild = child
				childMu.Unlock()
				_ = emit(managedEvent{Event: "spawned", PID: int(child.pid)})

				outputWG.Add(2)
				go func(c *activeManagedChild, outF, errF *os.File) {
					forward := func(eventName string, f *os.File) {
						defer outputWG.Done()
						defer f.Close()
						buf := make([]byte, 4096)
						for {
							n, readErr := f.Read(buf)
							if n > 0 {
								_ = emit(managedEvent{Event: eventName, PID: int(c.pid), Data: base64.StdEncoding.EncodeToString(buf[:n])})
							}
							if readErr != nil {
								return
							}
						}
					}
					go forward("stdout", outF)
					go forward("stderr", errF)
					_, _ = syscall.WaitForSingleObject(c.process, syscall.INFINITE)
					var exitCode uint32
					_ = syscall.GetExitCodeProcess(c.process, &exitCode)
					c.closeStdin()
					c.mu.Lock()
					proc := c.process
					c.process = 0
					c.mu.Unlock()
					if proc != 0 {
						syscall.CloseHandle(proc)
					}
					childMu.Lock()
					if activeChild == c {
						activeChild = nil
					}
					childMu.Unlock()
					close(c.done)
					code := int(exitCode)
					_ = emit(managedEvent{Event: "exited", PID: int(c.pid), Code: &code})
				}(child, stdoutFile, stderrFile)

			case "stop-child":
				timeout := 5 * time.Second
				if cmd.TimeoutMs > 0 && cmd.TimeoutMs <= 30_000 {
					timeout = time.Duration(cmd.TimeoutMs) * time.Millisecond
				}
				go gracefulStopActiveChild(timeout, true)

			case "owns":
				owned, ownErr := jobOwnsProcess(job, cmd.PID)
				if ownErr != nil {
					runErr = ownErr
					draining = true
					continue
				}
				_ = emit(managedEvent{Event: "owned", PID: cmd.PID, Owned: &owned})

			case "drain":
				draining = true

			default:
				runErr = fmt.Errorf("invalid service runner command: %s", cmd.Cmd)
				draining = true
			}

		case stdinErr := <-stdinClosed:
			if stdinErr != nil {
				runErr = stdinErr
			}
			draining = true

		case <-managerWatcher.C:
			stopped, checkErr := managerStopped(manager)
			if checkErr != nil {
				runErr = checkErr
				draining = true
			} else if stopped {
				draining = true
			}
		}
	}

	gracefulStopActiveChild(10*time.Second, false)
	finalErr := drainAndCommit()
	if finalErr == nil {
		outputWG.Wait()
	}
	_ = emit(managedEvent{Event: "drained"})
	return errors.Join(runErr, finalErr)
}

func windowsBootID() (uint32, error) {
	subkey, err := syscall.UTF16PtrFromString(prefetchParametersKey)
	if err != nil {
		return 0, err
	}
	var key syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, subkey, 0, syscall.KEY_QUERY_VALUE, &key); err != nil {
		return 0, fmt.Errorf("Windows BootId registry key unavailable: %w", err)
	}
	defer syscall.RegCloseKey(key)
	valueName, err := syscall.UTF16PtrFromString("BootId")
	if err != nil {
		return 0, err
	}
	var valueType uint32
	var raw [4]byte
	size := uint32(len(raw))
	if err := syscall.RegQueryValueEx(key, valueName, nil, &valueType, &raw[0], &size); err != nil {
		return 0, fmt.Errorf("Windows BootId registry value unavailable: %w", err)
	}
	if valueType != syscall.REG_DWORD || size != 4 {
		return 0, fmt.Errorf("Windows BootId registry value has invalid format (type=%d, size=%d)", valueType, size)
	}
	bootID := binary.LittleEndian.Uint32(raw[:])
	if bootID == 0 {
		return 0, errors.New("Windows BootId registry value is zero")
	}
	return bootID, nil
}

func windowsBootIdentity() (string, error) {
	if err := querySystem.Find(); err != nil {
		return "", err
	}
	var data [64]byte
	var length uint32
	status, _, _ := querySystem.Call(90, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(unsafe.Pointer(&length)))
	id := [16]byte(data[:16])
	if uint32(status) != 0 || length < 16 || id == [16]byte{} {
		return "", fmt.Errorf("Windows boot identity unavailable (0x%x)", uint32(status))
	}
	bootID, err := windowsBootID()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x:%d", id, bootID), nil
}

func decodeRegistryUTF16LE(raw []byte) (string, error) {
	if len(raw)%2 != 0 {
		return "", errors.New("Windows registry string value has odd byte length")
	}
	units := make([]uint16, 0, len(raw)/2)
	for i := 0; i < len(raw); i += 2 {
		u := binary.LittleEndian.Uint16(raw[i : i+2])
		if u == 0 {
			break
		}
		units = append(units, u)
	}
	return string(utf16.Decode(units)), nil
}

func verifyCurrentUserProfileLoaded() error {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return fmt.Errorf("Current account profile is not loaded; cannot read user environment (%w)", err)
	}
	defer token.Close()
	sid, err := sidOf(token)
	if err != nil {
		return fmt.Errorf("Current account profile is not loaded; cannot read user environment (%w)", err)
	}
	sidUTF16, err := syscall.UTF16PtrFromString(sid)
	if err != nil {
		return err
	}
	var hive syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_USERS, sidUTF16, 0, syscall.KEY_QUERY_VALUE, &hive); err != nil {
		return fmt.Errorf("Current account profile is not loaded; cannot read user environment (%w)", err)
	}
	syscall.RegCloseKey(hive)
	return nil
}

func readRegistryEnvKey(root syscall.Handle, subPath, label string, required bool) ([]regEnvEntry, error) {
	subUTF16, err := syscall.UTF16PtrFromString(subPath)
	if err != nil {
		return nil, err
	}
	var key syscall.Handle
	if err := syscall.RegOpenKeyEx(root, subUTF16, 0, syscall.KEY_QUERY_VALUE, &key); err != nil {
		if !required && errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
			return []regEnvEntry{}, nil
		}
		return nil, fmt.Errorf("Cannot read Windows environment registry key: %s (%w)", label, err)
	}
	defer syscall.RegCloseKey(key)

	entries := make([]regEnvEntry, 0)
	nameBuf := make([]uint16, 256)
	dataBuf := make([]byte, 4096)
	for index := uint32(0); ; {
		nameLen := uint32(len(nameBuf))
		dataLen := uint32(len(dataBuf))
		var valType uint32
		ret, _, _ := regEnumValueW.Call(
			uintptr(key),
			uintptr(index),
			uintptr(unsafe.Pointer(&nameBuf[0])),
			uintptr(unsafe.Pointer(&nameLen)),
			0,
			uintptr(unsafe.Pointer(&valType)),
			uintptr(unsafe.Pointer(&dataBuf[0])),
			uintptr(unsafe.Pointer(&dataLen)),
		)
		errno := syscall.Errno(ret)
		if errno == errorNoMoreItems {
			break
		}
		if errno == errorMoreData {
			grew := false
			if int(dataLen) > len(dataBuf) {
				if dataLen > 1<<20 {
					return nil, fmt.Errorf("Cannot read Windows environment registry key: %s (value exceeds size limit)", label)
				}
				dataBuf = make([]byte, dataLen)
				grew = true
			}
			if !grew || nameLen >= uint32(len(nameBuf)-1) {
				nextNameLen := len(nameBuf) * 2
				if nextNameLen > 32768 {
					return nil, fmt.Errorf("Cannot read Windows environment registry key: %s (value name exceeds size limit)", label)
				}
				nameBuf = make([]uint16, nextNameLen)
			}
			continue
		}
		if errno != 0 {
			return nil, fmt.Errorf("Cannot read Windows environment registry key: %s (%w)", label, errno)
		}
		index++
		if nameLen == 0 {
			continue
		}
		var kind string
		switch valType {
		case syscall.REG_SZ:
			kind = "REG_SZ"
		case syscall.REG_EXPAND_SZ:
			kind = "REG_EXPAND_SZ"
		default:
			continue
		}
		value, err := decodeRegistryUTF16LE(dataBuf[:dataLen])
		if err != nil {
			return nil, fmt.Errorf("Cannot read Windows environment registry key: %s (%w)", label, err)
		}
		entries = append(entries, regEnvEntry{
			Name:  syscall.UTF16ToString(nameBuf[:nameLen]),
			Value: value,
			Kind:  kind,
		})
	}
	return entries, nil
}

func readWindowsEnvironment() error {
	if err := verifyCurrentUserProfileLoaded(); err != nil {
		return err
	}
	machine, err := readRegistryEnvKey(syscall.HKEY_LOCAL_MACHINE, machineEnvironmentKey, `HKLM\`+machineEnvironmentKey, true)
	if err != nil {
		return err
	}
	user, err := readRegistryEnvKey(syscall.HKEY_CURRENT_USER, userEnvironmentKey, `HKCU\`+userEnvironmentKey, false)
	if err != nil {
		return err
	}
	volatile, err := readRegistryEnvKey(syscall.HKEY_CURRENT_USER, volatileEnvironmentKey, `HKCU\`+volatileEnvironmentKey, false)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(windowsEnvSnapshot{
		Machine:  machine,
		User:     user,
		Volatile: volatile,
	})
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(append(encoded, '\n'))
	return err
}

func run(args []string) error {
	if len(args) == 1 && args[0] == "read-env" {
		return readWindowsEnvironment()
	}
	if len(args) == 2 && args[0] == "file-lock" {
		return fileLockAcquire(args[1])
	}
	if len(args) == 2 && args[0] == "file-lock-probe" {
		return fileLockProbe(args[1])
	}
	if len(args) < 3 || !pipeKey.MatchString(args[1]) || !userSID.MatchString(args[2]) {
		return errors.New("expected a pipe action, installation digest and owner SID")
	}
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return err
	}
	defer token.Close()
	owner, err := sidOf(token)
	if err != nil {
		return err
	}
	if owner != args[2] {
		return errors.New("named pipe requires the bound Windows user")
	}
	name, err := syscall.UTF16PtrFromString(`\\.\pipe\icode-teams-` + args[1])
	if err != nil {
		return err
	}
	switch args[0] {
	case "boot":
		if len(args) != 3 {
			return errors.New("unexpected boot identity arguments")
		}
		identity, err := windowsBootIdentity()
		if err != nil {
			return err
		}
		fmt.Println(identity)
		return nil
	case "birth":
		if len(args) != 4 {
			return errors.New("process birth requires a PID")
		}
		handle, birth, err := managerHandle(owner, args[3])
		if err != nil {
			return err
		}
		defer syscall.CloseHandle(handle)
		fmt.Printf("%d\n", birth)
		return nil
	case "serve":
		if len(args) == 5 {
			handle, birth, err := managerHandle(owner, args[3])
			if err != nil {
				return err
			}
			if strconv.FormatUint(birth, 10) != args[4] {
				syscall.CloseHandle(handle)
				return errors.New("supervisor process identity changed")
			}
			go func() {
				state, err := syscall.WaitForSingleObject(handle, syscall.INFINITE)
				if err != nil || state != syscall.WAIT_OBJECT_0 {
					fmt.Fprintln(os.Stderr, "supervisor process handle wait failed", state, err)
					os.Exit(1)
				}
				os.Exit(0)
			}()
		} else if len(args) != 3 {
			return errors.New("invalid supervisor process identity")
		}
		return serve(name, owner)
	case "request":
		if len(args) != 3 {
			return errors.New("unexpected supervisor request arguments")
		}
		return request(name, owner)
	case "run-managed-service":
		return runManagedService(args, owner)
	default:
		return errors.New("unsupported pipe action")
	}
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, errNoPipe) {
			os.Exit(3)
		}
		if errors.Is(err, errLockContention) {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(lockContentionExitCode)
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
