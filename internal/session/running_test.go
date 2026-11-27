package session

import (
	"testing"
	"time"
)

// Silent commands must be reported as running right away, not when they end.
func TestRunningPromptForSilentCommands(t *testing.T) {
	m, sink, hist := setup(t)
	s, _ := m.Create("c", "powershell", 120, 30, "")
	s.Attach()
	waitFor(t, sink, s.ID, "input", 30*time.Second)
	for i := 0; i < 4; i++ {
		t0 := time.Now()
		s.Write([]byte("Start-Sleep -Milliseconds 700\r"))
		var run, done time.Duration
		cmd := ""
		for done == 0 {
			select {
			case ev := <-sink.ch(s.ID):
				switch ev.K {
				case "running":
					if run == 0 {
						run = time.Since(t0)
					}
					if ev.Cmd != "" {
						cmd = ev.Cmd
					}
				case "done":
					done = time.Since(t0)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("timeout")
			}
		}
		waitFor(t, sink, s.ID, "input", 5*time.Second)
		if run > 200*time.Millisecond {
			t.Errorf("run %d: running reported after %v", i, run)
		}
		if cmd != "Start-Sleep -Milliseconds 700" {
			t.Errorf("run %d: command text = %q", i, cmd)
		}
	}
	// Empty Enter: running then idle, no history entry, no "done".
	s.Write([]byte("\r"))
	if ev := waitFor(t, sink, s.ID, "idle", 5*time.Second); ev.K != "idle" {
		t.Fatal("no idle")
	}
	waitFor(t, sink, s.ID, "input", 5*time.Second)
	if h := historyOf(t, hist); len(h) != 1 {
		t.Fatalf("history = %v", h)
	}
}
