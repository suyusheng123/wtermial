package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"wterm/internal/history"
	"wterm/internal/proto"
)

// evSink collects UI events per session and acks data immediately.
type evSink struct {
	mu   sync.Mutex
	mgr  *Manager
	evs  map[uint32]chan UIEvent
	data map[uint32]*strings.Builder
}

func (e *evSink) ch(sid uint32) chan UIEvent {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.evs[sid] == nil {
		e.evs[sid] = make(chan UIEvent, 256)
	}
	return e.evs[sid]
}

func (e *evSink) Send(_ string, f []byte) bool {
	sid, typ, p, _ := proto.Decode(f)
	switch typ {
	case proto.SData:
		e.mu.Lock()
		if e.data[sid] == nil {
			e.data[sid] = &strings.Builder{}
		}
		e.data[sid].Write(p)
		e.mu.Unlock()
		if s := e.mgr.Get(sid); s != nil {
			go s.Ack(int64(len(p)))
		}
	case proto.SEvent:
		var ev UIEvent
		if json.Unmarshal(p, &ev) == nil {
			e.ch(sid) <- ev
		}
	}
	return true
}

func (e *evSink) output(sid uint32) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.data[sid] == nil {
		return ""
	}
	return e.data[sid].String()
}

// waitFor returns the first event of kind k (skipping others).
func waitFor(t *testing.T, sink *evSink, sid uint32, k string, timeout time.Duration) UIEvent {
	t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case ev := <-sink.ch(sid):
			if ev.K == k {
				return ev
			}
		case <-deadline:
			t.Fatalf("timeout waiting for %q event; output so far:\n%q", k, sink.output(sid))
		}
	}
}

func setup(t *testing.T) (*Manager, *evSink, *history.Store) {
	t.Helper()
	hist, err := history.Open(filepath.Join(t.TempDir(), "h.db"))
	if err != nil {
		t.Fatal(err)
	}
	sink := &evSink{evs: map[uint32]chan UIEvent{}, data: map[uint32]*strings.Builder{}}
	m := NewManager(sink, hist, "-", map[string]string{"WTERM_NO_SHELL_HISTORY": "1"}) // "-": no prewarm
	sink.mgr = m
	t.Cleanup(func() {
		m.Shutdown()
		hist.Close()
	})
	return m, sink, hist
}

func hasShell(m *Manager, id string) bool {
	_, ok := m.shell(id)
	return ok
}

func run(t *testing.T, s *Session, sink *evSink, line string) UIEvent {
	t.Helper()
	s.Write([]byte(line + "\r"))
	waitFor(t, sink, s.ID, "running", 10*time.Second)
	done := waitFor(t, sink, s.ID, "done", 15*time.Second)
	waitFor(t, sink, s.ID, "input", 10*time.Second)
	return done
}

func historyOf(t *testing.T, h *history.Store) map[string]history.Entry {
	t.Helper()
	h.Flush(context.Background())
	es, err := h.Search(context.Background(), history.Query{})
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]history.Entry{}
	for _, e := range es {
		m[e.Command] = e
	}
	return m
}

func TestPowerShellIntegration(t *testing.T) {
	m, sink, hist := setup(t)
	if !hasShell(m, "powershell") {
		t.Skip("no Windows PowerShell")
	}
	s, err := m.Create("c", "powershell", 120, 30, "")
	if err != nil {
		t.Fatal(err)
	}
	s.Attach()
	waitFor(t, sink, s.ID, "input", 20*time.Second)

	tmp := os.TempDir()
	run(t, s, sink, `Set-Location '`+tmp+`'`)
	if _, cwd := s.State(); !strings.EqualFold(filepath.Clean(cwd), filepath.Clean(tmp)) {
		t.Fatalf("cwd = %q, want %q", cwd, tmp)
	}
	if d := run(t, s, sink, `cmd /c exit 3`); d.Exit == nil || *d.Exit != 3 {
		t.Fatalf("exit = %v, want 3", d.Exit)
	}
	if d := run(t, s, sink, `Write-Output "a;b\c 中文"`); d.Exit == nil || *d.Exit != 0 {
		t.Fatalf("exit = %v, want 0", d.Exit)
	}
	run(t, s, sink, ` Write-Output secret`) // leading space: not recorded

	h := historyOf(t, hist)
	e, ok := h["cmd /c exit 3"]
	if !ok || e.ExitCode == nil || *e.ExitCode != 3 || !strings.EqualFold(filepath.Clean(e.Cwd), filepath.Clean(tmp)) || e.Shell != "powershell" {
		t.Fatalf("history entry = %+v (all: %v)", e, h)
	}
	if _, ok := h[`Write-Output "a;b\c 中文"`]; !ok {
		t.Fatalf("escaped command not recorded verbatim: %v", h)
	}
	if _, ok := h[" Write-Output secret"]; ok {
		t.Fatal("leading-space command was recorded")
	}
	if strings.Contains(sink.output(s.ID), "WTERM_NONCE") {
		t.Fatal("nonce leaked into output")
	}
}

func TestCmdIntegration(t *testing.T) {
	m, sink, hist := setup(t)
	s, err := m.Create("c", "cmd", 120, 30, "")
	if err != nil {
		t.Fatal(err)
	}
	s.Attach()
	waitFor(t, sink, s.ID, "input", 10*time.Second)
	if _, cwd := s.State(); cwd == "" {
		t.Fatal("no cwd from cmd prompt")
	}
	// The frontend reports the typed line on Enter.
	s.CommandLine("echo hi-from-cmd")
	s.Write([]byte("echo hi-from-cmd\r"))
	waitFor(t, sink, s.ID, "running", 5*time.Second)
	if d := waitFor(t, sink, s.ID, "done", 10*time.Second); d.Exit != nil {
		t.Fatalf("cmd cannot know exit codes, got %v", *d.Exit)
	}
	h := historyOf(t, hist)
	if e, ok := h["echo hi-from-cmd"]; !ok || e.Shell != "cmd" || e.ExitCode != nil {
		t.Fatalf("history = %v", h)
	}
	if strings.Contains(sink.output(s.ID), "133;") {
		// Markers pass through to xterm, which ignores them; just make sure
		// the visible prompt is still there.
		if !strings.Contains(sink.output(s.ID), ">") {
			t.Fatal("prompt text missing")
		}
	}
}

func TestBashIntegration(t *testing.T) {
	m, sink, hist := setup(t)
	if !hasShell(m, "gitbash") {
		t.Skip("no Git Bash")
	}
	s, err := m.Create("c", "gitbash", 120, 30, "")
	if err != nil {
		t.Fatal(err)
	}
	s.Attach()
	waitFor(t, sink, s.ID, "input", 30*time.Second)
	if d := run(t, s, sink, "false"); d.Exit == nil || *d.Exit != 1 {
		t.Fatalf("exit = %v, want 1", d.Exit)
	}
	if d := run(t, s, sink, "echo 'x;y'"); d.Exit == nil || *d.Exit != 0 {
		t.Fatalf("exit = %v, want 0", d.Exit)
	}
	h := historyOf(t, hist)
	if e, ok := h["false"]; !ok || e.ExitCode == nil || *e.ExitCode != 1 || e.Cwd == "" {
		t.Fatalf("history = %v", h)
	}
	if _, ok := h["echo 'x;y'"]; !ok {
		t.Fatalf("history = %v", h)
	}
}
