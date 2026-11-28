// Package uninstall removes everything WTerm leaves on a machine: its data
// and settings folders, WebView2's cache, the notification registration and,
// if asked, the program file itself.
//
// Files in use while WTerm runs (the extracted ConPTY, WebView2's cache)
// cannot be deleted from inside, so Start writes a small PowerShell script
// to %TEMP%, starts it hidden and detached, and the caller quits. The script
// waits for WTerm to exit, deletes, logs what it did to
// %TEMP%\wterm-uninstall.log and finally deletes itself.
package uninstall

import (
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// Item is one thing the uninstaller removes.
type Item struct {
	Label  string `json:"label"`
	Path   string `json:"path"` // file, folder, or HKCU\... registry key
	Bytes  int64  `json:"bytes"`
	Exists bool   `json:"exists"`
	User   bool   `json:"user"` // settings / command history (kept with keepUserData)
	Key    bool   `json:"key"`  // a registry key (under HKEY_CURRENT_USER)
}

// Plan describes what an uninstall removes.
type Plan struct {
	Items  []Item `json:"items"`
	Exe    string `json:"exe"`
	Others int    `json:"others"` // other running wterm.exe processes
	Test   bool   `json:"test"`   // WTERM_DATA_DIR is set: only that folder is touched
}

// Paths WTerm uses (see app.go): data and config folders, overridable for tests.
type Paths struct {
	Data   string // %LOCALAPPDATA%\WTerm
	Config string // folder of config.json: %APPDATA%\WTerm
	Exe    string // the running wterm.exe
	Test   bool   // test mode: registry and WebView2's shared cache are left alone
}

const (
	appKey      = `Software\Classes\AppUserModelId\WTerm`
	notifyKey   = `Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\WTerm`
	historyGlob = "history.db*"
	bom         = string(rune(0xFEFF)) // UTF-8 BOM: Windows PowerShell 5.1 then reads the script as UTF-8
)

// webviewDir is where Wails keeps WebView2's profile: %APPDATA%\<exe name>.
func webviewDir(exe string) string {
	return filepath.Join(os.Getenv("APPDATA"), filepath.Base(exe))
}

// Make lists everything that would be removed.
func Make(p Paths) Plan {
	plan := Plan{Exe: p.Exe, Test: p.Test, Others: otherInstances(p.Exe)}
	add := func(label, path string, user bool) {
		n, ok := size(path)
		plan.Items = append(plan.Items, Item{Label: label, Path: path, Bytes: n, Exists: ok, User: user})
	}
	add("设置", filepath.Join(p.Config, "config.json"), true)
	hist, _ := filepath.Glob(filepath.Join(p.Data, historyGlob))
	var histBytes int64
	for _, h := range hist {
		if s, ok := size(h); ok {
			histBytes += s
		}
	}
	plan.Items = append(plan.Items, Item{Label: "命令历史", Path: filepath.Join(p.Data, "history.db"), Bytes: histBytes, Exists: len(hist) > 0, User: true})
	if safeDir(p.Data) {
		add("内置 ConPTY、shell 集成脚本、图标和日志", p.Data, false)
	}
	if p.Config != p.Data && safeDir(p.Config) {
		add("设置文件夹", p.Config, false)
	}
	if !p.Test && p.Exe != "" && safeDir(webviewDir(p.Exe)) {
		add("界面缓存（WebView2）", webviewDir(p.Exe), false)
		for _, k := range []string{appKey, notifyKey} {
			plan.Items = append(plan.Items, Item{Label: "通知注册（注册表）", Path: `HKCU\` + k, Exists: keyExists(k), Key: true})
		}
	}
	return plan
}

// Start launches the detached cleanup script for plan. keepUserData keeps
// the settings and command history; removeExe also deletes the program
// file. waitPid is the WTerm process to wait for (0 = do not wait).
func Start(plan Plan, keepUserData, removeExe bool, waitPid int) (logPath string, err error) {
	script, logPath := buildScript(plan, keepUserData, removeExe, waitPid)
	f, err := os.CreateTemp("", "wterm-uninstall-*.ps1")
	if err != nil {
		return "", err
	}
	// UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII paths right.
	if _, err := f.WriteString(bom + script); err != nil {
		f.Close()
		return "", err
	}
	f.Close()
	cmd := exec.Command(powershell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden", "-File", f.Name())
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW | windows.CREATE_BREAKAWAY_FROM_JOB,
	}
	if err := cmd.Start(); err != nil {
		// Breakaway is refused inside some job objects: try without it.
		cmd.SysProcAttr.CreationFlags &^= windows.CREATE_BREAKAWAY_FROM_JOB
		cmd = exec.Command(cmd.Path, cmd.Args[1:]...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW}
		if err := cmd.Start(); err != nil {
			os.Remove(f.Name())
			return "", err
		}
	}
	cmd.Process.Release()
	return logPath, nil
}

// Run does the same cleanup in the foreground and waits for it (command
// line use, WTerm's window not running); it returns the script's log.
func Run(plan Plan, keepUserData, removeExe bool) (string, error) {
	script, logPath := buildScript(plan, keepUserData, removeExe, 0)
	f, err := os.CreateTemp("", "wterm-uninstall-*.ps1")
	if err != nil {
		return "", err
	}
	f.WriteString(bom + script)
	f.Close()
	cmd := exec.Command(powershell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", f.Name())
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	err = cmd.Run()
	b, _ := os.ReadFile(logPath)
	return string(b), err
}

func powershell() string {
	p := filepath.Join(os.Getenv("SystemRoot"), `System32\WindowsPowerShell\v1.0\powershell.exe`)
	if _, err := os.Stat(p); err == nil {
		return p
	}
	return "powershell.exe"
}

// q quotes s as a PowerShell single-quoted literal.
func q(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func buildScript(plan Plan, keepUserData, removeExe bool, waitPid int) (script, logPath string) {
	logPath = filepath.Join(os.TempDir(), "wterm-uninstall.log")
	var targets, keys []string
	for _, it := range plan.Items {
		switch {
		case it.Key:
			keys = append(keys, `HKCU:\`+strings.TrimPrefix(it.Path, `HKCU\`))
		case it.User:
			// Inside the data/config folders; handled with the folders below.
		default:
			targets = append(targets, it.Path)
		}
	}
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\r\n", a...) }
	w(`$ErrorActionPreference = 'SilentlyContinue'`)
	w(`$log = %s`, q(logPath))
	w(`function L($m) { Add-Content -LiteralPath $log -Value ('{0:HH:mm:ss} {1}' -f (Get-Date), $m) -Encoding UTF8 }`)
	w(`Set-Content -LiteralPath $log -Value ('WTerm uninstall ' + (Get-Date)) -Encoding UTF8`)
	if waitPid > 0 {
		w(`$p = Get-Process -Id %d; if ($p) { L 'waiting for WTerm to exit'; [void]$p.WaitForExit(60000) }`, waitPid)
	}
	// Its WebView2 and console host processes go away a moment later.
	w(`Start-Sleep -Milliseconds 1500`)
	// Delete with retries: files may still be held for a moment.
	w(`function Remove-WTermPath($path, $keep) {`)
	w(`  if (-not (Test-Path -LiteralPath $path)) { L ('not there: ' + $path); return }`)
	w(`  for ($i = 0; $i -lt 30; $i++) {`)
	w(`    if ($keep -and (Test-Path -LiteralPath $path -PathType Container)) {`)
	w(`      Get-ChildItem -LiteralPath $path -Force | Where-Object { $n = $_.Name; -not ($keep | Where-Object { $n -like $_ }) } | Remove-Item -Recurse -Force`)
	w(`      $left = @(Get-ChildItem -LiteralPath $path -Force | Where-Object { $n = $_.Name; -not ($keep | Where-Object { $n -like $_ }) })`)
	w(`      if ($left.Count -eq 0) { L ('cleaned (kept ' + ($keep -join ', ') + '): ' + $path); return }`)
	w(`    } else {`)
	w(`      Remove-Item -LiteralPath $path -Recurse -Force`)
	w(`      if (-not (Test-Path -LiteralPath $path)) { L ('removed: ' + $path); return }`)
	w(`    }`)
	w(`    Start-Sleep -Milliseconds 500`)
	w(`  }`)
	w(`  L ('FAILED (in use?): ' + $path)`)
	w(`}`)
	keep := "$null"
	if keepUserData {
		keep = "@('config.json', 'history.db*')"
	}
	for _, t := range targets {
		w(`Remove-WTermPath %s %s`, q(t), keep)
	}
	for _, k := range keys {
		w(`if (Test-Path -LiteralPath %s) { Remove-Item -LiteralPath %s -Recurse -Force; L ('removed: ' + %s) }`, q(k), q(k), q(k))
	}
	if removeExe && plan.Exe != "" {
		w(`Remove-WTermPath %s $null`, q(plan.Exe))
	}
	w(`L 'done'`)
	w(`Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force`)
	return b.String(), logPath
}

// safeDir guards against ever deleting a broad folder: the path must be
// absolute, and neither a drive root nor one of the user's base folders.
func safeDir(path string) bool {
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	clean := strings.TrimRight(strings.ToLower(filepath.Clean(path)), `\`)
	if len(clean) <= 3 { // "c:" or "c:\"
		return false
	}
	for _, env := range []string{"APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"} {
		if v := os.Getenv(env); v != "" && clean == strings.TrimRight(strings.ToLower(filepath.Clean(v)), `\`) {
			return false
		}
	}
	return true
}

// size returns the total size of a file or folder and whether it exists.
func size(path string) (int64, bool) {
	st, err := os.Stat(path)
	if err != nil {
		return 0, false
	}
	if !st.IsDir() {
		return st.Size(), true
	}
	var n int64
	filepath.WalkDir(path, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if i, err := d.Info(); err == nil {
				n += i.Size()
			}
		}
		return nil
	})
	return n, true
}

func keyExists(path string) bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, path, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	k.Close()
	return true
}

// otherInstances counts running wterm.exe processes other than this one
// (they would hold the files open).
func otherInstances(exe string) int {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(snap)
	self := windows.GetCurrentProcessId()
	name := strings.ToLower(filepath.Base(exe))
	n := 0
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if e.ProcessID != self && strings.ToLower(windows.UTF16ToString(e.ExeFile[:])) == name {
			n++
		}
	}
	return n
}
