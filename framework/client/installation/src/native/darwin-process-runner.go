//go:build darwin && (arm64 || amd64)

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	procListPIDs           = 1
	procPIDInfo            = 2
	procSignalAuditToken   = 0x11
	procUIDOnly            = 4
	procUniqueIDInfo       = 17
	procPIDCoalitionInfo   = 20
	sysCoalitionInfo       = 459
	coalitionResourceUsage = 1
)

type processIdentity struct {
	PID       int    `json:"pid"`
	Unique    string `json:"unique"`
	Version   uint32 `json:"version"`
	Coalition string `json:"coalition"`
}

type processIdentifierInfo struct {
	UUID          [16]byte
	Unique        uint64
	Parent        uint64
	Version       uint32
	ParentVersion uint32
	Reserved      [2]uint64
}

func processIdentityFor(pid int) (processIdentity, error) {
	var before, after processIdentifierInfo
	var coalitions [5]uint64
	if err := readProcessInfo(pid, procUniqueIDInfo, unsafe.Pointer(&before), unsafe.Sizeof(before)); err != nil {
		return processIdentity{}, err
	}
	if err := readProcessInfo(pid, procPIDCoalitionInfo, unsafe.Pointer(&coalitions), unsafe.Sizeof(coalitions)); err != nil {
		return processIdentity{}, err
	}
	if err := readProcessInfo(pid, procUniqueIDInfo, unsafe.Pointer(&after), unsafe.Sizeof(after)); err != nil {
		return processIdentity{}, err
	}
	if before.Unique != after.Unique || before.Version != after.Version {
		return processIdentity{}, syscall.ESRCH
	}
	if coalitions[0] == 0 {
		return processIdentity{}, syscall.ESRCH
	}
	if before.Unique == 0 {
		return processIdentity{}, fmt.Errorf("incomplete identity for process %d", pid)
	}
	return processIdentity{PID: pid, Unique: strconv.FormatUint(before.Unique, 10), Version: before.Version, Coalition: strconv.FormatUint(coalitions[0], 10)}, nil
}

//go:uintptrescapes
func readProcessInfoCall(pid int, flavor uintptr, destination uintptr, size uintptr) (uintptr, syscall.Errno) {
	result, _, err := syscall.Syscall6(syscall.SYS_PROC_INFO, procPIDInfo, uintptr(pid), flavor, 0, destination, size)
	return result, err
}

func readProcessInfo(pid int, flavor uintptr, output unsafe.Pointer, size uintptr) error {
	result, err := readProcessInfoCall(pid, flavor, uintptr(output), size)
	if err != 0 {
		return fmt.Errorf("process %d info %d: %w", pid, flavor, err)
	}
	if result != size {
		return fmt.Errorf("process %d info %d has unexpected size %d", pid, flavor, result)
	}
	return nil
}

func signalProcess(target processIdentity, signal syscall.Signal) error {
	token := [8]uint32{5: uint32(target.PID), 7: target.Version}
	_, _, err := syscall.Syscall6(syscall.SYS_PROC_INFO, procSignalAuditToken, 0, uintptr(signal), 0, uintptr(unsafe.Pointer(&token)), unsafe.Sizeof(token))
	if err != 0 {
		return fmt.Errorf("signal exact process %d: %w", target.PID, err)
	}
	return nil
}

func bootIdentity() (string, error) {
	boot, err := syscall.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return "", fmt.Errorf("read the macOS boot session: %w", err)
	}
	boot = strings.ToLower(boot)
	if !validBoot(boot) {
		return "", errors.New("invalid macOS boot session")
	}
	return boot, nil
}

func validBoot(boot string) bool {
	if len(boot) != 36 || boot[8] != '-' || boot[13] != '-' || boot[18] != '-' || boot[23] != '-' {
		return false
	}
	_, err := hex.DecodeString(strings.ReplaceAll(boot, "-", ""))
	return err == nil
}

func activeMembers(group string) (uint64, error) {
	id, err := parseCoalition(group)
	if err != nil {
		return 0, err
	}
	var counts [2]uint64
	size := unsafe.Sizeof(counts)
	_, _, errno := syscall.Syscall6(sysCoalitionInfo, coalitionResourceUsage, uintptr(unsafe.Pointer(&id)),
		uintptr(unsafe.Pointer(&counts)), uintptr(unsafe.Pointer(&size)), 0, 0)
	if errno == syscall.ESRCH {
		return 0, nil
	}
	if errno != 0 {
		return 0, fmt.Errorf("coalition %s resource usage: %w", group, errno)
	}
	if counts[0] < counts[1] {
		return 0, fmt.Errorf("inconsistent process counters for coalition %s", group)
	}
	return counts[0] - counts[1], nil
}

func parseCoalition(group string) (uint64, error) {
	id, err := strconv.ParseUint(group, 10, 64)
	if err != nil || id <= 1 || strconv.FormatUint(id, 10) != group {
		return 0, errors.New("invalid macOS resource coalition identity")
	}
	return id, nil
}

func processesForUser() ([]int32, error) {
	size, _, err := syscall.Syscall6(syscall.SYS_PROC_INFO, procListPIDs, procUIDOnly, uintptr(os.Getuid()), 0, 0, 0)
	if err != 0 {
		return nil, fmt.Errorf("size local process inventory: %w", err)
	}
	for range 3 {
		if size < 4 || size%4 != 0 || size > 4_000_000 {
			return nil, errors.New("unexpected size of macOS process inventory")
		}
		pids := make([]int32, size/4)
		n, _, err := syscall.Syscall6(syscall.SYS_PROC_INFO, procListPIDs, procUIDOnly, uintptr(os.Getuid()), 0,
			uintptr(unsafe.Pointer(&pids[0])), size)
		if err != 0 {
			return nil, fmt.Errorf("list local process identities: %w", err)
		}
		if n > size || n%4 != 0 {
			return nil, errors.New("invalid macOS process inventory")
		}
		if n < size {
			return pids[:n/4], nil
		}
		size *= 2
	}
	return nil, errors.New("macOS process inventory changed throughout the read")
}

func processID(value string) (int, error) {
	pid, err := strconv.ParseInt(value, 10, 32)
	if err != nil || pid <= 1 {
		return 0, errors.New("invalid macOS process ID")
	}
	return int(pid), nil
}

func checkKernel() error {
	current, err := processIdentityFor(os.Getpid())
	if err != nil {
		return err
	}
	n, err := activeMembers(current.Coalition)
	if err != nil {
		return err
	}
	if n == 0 {
		return errors.New("macOS process coalition does not count the current process")
	}
	invalid := current
	invalid.Version ^= 1
	if err := signalProcess(invalid, syscall.SIGCONT); !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("macOS does not reject a stale process audit token (%v)", err)
	}
	return signalProcess(current, syscall.SIGCONT)
}

type serviceReceipt struct {
	Launch  string           `json:"launch"`
	Boot    string           `json:"boot"`
	Manager processIdentity  `json:"manager"`
	Runner  *processIdentity `json:"runner,omitempty"`
	Child   int              `json:"child,omitempty"`
	Drained bool             `json:"drained"`
}

func takeReceiptLock(path string) (func(), error) {
	fd, err := syscall.Open(path+".lock", syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	var stat syscall.Stat_t
	if err := syscall.Fstat(fd, &stat); err != nil || stat.Uid != uint32(os.Getuid()) || stat.Mode&(syscall.S_IFMT|0077) != syscall.S_IFREG {
		syscall.Close(fd)
		return nil, errors.New("invalid service receipt lock")
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { syscall.Close(fd) }, nil
		}
		if err != syscall.EWOULDBLOCK || !time.Now().Before(deadline) {
			syscall.Close(fd)
			return nil, fmt.Errorf("lock service receipt: %w", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func readReceipt(path string) (serviceReceipt, error) {
	var value serviceReceipt
	if !filepath.IsAbs(path) {
		return value, errors.New("service receipt path must be absolute")
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return value, err
	}
	if err := json.Unmarshal(contents, &value); err != nil {
		return value, err
	}
	if _, err := hex.DecodeString(value.Launch); len(value.Launch) != 64 || err != nil {
		return value, errors.New("invalid service launch identity")
	}
	if !validBoot(value.Boot) || value.Manager.PID <= 1 || value.Manager.Unique == "" {
		return value, errors.New("invalid service receipt")
	}
	if value.Runner != nil {
		if _, err := parseCoalition(value.Runner.Coalition); err != nil {
			return value, err
		}
		if value.Runner.PID <= 1 || value.Runner.Unique == "" || value.Runner.Coalition == value.Manager.Coalition {
			return value, errors.New("invalid service runner identity")
		}
	}
	return value, nil
}

func writeReceipt(path string, value serviceReceipt) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".receipt-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err := json.NewEncoder(file).Encode(value); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func targetAlive(expected processIdentity) (bool, error) {
	actual, err := processIdentityFor(expected.PID)
	if errors.Is(err, syscall.ESRCH) {
		return false, nil
	}
	return actual == expected, err
}

func checkDrainIdentity(group string, except int) error {
	current, err := processIdentityFor(os.Getpid())
	if err != nil {
		return err
	}
	if except != 0 && (except != current.PID || current.Coalition != group) ||
		except == 0 && current.Coalition == group {
		return errors.New("macOS process runner drain does not match the caller's coalition")
	}
	return nil
}

var errDrainTimedOut = errors.New("macOS process drain timed out")

func signalCoalition(group string, except int, sig syscall.Signal) error {
	pids, err := processesForUser()
	if err != nil {
		return err
	}
	for _, pid := range pids {
		if pid <= 1 || int(pid) == except {
			continue
		}
		id, err := processIdentityFor(int(pid))
		if errors.Is(err, syscall.ESRCH) {
			continue
		}
		if err != nil {
			return err
		}
		if id.Coalition == group {
			if int(pid) == os.Getpid() {
				return errors.New("refusing to drain the caller's own process coalition")
			}
			if err := signalProcess(id, sig); err != nil && !errors.Is(err, syscall.ESRCH) {
				return err
			}
		}
	}
	return nil
}

func drainCoalition(group string, except int, want uint64, sig syscall.Signal, deadline time.Time) error {
	if err := checkDrainIdentity(group, except); err != nil {
		return err
	}
	for time.Now().Before(deadline) {
		active, err := activeMembers(group)
		if err != nil {
			return err
		}
		if active == want {
			return nil
		}
		if sig != 0 {
			if err := signalCoalition(group, except, sig); err != nil {
				return err
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("macOS coalition %s did not confirm all service processes exited: %w", group, errDrainTimedOut)
}

func confirmReceiptStopped(path string) (bool, error) {
	value, err := readReceipt(path)
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	boot, err := bootIdentity()
	if err != nil {
		return false, err
	}
	if value.Drained || value.Boot != boot {
		return true, nil
	}
	if value.Runner == nil {
		return false, nil
	}
	n, err := activeMembers(value.Runner.Coalition)
	return n == 0, err
}

func drainServiceReceipt(path string) error {
	release, err := takeReceiptLock(path)
	if err != nil {
		return err
	}
	value, err := readReceipt(path)
	if errors.Is(err, os.ErrNotExist) {
		release()
		return nil
	}
	if err != nil {
		release()
		return err
	}
	boot, err := bootIdentity()
	if err != nil || value.Drained || value.Boot != boot {
		release()
		return err
	}
	if value.Runner == nil {
		value.Drained = true
		err := writeReceipt(path, value)
		release()
		return err
	}
	release()

	keeper := *value.Runner
	if err := checkDrainIdentity(keeper.Coalition, 0); err != nil {
		return err
	}
	alive, err := targetAlive(keeper)
	if err != nil {
		return err
	}
	if alive {
		if err := signalProcess(keeper, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
			return err
		}
		deadline := time.Now().Add(22 * time.Second)
		for time.Now().Before(deadline) {
			alive, err = targetAlive(keeper)
			if err != nil {
				return err
			}
			if !alive {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	return drainCoalition(keeper.Coalition, 0, 0, syscall.SIGKILL, time.Now().Add(8*time.Second))
}

func startServiceMember(receiptPath, launch, root, component string) error {
	if component != "client-daemon" && component != "client-web-gateway" {
		return errors.New("invalid macOS service component")
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)

	keeper, err := processIdentityFor(os.Getpid())
	if err != nil {
		return err
	}
	boot, err := bootIdentity()
	if err != nil {
		return err
	}
	release, err := takeReceiptLock(receiptPath)
	if err != nil {
		return err
	}
	held := true
	defer func() {
		if held {
			release()
		}
	}()

	receipt, err := readReceipt(receiptPath)
	if err != nil {
		return err
	}
	if receipt.Boot != boot || receipt.Launch != launch || receipt.Drained || receipt.Runner != nil {
		return errors.New("service launch reservation changed before admission")
	}
	if keeper.Coalition == receipt.Manager.Coalition {
		return errors.New("LaunchServices did not isolate the service in a new coalition")
	}
	active, err := activeMembers(keeper.Coalition)
	if err != nil {
		return err
	}
	if active != 1 {
		return errors.New("service runner is not alone in its macOS resource coalition")
	}
	alive, err := targetAlive(receipt.Manager)
	if err != nil {
		return err
	}
	if !alive {
		return errors.New("manager ended before admitting the service")
	}
	receipt.Runner = &keeper
	if err := writeReceipt(receiptPath, receipt); err != nil {
		return err
	}
	child := exec.Command("/bin/sh", filepath.Join(root, "app", "dist", "deploy", "posix-start.sh"), component)
	child.Dir = root
	child.Env = append(os.Environ(), "ICODE_INSTALL_ROOT="+root)
	child.Stdout = os.Stdout
	child.Stderr = os.Stderr
	if err := child.Start(); err != nil {
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- child.Wait() }()
	receipt.Child = child.Process.Pid
	writeErr := writeReceipt(receiptPath, receipt)
	release()
	held = false

	heartbeat := time.NewTicker(250 * time.Millisecond)
	defer heartbeat.Stop()
	if writeErr == nil {
		for alive {
			select {
			case writeErr = <-exited:
				alive = false
			case <-signals:
				alive = false
			case <-heartbeat.C:
				alive, writeErr = targetAlive(receipt.Manager)
				alive = alive && writeErr == nil
			}
		}
	}
	direct, err := processIdentityFor(receipt.Child)
	if err == nil {
		if direct.Coalition != keeper.Coalition {
			return errors.Join(writeErr, errors.New("service child changed process coalition during shutdown"))
		}
		err = signalProcess(direct, syscall.SIGTERM)
	}
	if err != nil && !errors.Is(err, syscall.ESRCH) {
		return errors.Join(writeErr, err)
	}
	err = drainCoalition(keeper.Coalition, keeper.PID, 1, 0, time.Now().Add(15*time.Second))
	if errors.Is(err, errDrainTimedOut) {
		if forceErr := drainCoalition(keeper.Coalition, keeper.PID, 1, syscall.SIGKILL, time.Now().Add(5*time.Second)); forceErr != nil {
			return errors.Join(writeErr, err, forceErr)
		}
	} else if err != nil {
		return errors.Join(writeErr, err)
	}
	return writeErr
}

func runProcessCommand(args []string) (any, error) {
	if len(args) == 1 {
		switch args[0] {
		case "kernel-check":
			if err := checkKernel(); err != nil {
				return nil, err
			}
			return true, nil
		case "boot":
			return bootIdentity()
		}
	}
	if len(args) == 2 && args[0] == "identity" {
		pid, err := processID(args[1])
		if err != nil {
			return nil, err
		}
		result, err := processIdentityFor(pid)
		if errors.Is(err, syscall.ESRCH) {
			return nil, nil
		}
		return result, err
	}
	if len(args) == 2 {
		switch args[0] {
		case "stopped":
			return confirmReceiptStopped(args[1])
		case "drain":
			return true, drainServiceReceipt(args[1])
		case "ready":
			receipt, err := readReceipt(args[1])
			if err != nil || receipt.Drained || receipt.Runner == nil || receipt.Child <= 1 {
				return false, err
			}
			return targetAlive(*receipt.Runner)
		}
	}
	if len(args) == 6 && args[0] == "run" {
		log, err := os.OpenFile(args[5], os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		defer log.Close()
		os.Stdout, os.Stderr = log, log
		err = startServiceMember(args[1], args[2], args[3], args[4])
		if err != nil {
			fmt.Fprintf(log, "service runner: %v\n", err)
		}
		return true, err
	}
	if len(args) == 3 && (args[0] == "active" || args[0] == "drain-legacy") {
		if _, err := parseCoalition(args[2]); err != nil {
			return nil, err
		}
		if !validBoot(args[1]) {
			return nil, errors.New("invalid macOS boot session")
		}
		boot, err := bootIdentity()
		if err != nil || boot != args[1] {
			return uint64(0), err
		}
		if args[0] == "drain-legacy" {
			return true, drainCoalition(args[2], 0, 0, syscall.SIGKILL, time.Now().Add(8*time.Second))
		}
		return activeMembers(args[2])
	}
	if len(args) == 3 && args[0] == "owns" {
		receipt, err := readReceipt(args[1])
		if err != nil || receipt.Drained || receipt.Runner == nil || receipt.Child <= 1 {
			return false, err
		}
		pid, err := processID(args[2])
		if err != nil {
			return false, err
		}
		identity, err := processIdentityFor(pid)
		if errors.Is(err, syscall.ESRCH) {
			return false, nil
		}
		return err == nil && identity.Coalition == receipt.Runner.Coalition, err
	}
	return nil, errors.New("invalid macOS process runner command")
}

func main() {
	value, err := runProcessCommand(os.Args[1:])
	if err == nil {
		err = json.NewEncoder(os.Stdout).Encode(value)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
