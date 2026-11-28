package main

import (
	"fmt"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"

	"wterm/internal/uninstall"
)

// Command line:  wterm.exe --uninstall [--keep-data] [--keep-exe] [--yes]
// Removes WTerm from this machine without opening its window (useful when
// it does not start). --keep-data keeps settings and command history,
// --keep-exe keeps the program file, --yes skips the confirmation.
func hasArg(name string) bool {
	for _, a := range os.Args[1:] {
		if strings.EqualFold(a, name) {
			return true
		}
	}
	return false
}

var procMessageBox = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW")

const (
	mbOK          = 0x0
	mbOKCancel    = 0x1
	mbIconWarning = 0x30
	mbIconInfo    = 0x40
	idOK          = 1
)

func messageBox(text string, flags uintptr) int {
	t, _ := windows.UTF16PtrFromString(text)
	c, _ := windows.UTF16PtrFromString("卸载 WTerm")
	r, _, _ := procMessageBox.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), flags)
	return int(r)
}

func cliUninstall() {
	keepData, keepExe, yes := hasArg("--keep-data"), hasArg("--keep-exe"), hasArg("--yes")
	plan := uninstall.Make(uninstallPaths())
	if plan.Others > 0 {
		if !yes {
			messageBox(fmt.Sprintf("还有 %d 个 WTerm 窗口在运行，请先关闭它们再卸载。", plan.Others), mbOK|mbIconWarning)
		}
		os.Exit(2)
	}
	if !yes {
		var b strings.Builder
		b.WriteString("将删除：\n\n")
		for _, it := range plan.Items {
			if !it.Exists || (keepData && it.User) {
				continue
			}
			fmt.Fprintf(&b, "• %s\n   %s\n", it.Label, it.Path)
		}
		if !keepExe {
			fmt.Fprintf(&b, "• 程序文件\n   %s\n", plan.Exe)
		}
		if keepData {
			b.WriteString("\n保留设置和命令历史。")
		}
		b.WriteString("\n删除后无法恢复。继续吗？")
		if messageBox(b.String(), mbOKCancel|mbIconWarning) != idOK {
			os.Exit(1)
		}
	}
	logPath, err := uninstall.Start(plan, keepData, !keepExe, os.Getpid())
	if err != nil {
		if !yes {
			messageBox("无法开始卸载："+err.Error(), mbOK|mbIconWarning)
		}
		os.Exit(3)
	}
	if !yes {
		messageBox("卸载已开始，几秒内完成。\n记录保存在："+logPath, mbOK|mbIconInfo)
	}
	os.Exit(0)
}
