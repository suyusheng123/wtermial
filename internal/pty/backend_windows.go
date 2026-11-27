package pty

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The pseudo console can come from Windows itself (kernel32, frozen at the
// OS build: on Windows 10 that is a 2019-era ConPTY) or from a bundled
// conpty.dll + OpenConsole.exe built from the current Windows Terminal
// sources, which is much faster and passes VT sequences through in order.

var (
	backendMu    sync.RWMutex
	bundled      *windows.DLL
	procCreate   *windows.Proc
	procResize   *windows.Proc
	procClose    *windows.Proc
	bundledDir   string
	backendLabel = "system"
)

// UseBundled switches to conpty.dll from dir (OpenConsole.exe must be next
// to it). On error the current backend is kept.
func UseBundled(dir string) error {
	dll := filepath.Join(dir, "conpty.dll")
	if _, err := os.Stat(filepath.Join(dir, "OpenConsole.exe")); err != nil {
		return errors.New("OpenConsole.exe not found next to conpty.dll")
	}
	d, err := windows.LoadDLL(dll) // absolute path: no search-order surprises
	if err != nil {
		return err
	}
	c, err1 := d.FindProc("ConptyCreatePseudoConsole")
	r, err2 := d.FindProc("ConptyResizePseudoConsole")
	cl, err3 := d.FindProc("ConptyClosePseudoConsole")
	if err := errors.Join(err1, err2, err3); err != nil {
		d.Release()
		return err
	}
	backendMu.Lock()
	bundled, procCreate, procResize, procClose, bundledDir = d, c, r, cl, dir
	backendLabel = "bundled"
	backendMu.Unlock()
	return nil
}

// UseSystem switches back to the ConPTY built into Windows.
func UseSystem() {
	backendMu.Lock()
	bundled, procCreate, procResize, procClose = nil, nil, nil, nil
	backendLabel = "system"
	backendMu.Unlock()
}

// Backend reports "bundled" or "system".
func Backend() string {
	backendMu.RLock()
	defer backendMu.RUnlock()
	return backendLabel
}

func packCoord(c windows.Coord) uintptr {
	return uintptr(uint32(uint16(c.X)) | uint32(uint16(c.Y))<<16)
}

// hpcon remembers which implementation created a handle, so a backend
// switch never sends a handle to the wrong DLL.
type hpcon struct {
	h       windows.Handle
	bundled bool
	resize  *windows.Proc
	close   *windows.Proc
}

func createPseudoConsole(size windows.Coord, in, out windows.Handle) (hpcon, error) {
	backendMu.RLock()
	create, resize, closeP := procCreate, procResize, procClose
	backendMu.RUnlock()
	var h windows.Handle
	if create == nil {
		err := windows.CreatePseudoConsole(size, in, out, 0, &h)
		return hpcon{h: h}, err
	}
	r, _, _ := create.Call(packCoord(size), uintptr(in), uintptr(out), 0, uintptr(unsafe.Pointer(&h)))
	if r != 0 {
		return hpcon{}, windows.Errno(r)
	}
	return hpcon{h: h, bundled: true, resize: resize, close: closeP}, nil
}

func (p hpcon) resizeTo(size windows.Coord) error {
	if !p.bundled {
		return windows.ResizePseudoConsole(p.h, size)
	}
	if r, _, _ := p.resize.Call(uintptr(p.h), packCoord(size)); r != 0 {
		return windows.Errno(r)
	}
	return nil
}

func (p hpcon) closePC() {
	if !p.bundled {
		windows.ClosePseudoConsole(p.h)
		return
	}
	p.close.Call(uintptr(p.h))
}
