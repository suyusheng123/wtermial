// Package stats reports memory usage of this process and its descendants.
package stats

import (
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Snapshot is a point-in-time memory report (bytes).
type Snapshot struct {
	AppWS     uint64 `json:"appWS"`     // this (Go) process working set
	GoHeap    uint64 `json:"goHeap"`    // Go heap in use
	ShellWS   uint64 `json:"shellWS"`   // shells + conhost + their children
	WebviewWS uint64 `json:"webviewWS"` // msedgewebview2 processes
	Shells    int    `json:"shells"`
	Conhosts  int    `json:"conhosts"`
	Webviews  int    `json:"webviews"`
}

type processMemoryCounters struct {
	cb                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
}

var procGetProcessMemoryInfo = windows.NewLazySystemDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

func workingSet(pid uint32) uint64 {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h)
	var c processMemoryCounters
	c.cb = uint32(unsafe.Sizeof(c))
	r, _, _ := procGetProcessMemoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&c)), uintptr(c.cb))
	if r == 0 {
		return 0
	}
	return uint64(c.WorkingSetSize)
}

// Take walks the process tree rooted at this process.
func Take() Snapshot {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	self := windows.GetCurrentProcessId()
	s := Snapshot{AppWS: workingSet(self), GoHeap: ms.HeapInuse}

	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return s
	}
	defer windows.CloseHandle(snap)
	type proc struct {
		parent uint32
		name   string
	}
	procs := map[uint32]proc{}
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		procs[e.ProcessID] = proc{e.ParentProcessID, strings.ToLower(windows.UTF16ToString(e.ExeFile[:]))}
	}
	// Descendants of self, with the top-level child that owns them.
	var isDesc func(pid uint32, depth int) (top uint32, ok bool)
	isDesc = func(pid uint32, depth int) (uint32, bool) {
		p, ok := procs[pid]
		if !ok || depth > 32 || p.parent == pid {
			return 0, false
		}
		if p.parent == self {
			return pid, true
		}
		return isDesc(p.parent, depth+1)
	}
	for pid, p := range procs {
		top, ok := isDesc(pid, 0)
		if !ok {
			continue
		}
		ws := workingSet(pid)
		topName := procs[top].name
		switch {
		case strings.HasPrefix(topName, "msedgewebview2"):
			s.WebviewWS += ws
			if pid == top || p.name == "msedgewebview2.exe" {
				s.Webviews++
			}
		default:
			s.ShellWS += ws
			if p.name == "conhost.exe" || p.name == "openconsole.exe" {
				s.Conhosts++
			} else if pid == top {
				s.Shells++
			}
		}
	}
	return s
}
