package session

import (
	"bytes"
	"encoding/binary"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"wterm/internal/proto"
	"wterm/internal/pty"
)

type capSink struct {
	mu     sync.Mutex
	data   bytes.Buffer
	frames int
	exit   chan uint32
	// autoAck simulates a fast frontend.
	ack func(n int)
}

func (c *capSink) Send(_ string, f []byte) bool {
	_, typ, p, _ := proto.Decode(f)
	switch typ {
	case proto.SData:
		c.mu.Lock()
		c.data.Write(p)
		c.frames++
		c.mu.Unlock()
		if c.ack != nil {
			go c.ack(len(p))
		}
	case proto.SExit:
		c.exit <- binary.LittleEndian.Uint32(p)
	}
	return true
}

func start(t *testing.T, sink *capSink, cmdline string) *Session {
	t.Helper()
	p, err := pty.Start(pty.Options{Cmdline: cmdline, Cols: 100, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	s := newSession(1, "test", p, sink, nil, nil)
	return s
}

func cmdExe() string {
	if c := os.Getenv("ComSpec"); c != "" {
		return c
	}
	return `C:\Windows\System32\cmd.exe`
}

func TestEchoAndExit(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	s := start(t, sink, `"`+cmdExe()+`" /c echo hello-wterm & exit 7`)
	sink.ack = func(n int) { s.Ack(int64(n)) }
	s.Attach()
	select {
	case code := <-sink.exit:
		if code != 7 {
			t.Errorf("exit code = %d, want 7", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timeout waiting for exit")
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if !strings.Contains(sink.data.String(), "hello-wterm") {
		t.Fatalf("output missing echo: %q", sink.data.String())
	}
}

func TestOutputHeldUntilAttach(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	s := start(t, sink, `"`+cmdExe()+`" /k echo early-output`)
	defer s.Close()
	time.Sleep(700 * time.Millisecond)
	sink.mu.Lock()
	n := sink.data.Len()
	sink.mu.Unlock()
	if n != 0 {
		t.Fatalf("got %d bytes before attach", n)
	}
	s.Attach()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		sink.mu.Lock()
		ok := strings.Contains(sink.data.String(), "early-output")
		sink.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("buffered output not delivered after attach")
}

// Without acks the reader must stop near HighWater instead of buffering
// unbounded output.
func TestBackpressure(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	// Endless output.
	s := start(t, sink, `"`+cmdExe()+`" /c for /L %i in (1,0,2) do @echo 0123456789012345678901234567890123456789012345678901234567890123456789`)
	defer s.Close()
	s.Attach()
	// Wait until the producer has actually crossed the high-water mark.
	for deadline := time.Now().Add(20 * time.Second); s.unacked.Load() <= HighWater; {
		if time.Now().After(deadline) {
			t.Fatalf("producer too slow: only %d bytes in flight", s.unacked.Load())
		}
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if u := s.unacked.Load(); u > HighWater+2*readBufSize+64<<10 {
		t.Fatalf("unacked = %d, exceeds high water", u)
	}
	sink.mu.Lock()
	before := sink.data.Len()
	sink.mu.Unlock()
	time.Sleep(time.Second)
	sink.mu.Lock()
	after := sink.data.Len()
	sink.mu.Unlock()
	if after-before > 2*readBufSize+64<<10 {
		t.Fatalf("output kept flowing without acks: +%d bytes", after-before)
	}
	// Acking resumes the flow.
	s.Ack(s.unacked.Load())
	time.Sleep(time.Second)
	sink.mu.Lock()
	resumed := sink.data.Len()
	sink.mu.Unlock()
	if resumed <= after {
		t.Fatal("flow did not resume after ack")
	}
}

func TestIdleEchoIsImmediate(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	s := start(t, sink, `"`+cmdExe()+`"`)
	defer s.Close()
	sink.ack = func(n int) { s.Ack(int64(n)) }
	s.Attach()
	time.Sleep(time.Second) // let the prompt settle
	var samples []time.Duration
	for i := 0; i < 30; i++ {
		sink.mu.Lock()
		base := sink.frames
		sink.mu.Unlock()
		t0 := time.Now()
		s.Write([]byte("x"))
		for {
			sink.mu.Lock()
			got := sink.frames > base
			sink.mu.Unlock()
			if got {
				break
			}
			if time.Since(t0) > 2*time.Second {
				t.Fatal("no echo")
			}
			time.Sleep(200 * time.Microsecond)
		}
		samples = append(samples, time.Since(t0))
		s.Write([]byte("\x7f"))
		time.Sleep(30 * time.Millisecond)
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	p50, p90 := samples[len(samples)/2], samples[len(samples)*9/10]
	t.Logf("echo round trip (pty+cmd+batcher): p50=%v p90=%v max=%v", p50, p90, samples[len(samples)-1])
	// The batcher must not add latency to idle keystrokes; ConPTY itself
	// occasionally takes a render frame (~16ms), so judge p90 not max.
	if p90 > 20*time.Millisecond {
		t.Errorf("echo too slow: p90=%v", p90)
	}
}

func priorityOf(t *testing.T, pid uint32) uint32 {
	t.Helper()
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(h)
	c, err := windows.GetPriorityClass(h)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// Hidden sessions run below normal priority so the visible one stays
// responsive when many sessions stream output at once.
func TestHiddenSessionPriority(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	s := start(t, sink, `"`+cmdExe()+`"`)
	defer s.Close()
	s.Attach()
	wait := func(want uint32) {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			if priorityOf(t, s.Pid()) == want && (s.pty.ConhostPid() == 0 || priorityOf(t, s.pty.ConhostPid()) == want) {
				return
			}
		}
		t.Fatalf("priority of shell = %#x, want %#x", priorityOf(t, s.Pid()), want)
	}
	if s.pty.ConhostPid() == 0 {
		t.Error("conhost pid not detected")
	}
	s.SetVisible(false)
	wait(windows.BELOW_NORMAL_PRIORITY_CLASS)
	s.SetVisible(true)
	wait(windows.NORMAL_PRIORITY_CLASS)
}

// Shift+Enter is encoded as ESC CR only while a program runs in the shell.
func TestHasChildProcess(t *testing.T) {
	sink := &capSink{exit: make(chan uint32, 1)}
	s := start(t, sink, `"`+cmdExe()+`"`)
	defer s.Close()
	sink.ack = func(n int) { s.Ack(int64(n)) }
	s.Attach()
	time.Sleep(500 * time.Millisecond)
	if s.pty.HasChildProcess() {
		t.Fatal("idle shell reported a child process")
	}
	s.Write([]byte("ping -n 4 127.0.0.1\r"))
	for deadline := time.Now().Add(3 * time.Second); !s.pty.HasChildProcess(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("running ping not detected as child process")
		}
	}
}
