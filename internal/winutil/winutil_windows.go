// Package winutil holds small Win32 helpers for the app window.
package winutil

import (
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32            = windows.NewLazySystemDLL("user32.dll")
	procFlashWindowEx = user32.NewProc("FlashWindowEx")
)

var (
	enumMu    sync.Mutex
	enumFound windows.HWND
	enumSelf  = windows.GetCurrentProcessId()
	// Created once: callbacks from syscall.NewCallback are never freed and
	// their number is capped, so one must not be made per call.
	enumCB = syscall.NewCallback(func(h windows.HWND, _ uintptr) uintptr {
		var pid uint32
		windows.GetWindowThreadProcessId(h, &pid)
		if pid == enumSelf && windows.IsWindowVisible(h) {
			enumFound = h
			return 0 // stop
		}
		return 1
	})
	cachedMain windows.HWND
)

// MainWindow returns the first visible top-level window of this process
// (the app has exactly one).
func MainWindow() windows.HWND {
	enumMu.Lock()
	defer enumMu.Unlock()
	if cachedMain != 0 && windows.IsWindowVisible(cachedMain) {
		return cachedMain
	}
	enumFound = 0
	windows.EnumWindows(enumCB, nil)
	cachedMain = enumFound
	return enumFound
}

// IsForeground reports whether our window has the keyboard focus.
func IsForeground() bool {
	h := MainWindow()
	return h != 0 && windows.GetForegroundWindow() == h
}

type flashInfo struct {
	cbSize    uint32
	hwnd      windows.HWND
	dwFlags   uint32
	uCount    uint32
	dwTimeout uint32
}

const (
	flashwAll       = 0x3
	flashwTimerNoFG = 0xC
)

// Flash flashes the taskbar button until the window comes to the foreground.
// No-op when the window already is in the foreground.
func Flash() {
	h := MainWindow()
	if h == 0 || windows.GetForegroundWindow() == h {
		return
	}
	fi := flashInfo{hwnd: h, dwFlags: flashwAll | flashwTimerNoFG}
	fi.cbSize = uint32(unsafe.Sizeof(fi))
	procFlashWindowEx.Call(uintptr(unsafe.Pointer(&fi)))
}

var (
	procShowWindow          = user32.NewProc("ShowWindow")
	procIsIconic            = user32.NewProc("IsIconic")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
)

// BringToFront restores the main window if minimized and focuses it. After a
// toast click Windows lets the activated app take the foreground.
func BringToFront() {
	h := MainWindow()
	if h == 0 {
		return
	}
	if r, _, _ := procIsIconic.Call(uintptr(h)); r != 0 {
		procShowWindow.Call(uintptr(h), 9) // SW_RESTORE
	}
	procSetForegroundWindow.Call(uintptr(h))
}

// Open opens a file with its associated program, falling back to Notepad.
func Open(path string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, _ := windows.UTF16PtrFromString(path)
	if err := windows.ShellExecute(0, verb, file, nil, nil, windows.SW_SHOWNORMAL); err == nil {
		return nil
	}
	notepad, _ := windows.UTF16PtrFromString("notepad.exe")
	return windows.ShellExecute(0, verb, notepad, file, nil, windows.SW_SHOWNORMAL)
}
