package main

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"time"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/sys/windows"

	"wterm/internal/complete"
	"wterm/internal/config"
	"wterm/internal/history"
	"wterm/internal/notify"
	"wterm/internal/session"
	"wterm/internal/stats"
	"wterm/internal/transport"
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
			log.Printf("history disabled: %v", err)
		}
	}
	env := map[string]string{
		"TERM_PROGRAM":         "WTerm",
		"TERM_PROGRAM_VERSION": "0.3.0",
		"COLORTERM":            "truecolor",
	}
	if os.Getenv("WTERM_STRESS") != "" {
		env["WTERM_NO_SHELL_HISTORY"] = "1" // self-test / stress runs: keep the user's shell history clean
	}
	cfgStore, err := config.Open(configPath())
	if err != nil {
		log.Printf("config: %v", err)
	}
	cfg, _ := cfgStore.Get()
	backend, cerr := setupConpty(cfg.Conpty)
	if cerr != nil {
		log.Printf("bundled conpty unavailable, using Windows' own: %v", cerr)
	}
	mgr := session.NewManager(hub, hist, cfg.DefaultShell, env)
	hub.SetManager(mgr)
	eng, err := complete.New(hist)
	if err != nil {
		log.Printf("completion disabled: %v", err)
	}
	if eng != nil {
		for _, s := range mgr.Shells() {
			if s.Kind == "powershell" {
				eng.WarmPowerShell() // TabExpansion2 loads modules on first use (~1s)
				break
			}
		}
	}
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
	return ConfigInfo{Config: saved, Path: a.cfg.Path}, nil
}

// ResetConfig restores all settings to their defaults.
func (a *App) ResetConfig() (ConfigInfo, error) {
	saved, err := a.cfg.Save(config.Default(), true)
	if err != nil {
		return a.GetConfig(), err
	}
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

// Complete returns completions and the history prediction for a prompt line.
func (a *App) Complete(req complete.Request) complete.Response {
	if a.eng == nil {
		return complete.Response{}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	return a.eng.Complete(ctx, req)
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.cfg.Watch(time.Second, func(c config.Config, e string) {
		wruntime.EventsEmit(ctx, "config", ConfigInfo{Config: c, Error: e, Path: a.cfg.Path})
	})
	// Windows toast notifications; a click brings WTerm forward and the
	// frontend switches to the pane that asked for attention.
	go func() {
		icon, err := writeAppIcon()
		if err != nil {
			log.Printf("notification icon: %v", err)
		}
		err = notify.Init(icon, func(args string) {
			winutil.BringToFront()
			wruntime.WindowShow(ctx)
			wruntime.EventsEmit(ctx, "notify:activate", args)
		})
		if err != nil {
			log.Printf("windows notifications unavailable: %v", err)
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
