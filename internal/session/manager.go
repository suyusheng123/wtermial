package session

import (
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"wterm/internal/applog"
	"wterm/internal/history"
	"wterm/internal/pty"
	"wterm/internal/shellinteg"
)

// Manager owns all sessions and keeps one pre-started shell ready so new
// tabs show a prompt immediately.
type Manager struct {
	sink   Sink
	hist   *history.Store
	shells []Shell
	extEnv map[string]string

	mu       sync.Mutex
	sessions map[uint32]*Session
	spare    map[string]*Session // shellID -> prewarmed, unattached session
	lastCols int
	lastRows int
	nextID   atomic.Uint32
	prewarm  string // shell id to keep warm ("" = off)
	closed   bool
	fg       func() bool // is WTerm the foreground window (nil = assume yes)
	trimOff  atomic.Bool
}

// NewManager creates a manager. prewarmShell is the shell id to keep warm;
// hist (optional) receives every finished command.
func NewManager(sink Sink, hist *history.Store, prewarmShell string, extraEnv map[string]string) *Manager {
	m := &Manager{
		sink:     sink,
		hist:     hist,
		shells:   DetectShells(),
		extEnv:   extraEnv,
		sessions: map[uint32]*Session{},
		spare:    map[string]*Session{},
		lastCols: 120,
		lastRows: 30,
	}
	if prewarmShell == "" && len(m.shells) > 0 {
		prewarmShell = m.shells[0].ID
	}
	m.prewarm = prewarmShell
	go m.fillSpare()
	go m.trimLoop()
	return m
}

// TrimIdle is how long a session (or the spare) must be quiet before its
// processes' working sets are handed back to Windows. A shell at its prompt
// keeps ~70 MB resident that it does not touch until the next keystroke;
// trimmed, it shows ~2-5 MB and faults back in within milliseconds.
const (
	TrimIdle       = 5 * time.Second  // the tab you look at: between commands
	TrimIdleHidden = 10 * time.Second // background tabs
	TrimIdleSpare  = 3 * time.Second  // the prewarmed shell, once its prompt is up
)

// TrimChildrenBackground is how long the WTerm window must be in the
// background before programs running in the visible tab (an AI CLI's
// node.exe) may be trimmed too. While you look at WTerm they are never
// trimmed: a resize or keystroke would fault their whole heap back in at
// once and stall them (Ink re-renders everything on SIGWINCH).
const TrimChildrenBackground = 60 * time.Second

// SetTrim turns working-set trimming on (default) or off.
func (m *Manager) SetTrim(on bool) { m.trimOff.Store(!on) }

// TrimEnabled reports whether working-set trimming is on.
func (m *Manager) TrimEnabled() bool { return !m.trimOff.Load() }

// SetForeground installs the check for "WTerm is the foreground window"
// (nil = always foreground).
func (m *Manager) SetForeground(f func() bool) {
	m.mu.Lock()
	m.fg = f
	m.mu.Unlock()
}

func (m *Manager) trimLoop() {
	var bgSince time.Time
	for range time.Tick(2 * time.Second) {
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			return
		}
		fgFn := m.fg
		m.mu.Unlock()
		if fgFn == nil || fgFn() {
			bgSince = time.Time{}
		} else if bgSince.IsZero() {
			bgSince = time.Now()
		}
		if m.trimOff.Load() {
			continue
		}
		windowAway := !bgSince.IsZero() && time.Since(bgSince) >= TrimChildrenBackground
		type job struct {
			s        *Session
			idle     time.Duration
			children bool
		}
		m.mu.Lock()
		list := make([]job, 0, len(m.sessions)+len(m.spare))
		for _, s := range m.sessions {
			idle := TrimIdle
			hidden := !s.visible.Load()
			if hidden {
				idle = TrimIdleHidden
			}
			list = append(list, job{s, idle, hidden || windowAway})
		}
		for _, s := range m.spare {
			list = append(list, job{s, TrimIdleSpare, true}) // nobody uses it until a tab opens
		}
		m.mu.Unlock()
		for _, j := range list {
			j.s.TrimIfIdle(j.idle, j.children)
		}
	}
}

// Shells returns the detected shells.
func (m *Manager) Shells() []Shell { return m.shells }

func (m *Manager) shell(id string) (Shell, bool) {
	if id == "" && len(m.shells) > 0 {
		return m.shells[0], true
	}
	for _, s := range m.shells {
		if s.ID == id {
			return s, true
		}
	}
	return Shell{}, false
}

func (m *Manager) env(sh Shell, launch map[string]string) []string {
	env := os.Environ()
	for _, extra := range []map[string]string{m.extEnv, sh.Env, launch} {
		for k, v := range extra {
			env = append(env, k+"="+v)
		}
	}
	return env
}

func (m *Manager) spawn(sh Shell, cols, rows int, dir string) (*Session, error) {
	if dir == "" {
		dir, _ = os.UserHomeDir()
	}
	nonce := shellinteg.NewNonce()
	l := shellinteg.Prepare(sh.Kind, sh.Exe, sh.Args, nonce, nil)
	p, err := pty.Start(pty.Options{Cmdline: l.Cmdline, Dir: dir, Env: m.env(sh, l.Env), Cols: cols, Rows: rows})
	if err != nil {
		applog.Error("start %s (%s) failed: %v", sh.Name, l.Cmdline, err)
		return nil, fmt.Errorf("start %s: %w", sh.Name, err)
	}
	id := m.nextID.Add(1)
	applog.Info("session %d: started %s (pid %d, %dx%d, conpty %s)", id, sh.Name, p.Pid(), cols, rows, pty.Backend())
	var record func(history.Entry)
	if m.hist != nil {
		record = m.hist.Add
	}
	return newSession(id, sh.ID, p, m.sink, newTracker(sh.Kind, sh.ID, nonce, record), m.remove), nil
}

func (m *Manager) remove(s *Session) {
	m.mu.Lock()
	if m.sessions[s.ID] == s {
		delete(m.sessions, s.ID)
	}
	if m.spare[s.ShellID] == s {
		delete(m.spare, s.ShellID)
	}
	m.mu.Unlock()
}

func (m *Manager) fillSpare() {
	sh, ok := m.shell(m.prewarm)
	if !ok {
		return
	}
	m.mu.Lock()
	if m.closed || m.spare[sh.ID] != nil {
		m.mu.Unlock()
		return
	}
	cols, rows := m.lastCols, m.lastRows
	m.mu.Unlock()
	s, err := m.spawn(sh, cols, rows, "")
	if err != nil {
		return
	}
	m.mu.Lock()
	if m.closed || m.spare[sh.ID] != nil {
		m.mu.Unlock()
		s.Close()
		return
	}
	m.spare[sh.ID] = s
	m.mu.Unlock()
	// A spare shell costs a whole PowerShell (~70 MB). Drop it when no tab
	// was opened for a while; the next Create starts a new one.
	time.AfterFunc(spareTTL, func() {
		m.mu.Lock()
		stale := m.spare[sh.ID] == s
		if stale {
			delete(m.spare, sh.ID)
		}
		m.mu.Unlock()
		if stale {
			s.Close()
		}
	})
}

// spareTTL is how long an unused prewarmed shell is kept.
const spareTTL = 5 * time.Minute

// Create starts (or takes a prewarmed) session for the given client. dir
// is the starting directory ("" = home; the prewarmed shell starts there).
// Output is held back until the frontend sends an attach frame.
func (m *Manager) Create(owner, shellID string, cols, rows int, dir string) (*Session, error) {
	sh, ok := m.shell(shellID)
	if !ok {
		return nil, fmt.Errorf("unknown shell %q", shellID)
	}
	if dir != "" {
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			dir = ""
		}
	}
	cols, rows = clampSize(cols, rows)
	m.mu.Lock()
	m.lastCols, m.lastRows = cols, rows
	var s *Session
	if dir == "" {
		s = m.spare[sh.ID]
		if s != nil {
			delete(m.spare, sh.ID)
			if s.Exited() {
				s = nil
			}
		}
	}
	m.mu.Unlock()

	if s != nil {
		s.Resize(cols, rows)
	} else {
		var err error
		if s, err = m.spawn(sh, cols, rows, dir); err != nil {
			return nil, err
		}
	}
	s.setOwner(owner)
	m.mu.Lock()
	m.sessions[s.ID] = s
	m.mu.Unlock()
	if sh.ID == m.prewarm {
		go m.fillSpare()
	}
	return s, nil
}

// Get returns a live session.
func (m *Manager) Get(id uint32) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

// Close terminates a session.
func (m *Manager) Close(id uint32) {
	if s := m.Get(id); s != nil {
		s.Close()
	}
}

// CloseAll terminates every session owned by a client (spares are kept).
func (m *Manager) CloseAll(owner string) {
	m.mu.Lock()
	var list []*Session
	for _, s := range m.sessions {
		if s.Owner() == owner {
			list = append(list, s)
		}
	}
	m.mu.Unlock()
	for _, s := range list {
		s.Close()
	}
}

// ResetFlow clears in-flight counters of a client's sessions (reconnect).
func (m *Manager) ResetFlow(owner string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sessions {
		if s.Owner() == owner {
			s.ResetFlow()
		}
	}
}

// clampSize guards against sizes measured before the window was laid out.
func clampSize(cols, rows int) (int, int) {
	if cols < 20 {
		cols = 120
	}
	if rows < 5 {
		rows = 30
	}
	return cols, rows
}

// Count returns the number of attached sessions.
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sessions)
}

// Shutdown kills everything, including spares.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.closed = true
	var list []*Session
	for _, s := range m.sessions {
		list = append(list, s)
	}
	for _, s := range m.spare {
		list = append(list, s)
	}
	m.mu.Unlock()
	for _, s := range list {
		s.Close()
	}
}
