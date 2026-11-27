// Package session runs shells inside ConPTY and streams their output to a
// Sink with adaptive batching and per-session flow control.
package session

import (
	"bytes"
	"encoding/binary"
	"sync"
	"sync/atomic"
	"time"

	"wterm/internal/proto"
	"wterm/internal/pty"
)

// Sink receives encoded frames for the client that owns a session. Send
// returns false when that client is not connected (the frame is dropped and
// must not count as in-flight).
type Sink interface {
	Send(owner string, frame []byte) bool
}

// Flow-control and batching parameters.
const (
	HighWater = 1 << 20   // visible: pause reading the pty above this many unacked bytes
	LowWater  = 256 << 10 // visible: resume below this
	// Hidden tabs get a small window: the frontend parses them slowly on
	// purpose, and whatever is in flight must be replayed when the tab is
	// shown, so keeping it small keeps tab switches instant.
	HiddenHighWater    = 128 << 10
	HiddenLowWater     = 32 << 10
	VisibleInterval    = 8 * time.Millisecond
	BackgroundInterval = 50 * time.Millisecond
	readBufSize        = 64 << 10
	maxKeepBuf         = 1 << 20
)

// Session is one shell process attached to a pseudo console.
type Session struct {
	ID      uint32
	ShellID string
	pty     *pty.PTY
	sink    Sink
	owner   atomic.Value // string: id of the client that owns this session

	mu      sync.Mutex
	pending []byte
	events  [][]byte // encoded event frames, sent after pending data
	spare   []byte   // owned by sendLoop

	tr *tracker // shell integration (nil when the shell has none)

	notify   chan struct{}
	readDone chan struct{}
	done     chan struct{} // closed after the exit frame was sent
	exitCode atomic.Uint32
	exited   atomic.Bool

	interval atomic.Int64 // batching window in ns
	attached atomic.Bool
	visible  atomic.Bool
	prioSet  atomic.Bool // priority applied at least once

	unacked  atomic.Int64
	high     atomic.Int64
	low      atomic.Int64
	flowMu   sync.Mutex
	flowCond *sync.Cond
	closing  atomic.Bool

	onExit func(*Session)
}

func newSession(id uint32, shellID string, p *pty.PTY, sink Sink, tr *tracker, onExit func(*Session)) *Session {
	s := &Session{
		ID:       id,
		ShellID:  shellID,
		pty:      p,
		sink:     sink,
		tr:       tr,
		notify:   make(chan struct{}, 1),
		readDone: make(chan struct{}),
		done:     make(chan struct{}),
		onExit:   onExit,
	}
	s.flowCond = sync.NewCond(&s.flowMu)
	s.owner.Store("")
	s.interval.Store(int64(VisibleInterval))
	s.high.Store(HighWater)
	s.low.Store(LowWater)
	go s.readLoop()
	go s.sendLoop()
	go s.waitLoop()
	return s
}

func (s *Session) signal() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

// readLoop drains the pty as fast as flow control allows.
func (s *Session) readLoop() {
	defer close(s.readDone)
	buf := make([]byte, readBufSize)
	for {
		s.waitFlow()
		n, err := s.pty.Read(buf)
		if n > 0 {
			var evs [][]byte
			if s.tr != nil {
				if e := s.tr.feed(s.ID, buf[:n]); len(e) > 0 {
					evs = encodeEvents(s.ID, e)
				}
			}
			s.mu.Lock()
			s.pending = append(s.pending, buf[:n]...)
			s.events = append(s.events, evs...)
			s.mu.Unlock()
			s.signal()
		}
		if err != nil {
			return
		}
	}
}

func (s *Session) waitFlow() {
	if s.unacked.Load() <= s.high.Load() {
		return
	}
	s.flowMu.Lock()
	for s.unacked.Load() > s.low.Load() && !s.closing.Load() {
		s.flowCond.Wait()
	}
	s.flowMu.Unlock()
}

func (s *Session) wakeFlow() {
	s.flowMu.Lock()
	s.flowCond.Broadcast()
	s.flowMu.Unlock()
}

// sendLoop coalesces output: the first chunk after an idle period goes out
// immediately (keystroke echo stays instant); during bursts chunks are
// batched into one frame per interval.
func (s *Session) sendLoop() {
	var last time.Time
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	for {
		select {
		case <-s.notify:
		case <-s.readDone:
			s.flush()
			s.finish()
			return
		}
		if !s.attached.Load() {
			continue // keep buffering until the frontend attaches
		}
		if wait := time.Duration(s.interval.Load()) - time.Since(last); wait > 0 {
			timer.Reset(wait)
			select {
			case <-timer.C:
			case <-s.readDone:
				timer.Stop()
				s.flush()
				s.finish()
				return
			}
		}
		if s.flush() {
			last = time.Now()
		}
	}
}

func (s *Session) flush() bool {
	if !s.attached.Load() {
		return false
	}
	s.mu.Lock()
	data := s.pending
	evs := s.events
	s.pending = s.spare[:0]
	s.events = nil
	s.spare = nil
	s.mu.Unlock()
	owner := s.Owner()
	if len(data) > 0 && s.sink.Send(owner, proto.Encode(s.ID, proto.SData, data)) {
		s.unacked.Add(int64(len(data)))
	}
	for _, f := range evs {
		s.sink.Send(owner, f)
	}
	if cap(data) <= maxKeepBuf {
		s.spare = data[:0]
	}
	return len(data) > 0 || len(evs) > 0
}

// SendEvent queues a UI event outside the output stream (e.g. cmd's typed line).
func (s *Session) sendEvent(ev UIEvent) {
	f := encodeEvents(s.ID, []UIEvent{ev})
	s.mu.Lock()
	s.events = append(s.events, f...)
	s.mu.Unlock()
	s.signal()
}

// CommandLine records the line the user typed at a cmd prompt.
func (s *Session) CommandLine(text string) {
	if s.tr == nil {
		return
	}
	if ev, ok := s.tr.commandLine(text); ok {
		s.sendEvent(ev)
	}
}

// State returns the integration phase and working directory.
func (s *Session) State() (Phase, string) {
	if s.tr == nil {
		return PhaseUnknown, ""
	}
	return s.tr.snapshot()
}

func (s *Session) finish() {
	s.exited.Store(true)
	var p [4]byte
	binary.LittleEndian.PutUint32(p[:], s.exitCode.Load())
	s.sink.Send(s.Owner(), proto.Encode(s.ID, proto.SExit, p[:]))
	s.pty.Close()
	close(s.done)
	if s.onExit != nil {
		s.onExit(s)
	}
}

// waitLoop closes the pseudo console once the shell exits so the output
// pipe drains to EOF.
func (s *Session) waitLoop() {
	code := s.pty.Wait()
	s.exitCode.Store(code)
	s.closing.Store(true)
	s.wakeFlow()
	s.pty.ClosePseudoConsole()
}

// Owner returns the id of the owning client ("" for an unclaimed spare).
func (s *Session) Owner() string { return s.owner.Load().(string) }

func (s *Session) setOwner(o string) { s.owner.Store(o) }

// Attach starts delivering output to the sink.
func (s *Session) Attach() {
	s.attached.Store(true)
	s.signal()
}

// Write forwards input to the shell without any buffering.
func (s *Session) Write(b []byte) {
	if s.exited.Load() {
		return
	}
	// Enter at a prompt starts a command: report it now (see tracker.enter).
	if s.tr != nil && bytes.IndexByte(b, '\r') >= 0 {
		if ev, ok := s.tr.enter(); ok {
			s.sendEvent(ev)
		}
	}
	s.pty.Write(b)
}

// ShiftEnter sends ESC+CR (newline in Claude Code and similar TUIs) when a
// foreground program is running, and a plain CR at the bare shell prompt.
func (s *Session) ShiftEnter() {
	if ph, _ := s.State(); ph == PhaseInput {
		s.Write([]byte("\r")) // integration says: at the prompt, no program running
		return
	}
	if s.pty.HasChildProcess() {
		s.Write([]byte("\x1b\r"))
	} else {
		s.Write([]byte("\r"))
	}
}

// Resize changes the pty size.
func (s *Session) Resize(cols, rows int) { s.pty.Resize(cols, rows) }

// Ack records that the frontend processed n bytes.
func (s *Session) Ack(n int64) {
	v := s.unacked.Add(-n)
	if v < 0 {
		s.unacked.CompareAndSwap(v, 0)
		v = 0
	}
	if v <= s.low.Load() {
		s.wakeFlow()
	}
}

// ResetFlow forgets all in-flight bytes (client reconnected).
func (s *Session) ResetFlow() {
	s.unacked.Store(0)
	s.wakeFlow()
}

// SetVisible switches between the foreground and background batching window.
func (s *Session) SetVisible(v bool) {
	if s.visible.Swap(v) != v || !s.prioSet.Swap(true) {
		// Reads the latest state when it runs, so out-of-order goroutines
		// from rapid tab switching still converge on the right priority.
		go func() { s.pty.SetBackground(!s.visible.Load()) }()
	}
	if v {
		s.interval.Store(int64(VisibleInterval))
		s.high.Store(HighWater)
		s.low.Store(LowWater)
		s.wakeFlow() // the larger window may let a paused reader continue
	} else {
		s.interval.Store(int64(BackgroundInterval))
		s.high.Store(HiddenHighWater)
		s.low.Store(HiddenLowWater)
	}
}

// Exited reports whether the shell has terminated.
func (s *Session) Exited() bool { return s.exited.Load() }

// Pid returns the shell process id.
func (s *Session) Pid() uint32 { return s.pty.Pid() }

// Close terminates the shell; the exit frame follows asynchronously.
func (s *Session) Close() {
	s.closing.Store(true)
	s.wakeFlow()
	s.pty.Kill()
}

// Done is closed after the session has fully shut down.
func (s *Session) Done() <-chan struct{} { return s.done }
