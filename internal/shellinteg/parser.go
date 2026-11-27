package shellinteg

import (
	"bytes"
	"strconv"
	"strings"
)

// EventKind is a shell-integration marker.
type EventKind byte

const (
	PromptStart  EventKind = 'A' // OSC 133;A
	PromptEnd    EventKind = 'B' // OSC 133;B  (user input starts)
	CommandStart EventKind = 'C' // OSC 133;C  (command executing)
	CommandDone  EventKind = 'D' // OSC 133;D[;exit]
	CommandLine  EventKind = 'E' // OSC 633;E;cmd;nonce
	Property     EventKind = 'P' // OSC 633;P;Key=Value;nonce
)

// Event is one parsed marker.
type Event struct {
	Kind     EventKind
	ExitCode *int   // CommandDone, when reported
	Text     string // CommandLine: command; Property: value
	Key      string // Property key (e.g. "Cwd")
	Trusted  bool   // nonce matched (CommandLine / Property)
}

const maxOSC = 64 << 10

type pstate byte

const (
	stGround pstate = iota
	stEsc           // saw ESC
	stOSC           // inside OSC payload
	stOSCEsc        // inside OSC, saw ESC (maybe ST)
)

// Parser scans a VT byte stream incrementally for integration markers. It
// never modifies the stream; sequences split across Feed calls are handled.
type Parser struct {
	nonce string
	state pstate
	buf   []byte
	skip  bool // current OSC is not ours or too long: ignore it
}

// NewParser creates a parser that trusts markers carrying nonce.
func NewParser(nonce string) *Parser { return &Parser{nonce: nonce} }

// Feed scans b and calls emit for every complete marker.
func (p *Parser) Feed(b []byte, emit func(Event)) {
	i := 0
	for i < len(b) {
		switch p.state {
		case stGround:
			j := bytes.IndexByte(b[i:], 0x1b)
			if j < 0 {
				return
			}
			i += j + 1
			p.state = stEsc
		case stEsc:
			if b[i] == ']' {
				p.state = stOSC
				p.buf = p.buf[:0]
				p.skip = false
			} else {
				p.state = stGround
				if b[i] == 0x1b {
					p.state = stEsc
				}
			}
			i++
		case stOSC:
			// Fast scan to the next terminator candidate.
			j := i
			for j < len(b) && b[j] != 0x07 && b[j] != 0x1b {
				j++
			}
			p.collect(b[i:j])
			i = j
			if i == len(b) {
				return
			}
			if b[i] == 0x07 {
				p.finish(emit)
				p.state = stGround
			} else {
				p.state = stOSCEsc
			}
			i++
		case stOSCEsc:
			if b[i] == '\\' {
				p.finish(emit)
				p.state = stGround
				i++
			} else {
				// ESC inside an OSC aborts it; reprocess this byte as an escape.
				p.state = stEsc
			}
		}
	}
}

func (p *Parser) collect(s []byte) {
	if p.skip || len(s) == 0 {
		return
	}
	if len(p.buf) == 0 || len(p.buf) < 4 {
		// Decide early whether this OSC can be ours.
		tmp := append(p.buf, s...)
		n := len(tmp)
		if n > 4 {
			n = 4
		}
		head := string(tmp[:n])
		if !strings.HasPrefix("133;", head) && !strings.HasPrefix("633;", head) {
			p.skip = true
			return
		}
	}
	if len(p.buf)+len(s) > maxOSC {
		p.skip = true
		return
	}
	p.buf = append(p.buf, s...)
}

func (p *Parser) finish(emit func(Event)) {
	if p.skip || len(p.buf) < 5 {
		return
	}
	s := string(p.buf)
	switch {
	case strings.HasPrefix(s, "133;"):
		p.parse133(s[4:], emit)
	case strings.HasPrefix(s, "633;"):
		p.parse633(s[4:], emit)
	}
}

func (p *Parser) parse133(s string, emit func(Event)) {
	if s == "" {
		return
	}
	parts := strings.Split(s, ";")
	switch parts[0] {
	case "A":
		emit(Event{Kind: PromptStart})
	case "B":
		emit(Event{Kind: PromptEnd})
	case "C":
		emit(Event{Kind: CommandStart})
	case "D":
		ev := Event{Kind: CommandDone}
		if len(parts) > 1 {
			if n, err := strconv.Atoi(parts[1]); err == nil {
				ev.ExitCode = &n
			}
		}
		emit(ev)
	}
}

func (p *Parser) parse633(s string, emit func(Event)) {
	parts := strings.Split(s, ";")
	if len(parts) == 0 {
		return
	}
	trusted := func(i int) bool { return p.nonce != "" && len(parts) > i && parts[i] == p.nonce }
	switch parts[0] {
	case "A", "B", "C", "D":
		p.parse133(s, emit)
	case "E":
		if len(parts) < 2 {
			return
		}
		emit(Event{Kind: CommandLine, Text: Unescape(parts[1]), Trusted: trusted(2)})
	case "P":
		if len(parts) < 2 {
			return
		}
		k, v, ok := strings.Cut(parts[1], "=")
		if !ok {
			return
		}
		emit(Event{Kind: Property, Key: k, Text: Unescape(v), Trusted: trusted(2)})
	}
}

// Unescape reverses the marker escaping: "\\" -> "\" and "\xNN" -> byte.
func Unescape(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '\\' || i+1 >= len(s) {
			b.WriteByte(c)
			continue
		}
		switch {
		case s[i+1] == '\\':
			b.WriteByte('\\')
			i++
		case s[i+1] == 'x' && i+3 < len(s):
			if n, err := strconv.ParseUint(s[i+2:i+4], 16, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
			} else {
				b.WriteByte(c)
			}
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}
