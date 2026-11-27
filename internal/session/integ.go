package session

import (
	"encoding/json"
	"sync"
	"time"

	"wterm/internal/history"
	"wterm/internal/proto"
	"wterm/internal/shellinteg"
)

// Phase of the shell as reported by its integration markers.
type Phase string

const (
	PhaseUnknown Phase = ""        // no integration (yet)
	PhasePrompt  Phase = "prompt"  // prompt is being drawn
	PhaseInput   Phase = "input"   // user is typing a command
	PhaseRunning Phase = "running" // a command executes
)

// UIEvent is sent to the frontend as JSON in an SEvent frame.
type UIEvent struct {
	K     string `json:"k"`               // "cwd" | "prompt" | "input" | "running" | "done" | "idle"
	Cwd   string `json:"cwd,omitempty"`   // cwd
	Cmd   string `json:"cmd,omitempty"`   // running
	Exit  *int   `json:"exit,omitempty"`  // done
	DurMs int64  `json:"durMs,omitempty"` // done
}

// tracker turns integration markers into history entries and UI events.
type tracker struct {
	mu      sync.Mutex
	parser  *shellinteg.Parser
	kind    shellinteg.Kind
	shellID string
	record  func(history.Entry)

	phase    Phase
	cwd      string
	cmd      string
	cmdCwd   string
	started  time.Time
	hasCmd   bool
	pendingE string // command line received before C
	// provisional: Enter was pressed at the prompt and the shell's C marker
	// has not arrived yet. Win10 ConPTY holds passthrough markers until its
	// next paint, so for a silent command (Start-Sleep, a program waiting for
	// input) C can arrive only when the command ends.
	provisional bool
}

func newTracker(kind shellinteg.Kind, shellID, nonce string, record func(history.Entry)) *tracker {
	if kind == shellinteg.KindNone {
		return nil
	}
	return &tracker{parser: shellinteg.NewParser(nonce), kind: kind, shellID: shellID, record: record}
}

// feed parses output and returns UI events (in order) to forward.
func (t *tracker) feed(sid uint32, b []byte) []UIEvent {
	var out []UIEvent
	t.mu.Lock()
	defer t.mu.Unlock()
	t.parser.Feed(b, func(e shellinteg.Event) {
		if ev, ok := t.handle(sid, e); ok {
			out = append(out, ev)
		}
	})
	return out
}

func (t *tracker) handle(sid uint32, e shellinteg.Event) (UIEvent, bool) {
	now := time.Now()
	switch e.Kind {
	case shellinteg.Property:
		if e.Trusted && e.Key == "Cwd" && e.Text != t.cwd {
			t.cwd = e.Text
			return UIEvent{K: "cwd", Cwd: e.Text}, true
		}
	case shellinteg.CommandLine:
		if e.Trusted {
			t.pendingE = e.Text
		}
	case shellinteg.CommandStart:
		if !(t.phase == PhaseRunning && t.provisional) {
			t.started = now // otherwise keep the time Enter was pressed
		}
		t.phase = PhaseRunning
		t.provisional = false
		t.cmd, t.pendingE = t.pendingE, ""
		t.cmdCwd = t.cwd
		t.hasCmd = t.cmd != ""
		return UIEvent{K: "running", Cmd: t.cmd}, true
	case shellinteg.CommandDone:
		if t.phase == PhaseRunning {
			return t.finish(sid, e.ExitCode, now), true
		}
	case shellinteg.PromptStart:
		if t.phase == PhaseRunning { // shell did not send D (or it was lost)
			ev := t.finish(sid, nil, now)
			t.phase = PhasePrompt
			return ev, true
		}
		t.phase = PhasePrompt
		return UIEvent{K: "prompt"}, true
	case shellinteg.PromptEnd:
		t.phase = PhaseInput
		return UIEvent{K: "input"}, true
	}
	return UIEvent{}, false
}

func (t *tracker) finish(sid uint32, exit *int, now time.Time) UIEvent {
	dur := now.Sub(t.started).Milliseconds()
	t.phase = PhaseUnknown
	t.provisional = false
	if !t.hasCmd {
		// Enter on an empty line or Ctrl+C at the prompt: nothing ran.
		return UIEvent{K: "idle"}
	}
	if t.record != nil {
		t.record(history.Entry{
			Command: t.cmd, Cwd: t.cmdCwd, Shell: t.shellID, ExitCode: exit,
			StartedAt: t.started.UnixMilli(), Duration: dur, Session: sid,
		})
	}
	t.hasCmd = false
	t.cmd = ""
	return UIEvent{K: "done", Exit: exit, DurMs: dur}
}

// enter is called when the user sends Enter. At a prompt (PowerShell, bash)
// the command starts now; report it before the shell's delayed marker.
func (t *tracker) enter() (UIEvent, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.kind == shellinteg.KindCmd || t.phase != PhaseInput {
		return UIEvent{}, false // cmd: the typed line is reported by the frontend
	}
	t.phase = PhaseRunning
	t.provisional = true
	t.started = time.Now()
	t.hasCmd = false
	t.cmd = ""
	return UIEvent{K: "running"}, true
}

// commandLine is called when the frontend reports the line typed at a cmd
// prompt (cmd cannot report it itself). Returns the "running" event.
func (t *tracker) commandLine(text string) (UIEvent, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.kind != shellinteg.KindCmd || t.phase != PhaseInput {
		return UIEvent{}, false
	}
	t.pendingE = text
	ev, ok := t.handle(0, shellinteg.Event{Kind: shellinteg.CommandStart})
	return ev, ok
}

// snapshot returns the current phase and cwd.
func (t *tracker) snapshot() (Phase, string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.phase, t.cwd
}

func encodeEvents(sid uint32, evs []UIEvent) [][]byte {
	out := make([][]byte, 0, len(evs))
	for _, ev := range evs {
		b, err := json.Marshal(ev)
		if err == nil {
			out = append(out, proto.Encode(sid, proto.SEvent, b))
		}
	}
	return out
}
