// Package pty wraps the Windows ConPTY (pseudo console) API.
package pty

import (
	"errors"
	"os"
	"sort"
	"strings"
	"sync"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// PTY is a child process attached to a pseudo console.
type PTY struct {
	hpc     hpcon    // pseudo console handle and the implementation that made it
	in      *os.File // write end: our keystrokes -> conpty
	out     *os.File // read end: conpty VT output -> us
	proc    windows.Handle
	pid     uint32
	conhost uint32 // pid of the conhost rendering this console (0 if unknown)

	closeOnce sync.Once
	hpcMu     sync.Mutex
	prioMu    sync.Mutex
}

var startMu sync.Mutex

func snapshotProcs() []windows.ProcessEntry32 {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	var out []windows.ProcessEntry32
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		out = append(out, e)
	}
	return out
}

func exeName(e *windows.ProcessEntry32) string {
	return strings.ToLower(windows.UTF16ToString(e.ExeFile[:]))
}

func childConhosts() map[uint32]bool {
	self := windows.GetCurrentProcessId()
	m := map[uint32]bool{}
	for _, e := range snapshotProcs() {
		if e.ParentProcessID == self {
			if n := exeName(&e); n == "conhost.exe" || n == "openconsole.exe" {
				m[e.ProcessID] = true
			}
		}
	}
	return m
}

// SetBackground lowers (true) or restores (false) the CPU and memory
// priority of the console host, the shell and every process the shell
// started. When many sessions stream output at once this keeps the visible
// session's keystroke echo instant. Processes started later inherit the
// class.
//
// Low memory priority keeps a hidden tab's pages resident while RAM is
// plentiful, but Windows repurposes them first when it runs short - the
// gentle alternative to emptying the working set.
func (p *PTY) SetBackground(bg bool) {
	p.prioMu.Lock()
	defer p.prioMu.Unlock()
	class := uint32(windows.NORMAL_PRIORITY_CLASS)
	mem := uint32(memoryPriorityNormal)
	if bg {
		class = windows.BELOW_NORMAL_PRIORITY_CLASS
		mem = memoryPriorityLow
	}
	for _, pid := range p.tree() {
		h, err := windows.OpenProcess(windows.PROCESS_SET_INFORMATION, false, pid)
		if err != nil {
			continue
		}
		windows.SetPriorityClass(h, class)
		setMemoryPriority(h, mem)
		windows.CloseHandle(h)
	}
}

const (
	processMemoryPriority = 0 // PROCESS_INFORMATION_CLASS.ProcessMemoryPriority
	memoryPriorityLow     = 2 // MEMORY_PRIORITY_LOW
	memoryPriorityNormal  = 5 // MEMORY_PRIORITY_NORMAL
)

var procSetProcessInformation = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetProcessInformation")

// setMemoryPriority sets the page priority of a process (Windows 8+).
func setMemoryPriority(h windows.Handle, prio uint32) {
	if procSetProcessInformation.Find() != nil {
		return
	}
	info := prio // MEMORY_PRIORITY_INFORMATION { ULONG MemoryPriority; }
	procSetProcessInformation.Call(uintptr(h), processMemoryPriority, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info))
}

// TrimMemory hands the working set of the console host, the shell and its
// child processes back to Windows (EmptyWorkingSet). Nothing is lost: the
// pages move to the standby list and fault back in when touched again.
//
// children=false trims only the shell and its console host: programs the
// shell started (an AI CLI's node.exe with a big, constantly collected heap)
// touch their memory again right away, so trimming them while they work
// only costs CPU.
func (p *PTY) TrimMemory(children bool) {
	if !children {
		TrimProcess(p.pid)
		if p.conhost != 0 {
			TrimProcess(p.conhost)
		}
		return
	}
	for _, pid := range p.tree() {
		TrimProcess(pid)
	}
}

var procEmptyWorkingSet = windows.NewLazySystemDLL("kernel32.dll").NewProc("K32EmptyWorkingSet")

// TrimProcess empties one process's working set.
func TrimProcess(pid uint32) {
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return
	}
	procEmptyWorkingSet.Call(uintptr(h))
	windows.CloseHandle(h)
}

// tree lists the console host, the shell and every process the shell started.
func (p *PTY) tree() []uint32 {
	procs := snapshotProcs()
	children := map[uint32][]uint32{}
	for _, e := range procs {
		children[e.ParentProcessID] = append(children[e.ParentProcessID], e.ProcessID)
	}
	targets := []uint32{p.pid}
	if p.conhost != 0 {
		targets = append(targets, p.conhost)
	}
	seen := map[uint32]bool{}
	var out []uint32
	for i := 0; i < len(targets) && i < 512; i++ {
		pid := targets[i]
		if seen[pid] {
			continue
		}
		seen[pid] = true
		out = append(out, pid)
		if pid != p.conhost { // walk the shell's process tree
			targets = append(targets, children[pid]...)
		}
	}
	return out
}

// Descendants lists the processes below root whose exe name (lowercase)
// passes keep.
func Descendants(root uint32, keep func(name string) bool) []uint32 {
	procs := snapshotProcs()
	children := map[uint32][]windows.ProcessEntry32{}
	for _, e := range procs {
		children[e.ParentProcessID] = append(children[e.ParentProcessID], e)
	}
	var out []uint32
	queue := []uint32{root}
	seen := map[uint32]bool{root: true}
	for len(queue) > 0 && len(seen) < 1024 {
		pid := queue[0]
		queue = queue[1:]
		for _, e := range children[pid] {
			if seen[e.ProcessID] {
				continue
			}
			seen[e.ProcessID] = true
			queue = append(queue, e.ProcessID)
			if keep(exeName(&e)) {
				out = append(out, e.ProcessID)
			}
		}
	}
	return out
}

// Options describes the process to start.
type Options struct {
	Cmdline string   // full command line, already quoted
	Dir     string   // working directory ("" = inherit)
	Env     []string // KEY=VALUE pairs; nil = os.Environ()
	Cols    int
	Rows    int
}

// Start creates a pseudo console and launches the process inside it.
func Start(o Options) (*PTY, error) {
	if o.Cols <= 0 {
		o.Cols = 120
	}
	if o.Rows <= 0 {
		o.Rows = 30
	}
	var inR, inW, outR, outW windows.Handle
	if err := windows.CreatePipe(&inR, &inW, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&outR, &outW, nil, 0); err != nil {
		windows.CloseHandle(inR)
		windows.CloseHandle(inW)
		return nil, err
	}
	// conpty duplicates the handles it needs; we close our copies of its ends below.
	defer windows.CloseHandle(inR)
	defer windows.CloseHandle(outW)

	var hpc hpcon
	size := windows.Coord{X: int16(o.Cols), Y: int16(o.Rows)}
	// There is no API for the pid of the conhost that backs a pseudo
	// console, so diff our conhost children around its creation.
	startMu.Lock()
	before := childConhosts()
	hpc, err := createPseudoConsole(size, inR, outW)
	var conhost uint32
	if err == nil {
		for pid := range childConhosts() {
			if !before[pid] {
				conhost = pid
			}
		}
	}
	startMu.Unlock()
	if err != nil {
		windows.CloseHandle(inW)
		windows.CloseHandle(outR)
		return nil, err
	}
	p := &PTY{
		hpc:     hpc,
		conhost: conhost,
		in:      os.NewFile(uintptr(inW), "conpty-in"),
		out:     os.NewFile(uintptr(outR), "conpty-out"),
	}
	if err := p.spawn(o); err != nil {
		hpc.closePC()
		p.in.Close()
		p.out.Close()
		return nil, err
	}
	return p, nil
}

func (p *PTY) spawn(o Options) error {
	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return err
	}
	defer attrs.Delete()
	// The attribute value is the HPCON itself (not a pointer to it).
	if err := attrs.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		*(*unsafe.Pointer)(unsafe.Pointer(&p.hpc.h)), unsafe.Sizeof(p.hpc.h)); err != nil {
		return err
	}
	si := &windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb = uint32(unsafe.Sizeof(*si))
	// Make sure the child does not inherit our (GUI / redirected) std handles,
	// otherwise it may write there instead of into the pseudo console.
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput = windows.InvalidHandle
	si.StdOutput = windows.InvalidHandle
	si.StdErr = windows.InvalidHandle

	cmd, err := windows.UTF16PtrFromString(o.Cmdline)
	if err != nil {
		return err
	}
	var dir *uint16
	if o.Dir != "" {
		if dir, err = windows.UTF16PtrFromString(o.Dir); err != nil {
			return err
		}
	}
	env := o.Env
	if env == nil {
		env = os.Environ()
	}
	block := envBlock(env)

	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT)
	if err := windows.CreateProcess(nil, cmd, nil, nil, false, flags, &block[0], dir, &si.StartupInfo, &pi); err != nil {
		return err
	}
	windows.CloseHandle(pi.Thread)
	p.proc = pi.Process
	p.pid = pi.ProcessId
	return nil
}

// envBlock builds a sorted, double-NUL terminated UTF-16 environment block.
func envBlock(env []string) []uint16 {
	seen := map[string]int{}
	var list []string
	for _, kv := range env {
		k := kv
		if i := strings.IndexByte(kv[1:], '='); i >= 0 { // [1:] keeps "=C:" style vars
			k = kv[:i+1]
		}
		key := strings.ToUpper(k)
		if idx, ok := seen[key]; ok {
			list[idx] = kv // later entries override
			continue
		}
		seen[key] = len(list)
		list = append(list, kv)
	}
	sort.Slice(list, func(i, j int) bool { return strings.ToUpper(list[i]) < strings.ToUpper(list[j]) })
	var b []uint16
	for _, kv := range list {
		b = append(b, utf16.Encode([]rune(kv))...)
		b = append(b, 0)
	}
	if len(b) == 0 {
		b = append(b, 0)
	}
	return append(b, 0)
}

// Pid returns the child process id.
func (p *PTY) Pid() uint32 { return p.pid }

// Read reads VT output produced by the pseudo console.
func (p *PTY) Read(b []byte) (int, error) { return p.out.Read(b) }

// Write sends input (keystrokes, pastes) to the pseudo console.
func (p *PTY) Write(b []byte) (int, error) { return p.in.Write(b) }

// Resize changes the pseudo console size.
func (p *PTY) Resize(cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return errors.New("invalid size")
	}
	p.hpcMu.Lock()
	defer p.hpcMu.Unlock()
	if p.hpc.h == 0 {
		return errors.New("closed")
	}
	return p.hpc.resizeTo(windows.Coord{X: int16(cols), Y: int16(rows)})
}

// Wait blocks until the child exits and returns its exit code.
func (p *PTY) Wait() uint32 {
	windows.WaitForSingleObject(p.proc, windows.INFINITE)
	var code uint32
	windows.GetExitCodeProcess(p.proc, &code)
	return code
}

// ClosePseudoConsole tears down the console (which also terminates attached
// clients). The output pipe keeps delivering buffered data until EOF, so the
// caller must keep draining Read while this runs (it can block on Win10).
func (p *PTY) ClosePseudoConsole() {
	p.hpcMu.Lock()
	h := p.hpc
	p.hpc = hpcon{}
	p.hpcMu.Unlock()
	if h.h != 0 {
		h.closePC()
	}
}

// Close releases every handle. Call after the reader has hit EOF.
func (p *PTY) Close() {
	p.closeOnce.Do(func() {
		p.in.Close()
		p.ClosePseudoConsole()
		p.out.Close()
		if p.proc != 0 {
			windows.CloseHandle(p.proc)
		}
	})
}

// Kill terminates the child process.
func (p *PTY) Kill() {
	if p.proc != 0 {
		windows.TerminateProcess(p.proc, 1)
	}
}

// HasChildProcess reports whether the shell currently runs a foreground
// program (anything other than conhost). Used to decide how keys like
// Shift+Enter should be encoded.
func (p *PTY) HasChildProcess() bool {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(snap)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if e.ParentProcessID == p.pid {
			name := strings.ToLower(windows.UTF16ToString(e.ExeFile[:]))
			if name != "conhost.exe" && name != "openconsole.exe" {
				return true
			}
		}
	}
	return false
}

// ConhostPid returns the pid of the console host process (0 if unknown).
func (p *PTY) ConhostPid() uint32 { return p.conhost }
