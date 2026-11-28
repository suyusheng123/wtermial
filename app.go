package main

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"time"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/sys/windows"

	"wterm/internal/applog"
	"wterm/internal/complete"
	"wterm/internal/config"
	"wterm/internal/history"
	"wterm/internal/notify"
	"wterm/internal/pty"
	"wterm/internal/session"
	"wterm/internal/stats"
	"wterm/internal/transport"
	"wterm/internal/uninstall"
	"wterm/internal/winutil"
)

// App is bound to the frontend for low-frequency control calls. All terminal
// I/O goes through the binary WebSocket served by transport.Hub.
type App struct {
	ctx  context.Context
	hub  *transport.Hub
	mgr  *session.Manager
	hist *history.Store
	eng  *complete.Engine
	cfg  *config.Store
	// conpty: "bundled" or "system" (see setupConpty)
	conpty string
}

// Endpoint tells the frontend where the PTY WebSocket lives.
type Endpoint struct {
	URL         string `json:"url"`
	Token       string `json:"token"`
	BuildNumber uint32 `json:"buildNumber"` // ConPTY generation, for xterm's windowsPty option
	Conpty      string `json:"conpty"`      // "bundled" or "system"
	ConptyInfo  string `json:"conptyInfo"`  // human-readable description
}

// SessionInfo is returned when a session is created.
type SessionInfo struct {
	ID      uint32 `json:"id"`
	ShellID string `json:"shellId"`
}

// dataDir is where WTerm keeps its state (WTERM_DATA_DIR overrides it, e.g.
// so stress runs don't pollute the real history).
func dataDir() string {
	if d := os.Getenv("WTERM_DATA_DIR"); d != "" {
		return d
	}
	return filepath.Join(os.Getenv("LOCALAPPDATA"), "WTerm")
}

func NewApp() *App {
	hub := transport.NewHub()
	if err := hub.Start(); err != nil {
		panic(err)
	}
	var hist *history.Store
	if err := os.MkdirAll(dataDir(), 0o755); err == nil {
		if h, err := history.Open(filepath.Join(dataDir(), "history.db")); err == nil {
			hist = h
		} else {
			applog.Warn("history disabled: %v", err)
		}
	}
	env := map[string]string{
		"TERM_PROGRAM":         "WTerm",
		"TERM_PROGRAM_VERSION": appVersion,
		"COLORTERM":            "truecolor",
	}
	if os.Getenv("WTERM_STRESS") != "" {
		env["WTERM_NO_SHELL_HISTORY"] = "1" // self-test / stress runs: keep the user's shell history clean
	}
	cfgStore, err := config.Open(configPath())
	if err != nil {
		applog.Error("config: %v", err)
	}
	cfg, _ := cfgStore.Get()
	if l := applog.Default(); l != nil {
		l.SetLevel(applog.ParseLevel(cfg.LogLevel))
	}
	backend, cerr := setupConpty(cfg.Conpty)
	if cerr != nil {
		applog.Warn("bundled conpty unavailable, using Windows' own: %v", cerr)
	}
	mgr := session.NewManager(hub, hist, cfg.DefaultShell, env)
	mgr.SetForeground(winutil.IsForeground)
	mgr.SetTrim(cfg.MemoryTrim != "off")
	hub.SetManager(mgr)
	eng, err := complete.New(hist)
	if err != nil {
		applog.Warn("completion disabled: %v", err)
	}
	// The TabExpansion2 helper starts on the first PowerShell completion
	// request rather than at startup, and stops again when idle.
	return &App{hub: hub, mgr: mgr, hist: hist, eng: eng, cfg: cfgStore, conpty: backend}
}

// configPath: %APPDATA%\WTerm\config.json (inside WTERM_DATA_DIR for tests).
func configPath() string {
	if d := os.Getenv("WTERM_DATA_DIR"); d != "" {
		return filepath.Join(d, "config.json")
	}
	return filepath.Join(os.Getenv("APPDATA"), "WTerm", "config.json")
}

// ConfigInfo is the current settings plus where they live.
type ConfigInfo struct {
	Config config.Config `json:"config"`
	Error  string        `json:"error"` // parse error of the file on disk ("" = ok)
	Path   string        `json:"path"`
}

// GetConfig returns the current settings. Changes on disk are pushed to the
// frontend as a "config" event.
func (a *App) GetConfig() ConfigInfo {
	c, e := a.cfg.Get()
	return ConfigInfo{Config: c, Error: e, Path: a.cfg.Path}
}

// WriteConfigForTest replaces the settings file (self-test mode only), to
// exercise the real file -> watcher -> event -> UI path.
func (a *App) WriteConfigForTest(content string) error {
	if os.Getenv("WTERM_STRESS") == "" || os.Getenv("WTERM_DATA_DIR") == "" {
		return errors.New("only available in self-test mode with WTERM_DATA_DIR")
	}
	return os.WriteFile(a.cfg.Path, []byte(content), 0o644)
}

// SaveConfig stores settings edited in the settings window and returns them
// normalized (out-of-range values clamped). force overwrites a settings
// file that currently has a syntax error.
func (a *App) SaveConfig(c config.Config, force bool) (ConfigInfo, error) {
	saved, err := a.cfg.Save(c, force)
	if errors.Is(err, config.ErrFileBroken) {
		return a.GetConfig(), errors.New("设置文件里有手动编辑造成的语法错误，为避免覆盖你的修改，没有保存")
	}
	if err != nil {
		return a.GetConfig(), err
	}
	a.applyConfig(saved)
	return ConfigInfo{Config: saved, Path: a.cfg.Path}, nil
}

// applyConfig applies the settings the backend itself acts on.
func (a *App) applyConfig(c config.Config) {
	a.mgr.SetTrim(c.MemoryTrim != "off")
	if l := applog.Default(); l != nil {
		l.SetLevel(applog.ParseLevel(c.LogLevel))
	}
}

// LogDirs tells the settings window where the logs are.
type LogDirs struct {
	Log   string `json:"log"`
	Panic string `json:"panic"`
}

// GetLogDirs returns the runtime log and panic report folders.
func (a *App) GetLogDirs() LogDirs { return LogDirs{Log: logDir(), Panic: panicDir()} }

// OpenLogDir opens the runtime log folder in Explorer.
func (a *App) OpenLogDir() error { return openDir(logDir()) }

// OpenPanicDir opens the panic report folder in Explorer.
func (a *App) OpenPanicDir() error { return openDir(panicDir()) }

func openDir(d string) error {
	if err := os.MkdirAll(d, 0o755); err != nil {
		return err
	}
	return winutil.Open(d)
}

// CrashReports lists the panic reports an earlier run left behind (found at
// this start), so the frontend can point the user to them once.
func (a *App) CrashReports() []string {
	if panicLog == nil {
		return nil
	}
	return panicLog.Found
}

// LogFrontend writes a frontend message (uncaught errors) to the runtime
// log. level: "info", "warn" or "error".
func (a *App) LogFrontend(level, msg string) {
	if len(msg) > 8<<10 {
		msg = msg[:8<<10] + " …(truncated)"
	}
	if l := applog.Default(); l != nil {
		l.Log(applog.ParseLevel(level), "[ui] "+msg)
	}
}

// ResetConfig restores all settings to their defaults.
func (a *App) ResetConfig() (ConfigInfo, error) {
	saved, err := a.cfg.Save(config.Default(), true)
	if err != nil {
		return a.GetConfig(), err
	}
	a.applyConfig(saved)
	return ConfigInfo{Config: saved, Path: a.cfg.Path}, nil
}

// ListFonts returns installed font families (for the settings window).
func (a *App) ListFonts() []string { return winutil.FontFamilies() }

// OpenConfig opens the settings file in its default editor.
func (a *App) OpenConfig() error { return winutil.Open(a.cfg.Path) }

// Attention flashes the taskbar button when the window is in the background.
func (a *App) Attention() { winutil.Flash() }

// IsForeground reports whether the WTerm window has the keyboard focus.
func (a *App) IsForeground() bool { return winutil.IsForeground() }

// uninstallPaths are the places WTerm writes to (see dataDir/configPath).
func uninstallPaths() uninstall.Paths {
	exe, _ := os.Executable()
	return uninstall.Paths{
		Data:   dataDir(),
		Config: filepath.Dir(configPath()),
		Exe:    exe,
		Test:   os.Getenv("WTERM_DATA_DIR") != "",
	}
}

// UninstallInfo lists what uninstalling would remove (for the confirmation).
func (a *App) UninstallInfo() uninstall.Plan { return uninstall.Make(uninstallPaths()) }

// Uninstall starts the cleanup and quits WTerm; the cleanup finishes once
// this process has exited. keepUserData keeps settings and command history.
func (a *App) Uninstall(keepUserData, removeExe bool) (string, error) {
	plan := uninstall.Make(uninstallPaths())
	if plan.Others > 0 {
		return "", fmt.Errorf("还有 %d 个 WTerm 窗口在运行，请先关闭它们", plan.Others)
	}
	logPath, err := uninstall.Start(plan, keepUserData, removeExe, os.Getpid())
	if err != nil {
		return "", err
	}
	go func() {
		time.Sleep(400 * time.Millisecond)
		a.mgr.Shutdown()
		wruntime.Quit(a.ctx)
	}()
	return logPath, nil
}

// LogTuiEdit appends one diagnostic record of deleting a selection inside a
// program's input (tui-edit.log in the data folder, kept under ~256 KB).
func (a *App) LogTuiEdit(text string) {
	p := filepath.Join(dataDir(), "tui-edit.log")
	if st, err := os.Stat(p); err == nil && st.Size() > 256<<10 {
		os.Rename(p, p+".old")
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintf(f, "=== %s\n%s\n", time.Now().Format("2006-01-02 15:04:05"), text)
}

// Complete returns completions and the history prediction for a prompt line.
func (a *App) Complete(req complete.Request) complete.Response {
	if a.eng == nil {
		return complete.Response{}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	return a.eng.Complete(ctx, req)
}

// uiTrimLoop hands the memory of WebView2 and of WTerm itself back to
// Windows once the window has been in the background for a few seconds,
// once per background period. Never while WTerm is in the foreground: a
// window resize there touches nearly all of WebView2's memory at once
// (xterm reflows the whole scrollback, the GPU process reallocates its
// surfaces), and faulting all of that back in stalls the terminal.
func (a *App) uiTrimLoop() {
	const background = 8 * time.Second
	var bgSince time.Time
	trimmed := false
	for range time.Tick(2 * time.Second) {
		if winutil.IsForeground() {
			bgSince, trimmed = time.Time{}, false
			continue
		}
		if bgSince.IsZero() {
			bgSince = time.Now()
		}
		if trimmed || time.Since(bgSince) < background || !a.mgr.TrimEnabled() {
			continue
		}
		trimmed = true
		debug.FreeOSMemory()
		pty.TrimProcess(windows.GetCurrentProcessId())
		for _, pid := range pty.Descendants(windows.GetCurrentProcessId(), func(n string) bool { return n == "msedgewebview2.exe" }) {
			pty.TrimProcess(pid)
		}
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	go a.uiTrimLoop()
	a.cfg.Watch(time.Second, func(c config.Config, e string) {
		a.applyConfig(c)
		wruntime.EventsEmit(ctx, "config", ConfigInfo{Config: c, Error: e, Path: a.cfg.Path})
	})
	// Windows toast notifications; a click brings WTerm forward and the
	// frontend switches to the pane that asked for attention.
	go func() {
		icon, err := writeAppIcon()
		if err != nil {
			applog.Warn("notification icon: %v", err)
		}
		err = notify.Init(icon, func(args string) {
			winutil.BringToFront()
			wruntime.WindowShow(ctx)
			wruntime.EventsEmit(ctx, "notify:activate", args)
		})
		if err != nil {
			applog.Warn("windows notifications unavailable: %v", err)
		}
	}()
}

//go:embed build/appicon.png
var appIconPNG []byte

// writeAppIcon puts the app icon where Windows can show it on toasts.
func writeAppIcon() (string, error) {
	p := filepath.Join(dataDir(), "wterm.png")
	if cur, err := os.ReadFile(p); err == nil && bytes.Equal(cur, appIconPNG) {
		return p, nil
	}
	if err := os.MkdirAll(dataDir(), 0o755); err != nil {
		return "", err
	}
	return p, os.WriteFile(p, appIconPNG, 0o644)
}

// SystemNotify shows a Windows notification (bottom-right corner). sid is
// the session to switch to when the user clicks it.
func (a *App) SystemNotify(title, body string, sid uint32) error {
	if os.Getenv("WTERM_STRESS") != "" && os.Getenv("WTERM_TEST_TOASTS") == "" {
		return nil // automated runs: don't pop real notifications on the desktop
	}
	return notify.Show(notify.Toast{Title: title, Body: body, Args: strconv.FormatUint(uint64(sid), 10)})
}

func (a *App) shutdown(context.Context) {
	a.cfg.Close()
	a.mgr.Shutdown()
	if a.eng != nil {
		a.eng.Close()
	}
	if a.hist != nil {
		a.hist.Close()
	}
}

// SearchHistory queries the command history (newest first, duplicates collapsed).
func (a *App) SearchHistory(q history.Query) ([]history.Entry, error) {
	if a.hist == nil {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return a.hist.Search(ctx, q)
}

// DeleteHistory removes one history entry.
func (a *App) DeleteHistory(id int64) error {
	if a.hist == nil {
		return nil
	}
	return a.hist.Delete(context.Background(), id)
}

// GetEndpoint returns the WebSocket URL and token.
func (a *App) GetEndpoint() Endpoint {
	_, _, build := windows.RtlGetNtVersionNumbers()
	info := fmt.Sprintf("Windows 内置（build %d）", build)
	if a.conpty == "bundled" {
		// xterm.js keys reflow and its old-ConPTY wrapping workarounds off
		// the build number (>= 21376 means a modern ConPTY). The bundled
		// ConPTY is modern regardless of the Windows version.
		if build < 22621 {
			build = 22621
		}
		info = "内置新版 " + conptyVersion
	}
	return Endpoint{URL: a.hub.URL, Token: a.hub.Token, BuildNumber: build, Conpty: a.conpty, ConptyInfo: info}
}

// ListShells returns the shells detected on this machine (first = default).
func (a *App) ListShells() []session.Shell { return a.mgr.Shells() }

// CreateSession starts a shell owned by the given frontend client. The
// frontend must send an attach frame before output starts flowing.
func (a *App) CreateSession(clientID, shellID string, cols, rows int, dir string) (SessionInfo, error) {
	s, err := a.mgr.Create(clientID, shellID, cols, rows, dir)
	if err != nil {
		return SessionInfo{}, err
	}
	return SessionInfo{ID: s.ID, ShellID: s.ShellID}, nil
}

// CloseSession terminates a session.
func (a *App) CloseSession(id uint32) { a.mgr.Close(id) }

// CloseAllSessions terminates all sessions of a client (used on page unload).
func (a *App) CloseAllSessions(clientID string) { a.mgr.CloseAll(clientID) }

// Stats reports memory usage for the stress harness.
func (a *App) Stats() map[string]any {
	s := stats.Take()
	return map[string]any{"mem": s, "sessions": a.mgr.Count()}
}

// StressConfig returns the JSON options from WTERM_STRESS ("" when not in
// stress mode). The frontend then runs the harness on startup.
func (a *App) StressConfig() string { return os.Getenv("WTERM_STRESS") }

// ReportStress writes the harness result to WTERM_STRESS_OUT and quits.
func (a *App) ReportStress(result string) error {
	out := os.Getenv("WTERM_STRESS_OUT")
	if out == "" {
		out = "stress-result.json"
	}
	err := os.WriteFile(out, []byte(result), 0o644)
	if a.ctx != nil {
		go wruntime.Quit(a.ctx)
	}
	return err
}

// ToolPath returns the absolute path of a helper executable shipped next to
// the app (or in ./build/tools during development), "" if missing.
func (a *App) ToolPath(name string) string {
	exe, _ := os.Executable()
	wd, _ := os.Getwd()
	for _, dir := range []string{filepath.Dir(exe), filepath.Join(wd, "build", "tools")} {
		p := filepath.Join(dir, name+".exe")
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}
