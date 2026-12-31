//go:build linux

// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	childSubreaper      = 36
	managedCommandLimit = 256 * 1024
)

type receipt struct {
	PID                int    `json:"pid"`
	PIDStart           string `json:"pidStart"`
	Boot               string `json:"boot"`
	Namespace          string `json:"namespace"`
	NamespaceInitStart string `json:"namespaceInitStart"`
	Drained            bool   `json:"drained"`
}

type managedCommand struct {
	Cmd       string            `json:"cmd"`
	Exec      string            `json:"exec,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	TimeoutMs int               `json:"timeoutMs,omitempty"`
}

type managedEvent struct {
	Event  string  `json:"event"`
	PID    int     `json:"pid,omitempty"`
	Code   *int    `json:"code,omitempty"`
	Signal *string `json:"signal,omitempty"`
	Data   string  `json:"data,omitempty"`
	Error  string  `json:"error,omitempty"`
}

func signalName(sig syscall.Signal) string {
	switch sig {
	case syscall.SIGHUP:
		return "SIGHUP"
	case syscall.SIGINT:
		return "SIGINT"
	case syscall.SIGQUIT:
		return "SIGQUIT"
	case syscall.SIGILL:
		return "SIGILL"
	case syscall.SIGABRT:
		return "SIGABRT"
	case syscall.SIGBUS:
		return "SIGBUS"
	case syscall.SIGFPE:
		return "SIGFPE"
	case syscall.SIGKILL:
		return "SIGKILL"
	case syscall.SIGSEGV:
		return "SIGSEGV"
	case syscall.SIGPIPE:
		return "SIGPIPE"
	case syscall.SIGALRM:
		return "SIGALRM"
	case syscall.SIGTERM:
		return "SIGTERM"
	default:
		return fmt.Sprintf("SIG%d", int(sig))
	}
}

func writeReceipt(path string, value receipt) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".process-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(value)
	if err == nil {
		err = file.Sync()
	}
	closeError := file.Close()
	if err != nil {
		return err
	}
	if closeError != nil {
		return closeError
	}
	return os.Rename(file.Name(), path)
}

func processStart(path string) (string, error) {
	stat, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	fields := strings.Fields(string(stat)[strings.LastIndexByte(string(stat), ')')+1:])
	if len(fields) < 20 {
		return "", fmt.Errorf("invalid process start time: %s", path)
	}
	return fields[19], nil
}

func currentReceipt() (receipt, error) {
	pid := os.Getpid()
	start, err := processStart(fmt.Sprintf("/proc/%d/task/%d/stat", pid, pid))
	if err != nil {
		return receipt{}, err
	}
	initStart, err := processStart("/proc/1/stat")
	if err != nil {
		return receipt{}, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return receipt{}, err
	}
	namespace, err := os.Readlink(fmt.Sprintf("/proc/%d/ns/pid", pid))
	if err != nil {
		return receipt{}, err
	}
	return receipt{PID: pid, PIDStart: start, Boot: strings.TrimSpace(string(boot)), Namespace: namespace, NamespaceInitStart: initStart}, nil
}

func children() ([]int, error) {
	threads, err := os.ReadDir("/proc/self/task")
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, thread := range threads {
		data, err := os.ReadFile(filepath.Join("/proc/self/task", thread.Name(), "children"))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, id := range strings.Fields(string(data)) {
			pid, err := strconv.Atoi(id)
			if err != nil || pid <= 0 {
				return nil, fmt.Errorf("invalid child PID %q", id)
			}
			pids = append(pids, pid)
		}
	}
	return pids, nil
}

func runManaged(receiptFile string) error {
	if !filepath.IsAbs(receiptFile) {
		return errors.New("absolute receipt path is required")
	}
	if _, _, err := syscall.Syscall6(syscall.SYS_PRCTL, childSubreaper, 1, 0, 0, 0, 0); err != 0 {
		return fmt.Errorf("set child subreaper: %w", err)
	}
	if _, err := children(); err != nil {
		return err
	}
	stops := make(chan os.Signal, 1)
	signal.Notify(stops, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(stops)

	owned, err := currentReceipt()
	if err != nil {
		return err
	}
	if err := writeReceipt(receiptFile, owned); err != nil {
		return err
	}
	syscall.CloseOnExec(3)
	control := os.NewFile(3, "control")
	defer control.Close()

	var controlMu sync.Mutex
	emit := func(event managedEvent) error {
		encoded, err := json.Marshal(event)
		if err != nil {
			return err
		}
		controlMu.Lock()
		defer controlMu.Unlock()
		_, err = control.Write(append(encoded, '\n'))
		return err
	}
	markDrained := func() error {
		owned.Drained = true
		return writeReceipt(receiptFile, owned)
	}

	if err := emit(managedEvent{Event: "ready", PID: os.Getpid()}); err != nil {
		return errors.Join(err, markDrained())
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
				stdinClosed <- fmt.Errorf("invalid managed process command: %w", err)
				return
			}
			commands <- cmd
		}
		stdinClosed <- scanner.Err()
	}()

	type activeChild struct {
		pid                int
		ioWg               *sync.WaitGroup
		escalationDeadline time.Time
		escalated          bool
	}
	var current *activeChild
	var drainDeadline time.Time
	var runErr error

	startDrain := func() {
		if drainDeadline.IsZero() {
			drainDeadline = time.Now().Add(10 * time.Second)
		}
	}

	handleCommand := func(cmd managedCommand) {
		switch cmd.Cmd {
		case "spawn":
			if !drainDeadline.IsZero() {
				_ = emit(managedEvent{Event: "spawn-error", Error: "process runner is draining"})
				return
			}
			if current != nil {
				_ = emit(managedEvent{Event: "spawn-error", Error: "managed process is already running"})
				return
			}
			if !filepath.IsAbs(cmd.Exec) || (cmd.Cwd != "" && !filepath.IsAbs(cmd.Cwd)) {
				_ = emit(managedEvent{Event: "spawn-error", Error: "absolute executable and working directory paths are required"})
				return
			}
			devNull, err := os.Open(os.DevNull)
			if err != nil {
				_ = emit(managedEvent{Event: "spawn-error", Error: err.Error()})
				return
			}
			stdoutR, stdoutW, err := os.Pipe()
			if err != nil {
				devNull.Close()
				_ = emit(managedEvent{Event: "spawn-error", Error: err.Error()})
				return
			}
			stderrR, stderrW, err := os.Pipe()
			if err != nil {
				devNull.Close()
				stdoutR.Close()
				stdoutW.Close()
				_ = emit(managedEvent{Event: "spawn-error", Error: err.Error()})
				return
			}
			envSlice := make([]string, 0, len(cmd.Env))
			for k, v := range cmd.Env {
				if k == "ICODE_INSTALLER_SHA256" {
					continue
				}
				envSlice = append(envSlice, k+"="+v)
			}
			argv := make([]string, 0, 1+len(cmd.Args))
			argv = append(argv, cmd.Exec)
			argv = append(argv, cmd.Args...)
			proc, err := os.StartProcess(cmd.Exec, argv, &os.ProcAttr{
				Dir:   cmd.Cwd,
				Env:   envSlice,
				Files: []*os.File{devNull, stdoutW, stderrW},
				Sys:   &syscall.SysProcAttr{Setsid: true},
			})
			devNull.Close()
			stdoutW.Close()
			stderrW.Close()
			if err != nil {
				stdoutR.Close()
				stderrR.Close()
				_ = emit(managedEvent{Event: "spawn-error", Error: err.Error()})
				return
			}
			pid := proc.Pid
			_ = proc.Release()
			wg := &sync.WaitGroup{}
			forward := func(eventName string, reader *os.File) {
				defer wg.Done()
				defer reader.Close()
				buf := make([]byte, 4096)
				for {
					n, readErr := reader.Read(buf)
					if n > 0 {
						_ = emit(managedEvent{Event: eventName, PID: pid, Data: base64.StdEncoding.EncodeToString(buf[:n])})
					}
					if readErr != nil {
						return
					}
				}
			}
			wg.Add(2)
			go forward("stdout", stdoutR)
			go forward("stderr", stderrR)
			current = &activeChild{pid: pid, ioWg: wg}
			_ = emit(managedEvent{Event: "spawned", PID: pid})

		case "stop-child":
			if current == nil {
				return
			}
			timeout := 5 * time.Second
			if cmd.TimeoutMs > 0 && cmd.TimeoutMs <= 30_000 {
				timeout = time.Duration(cmd.TimeoutMs) * time.Millisecond
			}
			if err := syscall.Kill(current.pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
				_ = emit(managedEvent{Event: "stop-error", PID: current.pid, Error: err.Error()})
				return
			}
			if current.escalationDeadline.IsZero() {
				current.escalationDeadline = time.Now().Add(timeout)
			}

		case "drain":
			startDrain()

		default:
			runErr = fmt.Errorf("invalid managed process command: %s", cmd.Cmd)
			startDrain()
		}
	}

	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
	drainEvents:
		for {
			select {
			case cmd := <-commands:
				handleCommand(cmd)
			case <-stops:
				startDrain()
			case err := <-stdinClosed:
				stdinClosed = nil
				if err != nil {
					runErr = err
				}
				startDrain()
			default:
				break drainEvents
			}
		}

		for {
			var status syscall.WaitStatus
			pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
			if errors.Is(err, syscall.ECHILD) {
				if !drainDeadline.IsZero() {
					finalErr := errors.Join(runErr, markDrained())
					_ = emit(managedEvent{Event: "drained"})
					return finalErr
				}
				break
			}
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			if err != nil {
				return fmt.Errorf("wait for owned process: %w", err)
			}
			if pid == 0 {
				break
			}
			if current != nil && pid == current.pid {
				exited := current
				current = nil
				exited.ioWg.Wait()
				event := managedEvent{Event: "exited", PID: pid}
				if status.Signaled() {
					sig := signalName(status.Signal())
					event.Signal = &sig
				} else {
					code := status.ExitStatus()
					event.Code = &code
				}
				_ = emit(event)
			}
		}

		if drainDeadline.IsZero() {
			if current != nil && !current.escalationDeadline.IsZero() && !current.escalated && !time.Now().Before(current.escalationDeadline) {
				current.escalated = true
				_ = emit(managedEvent{Event: "termination-escalated", PID: current.pid})
				if err := syscall.Kill(current.pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
					return fmt.Errorf("force terminate owned process %d: %w", current.pid, err)
				}
			}
			continue
		}

		pids, err := children()
		if err != nil {
			return fmt.Errorf("enumerate owned processes: %w", err)
		}
		sig := syscall.SIGTERM
		if !time.Now().Before(drainDeadline) {
			sig = syscall.SIGKILL
		}
		for _, pid := range pids {
			if err := syscall.Kill(pid, sig); err != nil && !errors.Is(err, syscall.ESRCH) {
				return fmt.Errorf("terminate owned process %d: %w", pid, err)
			}
		}
	}
	return nil
}

func run() error {
	if len(os.Args) == 3 && os.Args[1] == "--managed" {
		return runManaged(os.Args[2])
	}
	if len(os.Args) < 3 || !filepath.IsAbs(os.Args[1]) || !filepath.IsAbs(os.Args[2]) {
		return errors.New("absolute receipt and service executable paths are required")
	}
	if _, _, err := syscall.Syscall6(syscall.SYS_PRCTL, childSubreaper, 1, 0, 0, 0, 0); err != 0 {
		return fmt.Errorf("set child subreaper: %w", err)
	}
	if _, err := children(); err != nil {
		return err
	}
	stops := make(chan os.Signal, 1)
	signal.Notify(stops, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(stops)
	managerExited := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		close(managerExited)
	}()

	input, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	defer input.Close()
	receiptFile := os.Args[1]
	owned, err := currentReceipt()
	if err != nil {
		return err
	}
	if err := writeReceipt(receiptFile, owned); err != nil {
		return err
	}
	syscall.CloseOnExec(3)
	markDrained := func() error {
		owned.Drained = true
		return writeReceipt(receiptFile, owned)
	}
	root, err := os.StartProcess(os.Args[2], os.Args[2:], &os.ProcAttr{
		Env: os.Environ(), Files: []*os.File{input, os.Stdout, os.Stderr},
		Sys: &syscall.SysProcAttr{Setsid: true},
	})
	if err != nil {
		return errors.Join(err, markDrained())
	}
	defer root.Release()
	ready := os.NewFile(3, "ready")
	_, readyError := fmt.Fprintln(ready, root.Pid)
	ready.Close()

	var deadline time.Time
	if readyError != nil {
		deadline = time.Now()
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		select {
		case <-stops:
			if deadline.IsZero() {
				deadline = time.Now().Add(10 * time.Second)
			}
		case <-managerExited:
			managerExited = nil
			if deadline.IsZero() {
				deadline = time.Now().Add(10 * time.Second)
			}
		default:
		}
		for {
			var status syscall.WaitStatus
			pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
			if errors.Is(err, syscall.ECHILD) {
				return errors.Join(readyError, markDrained())
			}
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			if err != nil {
				return fmt.Errorf("wait for owned process: %w", err)
			}
			if pid == 0 {
				break
			}
			if pid == root.Pid && deadline.IsZero() {
				deadline = time.Now().Add(10 * time.Second)
			}
		}
		if deadline.IsZero() {
			continue
		}
		pids, err := children()
		if err != nil {
			return fmt.Errorf("enumerate owned processes: %w", err)
		}
		sig := syscall.SIGTERM
		if !time.Now().Before(deadline) {
			sig = syscall.SIGKILL
		}
		for _, pid := range pids {
			if err := syscall.Kill(pid, sig); err != nil && !errors.Is(err, syscall.ESRCH) {
				return fmt.Errorf("terminate owned process %d: %w", pid, err)
			}
		}
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
