// Package config loads WTerm's settings from a JSON file and reloads them
// when the file changes.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Config is the user-editable settings file. Missing fields keep defaults.
type Config struct {
	FontFamily  string  `json:"fontFamily"`
	FontSize    int     `json:"fontSize"`
	LineHeight  float64 `json:"lineHeight"`
	CursorStyle string  `json:"cursorStyle"` // bar | block | underline
	CursorBlink bool    `json:"cursorBlink"`
	// Theme is a built-in ("dark", "light", "contrast") or a key of Themes.
	Theme  string                       `json:"theme"`
	Themes map[string]map[string]string `json:"themes"`

	Scrollback   int    `json:"scrollback"`
	DefaultShell string `json:"defaultShell"` // shell id: powershell, pwsh, cmd, gitbash, wsl
	// Conpty: "bundled" (the newer ConPTY shipped with WTerm, default) or
	// "system" (the one built into Windows). Takes effect after a restart.
	Conpty string `json:"conpty"`
	// Renderer: "auto" (WebGL, except on virtual / software GPUs where it
	// costs far more CPU than drawing with the DOM), "webgl" or "dom".
	Renderer string `json:"renderer"`
	// MemoryTrim: "auto" hands idle processes' memory back to Windows (the
	// shells, background tabs, and WebView2 while WTerm is in the
	// background); "off" never trims.
	MemoryTrim string `json:"memoryTrim"`
	// LogLevel: lowest level written to the runtime log ("info", "warn",
	// "error").
	LogLevel     string `json:"logLevel"`
	CopyOnSelect bool   `json:"copyOnSelect"`
	PasteWarning bool   `json:"pasteWarning"` // confirm multi-line pastes at a prompt

	Completion    Completion    `json:"completion"`
	Notifications Notifications `json:"notifications"`
}

// Completion settings.
type Completion struct {
	Enabled bool `json:"enabled"` // suggestion list
	Ghost   bool `json:"ghost"`   // grey history prediction
	// AutoPopup opens the list while typing; off = only Ctrl+Space opens it,
	// so ↑/↓ always browse the shell history.
	AutoPopup bool `json:"autoPopup"`
}

// Notifications settings.
type Notifications struct {
	Bell bool `json:"bell"` // BEL in a tab you are not looking at
	OSC  bool `json:"osc"`  // OSC 9 / OSC 777 messages from programs (e.g. Claude Code)
	// LongCommandSeconds: notify when a command that ran at least this long
	// finishes while you are looking elsewhere (0 = off).
	LongCommandSeconds int  `json:"longCommandSeconds"`
	FlashTaskbar       bool `json:"flashTaskbar"`
	// System shows Windows notifications (bottom-right, Action Center) while
	// WTerm is not the focused window; otherwise notices stay inside WTerm.
	System bool `json:"system"`
}

// Default returns the built-in settings.
func Default() Config {
	return Config{
		FontFamily:   "'Cascadia Mono', 'Cascadia Code', Consolas, 'Microsoft YaHei Mono', 'Microsoft YaHei', monospace",
		FontSize:     14,
		LineHeight:   1.15,
		CursorStyle:  "bar",
		CursorBlink:  true,
		Theme:        "dark",
		Themes:       map[string]map[string]string{},
		Scrollback:   10000,
		DefaultShell: "",
		Conpty:       "bundled",
		Renderer:     "auto",
		MemoryTrim:   "auto",
		LogLevel:     "info",
		PasteWarning: true,
		Completion:   Completion{Enabled: true, Ghost: true},
		Notifications: Notifications{
			Bell: true, OSC: true, LongCommandSeconds: 10, FlashTaskbar: true, System: true,
		},
	}
}

// normalize clamps values to sane ranges.
func (c *Config) normalize() {
	d := Default()
	if c.FontSize < 6 || c.FontSize > 48 {
		c.FontSize = d.FontSize
	}
	if c.LineHeight < 0.8 || c.LineHeight > 2.5 {
		c.LineHeight = d.LineHeight
	}
	switch c.CursorStyle {
	case "bar", "block", "underline":
	default:
		c.CursorStyle = d.CursorStyle
	}
	if c.Scrollback < 100 || c.Scrollback > 200000 {
		c.Scrollback = d.Scrollback
	}
	if c.FontFamily == "" {
		c.FontFamily = d.FontFamily
	}
	if c.Theme == "" {
		c.Theme = d.Theme
	}
	if c.Conpty != "system" {
		c.Conpty = "bundled"
	}
	if c.Renderer != "webgl" && c.Renderer != "dom" {
		c.Renderer = "auto"
	}
	if c.MemoryTrim != "off" {
		c.MemoryTrim = "auto"
	}
	switch c.LogLevel {
	case "info", "warn", "error":
	default:
		c.LogLevel = "info"
	}
	if c.Themes == nil {
		c.Themes = map[string]map[string]string{}
	}
	if c.Notifications.LongCommandSeconds < 0 {
		c.Notifications.LongCommandSeconds = 0
	}
}

// Parse decodes a settings file over the defaults.
func Parse(b []byte) (Config, error) {
	c := Default()
	b = bytes.TrimPrefix(b, []byte("\xef\xbb\xbf")) // Notepad may add a BOM
	if len(bytes.TrimSpace(b)) == 0 {
		return c, nil
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return Default(), err
	}
	c.normalize()
	return c, nil
}

// Store owns the settings file.
type Store struct {
	Path string

	mu      sync.Mutex
	cur     Config
	lastErr string
	mtime   time.Time
	size    int64
	stop    chan struct{}
}

// Open loads path, creating it with defaults when missing.
func Open(path string) (*Store, error) {
	s := &Store{Path: path, cur: Default(), stop: make(chan struct{})}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return s, err
		}
		b, _ := json.MarshalIndent(Default(), "", "  ")
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			return s, err
		}
	}
	s.reload()
	return s, nil
}

// Get returns the current settings and the last parse error ("" if none).
func (s *Store) Get() (Config, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cur, s.lastErr
}

// reload re-reads the file; returns true when it changed on disk.
func (s *Store) reload() bool {
	st, err := os.Stat(s.Path)
	if err != nil {
		return false
	}
	s.mu.Lock()
	same := st.ModTime().Equal(s.mtime) && st.Size() == s.size
	s.mu.Unlock()
	if same {
		return false
	}
	b, err := os.ReadFile(s.Path)
	if err != nil {
		return false
	}
	c, perr := Parse(b)
	s.mu.Lock()
	s.mtime, s.size = st.ModTime(), st.Size()
	if perr != nil {
		// Keep the last good settings; report the error.
		s.lastErr = perr.Error()
	} else {
		s.cur = c
		s.lastErr = ""
	}
	s.mu.Unlock()
	return true
}

// ErrFileBroken is returned by Save while the file on disk has a syntax
// error: saving would silently throw away the user's hand edits.
var ErrFileBroken = errors.New("settings file has a syntax error")

// Save writes c (normalized) to the file and makes it current. It does not
// trigger the watcher: the change did not come from outside. force
// overwrites a file that currently fails to parse.
func (s *Store) Save(c Config, force bool) (Config, error) {
	s.mu.Lock()
	broken := s.lastErr != ""
	s.mu.Unlock()
	if broken && !force {
		return c, ErrFileBroken
	}
	c.normalize()
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return c, err
	}
	tmp := s.Path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return c, err
	}
	if err := os.Rename(tmp, s.Path); err != nil {
		os.Remove(tmp)
		return c, err
	}
	st, err := os.Stat(s.Path)
	s.mu.Lock()
	s.cur = c
	s.lastErr = ""
	if err == nil {
		s.mtime, s.size = st.ModTime(), st.Size()
	}
	s.mu.Unlock()
	return c, nil
}

// Watch polls the file and calls onChange after each change.
func (s *Store) Watch(every time.Duration, onChange func(Config, string)) {
	go func() {
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-t.C:
				if s.reload() {
					onChange(s.Get())
				}
			}
		}
	}()
}

// Close stops watching.
func (s *Store) Close() {
	select {
	case <-s.stop:
	default:
		close(s.stop)
	}
}
