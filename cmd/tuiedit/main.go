// tuiedit is a tiny Claude Code-like input box for WTerm's self-test: raw
// keyboard input, a "> " prompt, the text soft-wrapped onto "  " indented
// rows, and a status line with the buffer's length and checksum so the test
// can verify edits without knowing the layout. Ctrl+C quits.
package main

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

const (
	enableVTInput  = 0x0200
	enableVTOutput = 0x0004
)

var (
	buf    []rune
	cur    int
	width  = 40 // text columns per row
	drawn  int  // rows drawn last time (to move back to the top)
	curRow int  // row of the cursor within the box last time
	ink    bool // -ink: hide the terminal cursor and draw our own (Claude Code, Gemini CLI)
	chunky bool // -chunky: drop reads holding several keys incl. control keys (Ink)
	// -lossy: rendering takes a while and a control key that arrives before
	// the previous key's redraw is lost (Ink's stale-state "lost update").
	lossy   bool
	drawnAt time.Time
)

const lossyRender = 25 * time.Millisecond

// manyKeysWithControl reports whether one read holds more than one key and
// at least one of them is a control key (Backspace, an arrow, ...).
func manyKeysWithControl(b []byte) bool {
	if len(b) <= 1 {
		return false
	}
	if len(b) == 3 && b[0] == 0x1b && b[1] == '[' {
		return false // exactly one arrow key
	}
	for _, c := range b {
		if c == 0x7f || c == 0x08 || c == 0x1b {
			return true
		}
	}
	return false
}

func sum(r []rune) int {
	s := 0
	for _, c := range r {
		s = (s*31 + int(c)) % 1000003
	}
	return s
}

func runeWidth(r rune) int {
	if r >= 0x1100 && (r <= 0x115f || (r >= 0x2e80 && r <= 0xa4cf) || (r >= 0xac00 && r <= 0xd7a3) || (r >= 0xf900 && r <= 0xfaff) || (r >= 0xff00 && r <= 0xff60)) {
		return 2
	}
	return 1
}

// layout splits buf into rows of at most width cells; returns rows and the
// row/column (cells, after the prefix) of the cursor.
func layout() (rows [][]rune, cr, cc int) {
	rows = [][]rune{{}}
	w := 0
	for i, r := range buf {
		if i == cur {
			cr, cc = len(rows)-1, w
		}
		rw := runeWidth(r)
		if w+rw > width {
			rows = append(rows, []rune{})
			w = 0
			if i == cur {
				cr, cc = len(rows)-1, 0
			}
		}
		rows[len(rows)-1] = append(rows[len(rows)-1], r)
		w += rw
	}
	if cur == len(buf) {
		if w >= width {
			rows = append(rows, []rune{})
			w = 0
		}
		cr, cc = len(rows)-1, w
	}
	return
}

func draw() {
	var b strings.Builder
	if curRow > 0 {
		fmt.Fprintf(&b, "\x1b[%dA", curRow)
	}
	b.WriteString("\r\x1b[J")
	rows, cr, cc := layout()
	for i, r := range rows {
		if i == 0 {
			b.WriteString("> ")
		} else {
			b.WriteString("  ")
		}
		if ink && i == cr {
			// Our own cursor: the character under it in inverse video.
			w, at := 0, len(r)
			for j, c := range r {
				if w == cc {
					at = j
					break
				}
				w += runeWidth(c)
			}
			under := " "
			rest := []rune{}
			if at < len(r) {
				under, rest = string(r[at]), r[at+1:]
			}
			b.WriteString(string(r[:at]) + "\x1b[7m" + under + "\x1b[27m" + string(rest))
		} else {
			b.WriteString(string(r))
		}
		b.WriteString("\r\n")
	}
	fmt.Fprintf(&b, "\x1b[90mlen=%d sum=%d\x1b[0m", len(buf), sum(buf))
	if ink {
		// The terminal cursor stays hidden after the output, like Ink.
		drawn, curRow = len(rows)+1, len(rows)
		os.Stdout.WriteString(b.String())
		return
	}
	// Back to the cursor: up from the status line, then to its column.
	fmt.Fprintf(&b, "\x1b[%dA\r", len(rows)-cr)
	if cc+2 > 0 {
		fmt.Fprintf(&b, "\x1b[%dC", cc+2)
	}
	drawn, curRow = len(rows)+1, cr
	os.Stdout.WriteString(b.String())
}

func main() {
	in := windows.Handle(os.Stdin.Fd())
	var mode uint32
	windows.GetConsoleMode(in, &mode)
	windows.SetConsoleMode(in, enableVTInput)
	defer windows.SetConsoleMode(in, mode)
	out := windows.Handle(os.Stdout.Fd())
	var omode uint32
	windows.GetConsoleMode(out, &omode)
	windows.SetConsoleMode(out, omode|enableVTOutput|windows.ENABLE_PROCESSED_OUTPUT)
	windows.SetConsoleOutputCP(65001)
	windows.SetConsoleCP(65001)
	for _, a := range os.Args[1:] {
		switch a {
		case "-ink":
			ink = true
		case "-chunky":
			chunky = true
		case "-lossy":
			lossy = true
		}
	}
	if ink {
		os.Stdout.WriteString("\x1b[?25l")
		defer os.Stdout.WriteString("\x1b[?25h")
	}
	draw()
	var pending []byte
	b := make([]byte, 4096)
	for {
		n, err := os.Stdin.Read(b)
		if err != nil || n == 0 {
			return
		}
		chunk := b[:n]
		mu.Lock()
		early := lossy && time.Now().Before(drawnAt)
		mu.Unlock()
		if early && hasControl(chunk) {
			continue // arrived while the previous key was still being drawn
		}
		if chunky && manyKeysWithControl(chunk) {
			// Like Ink: several keys in one read look like pasted text, and
			// their control characters are dropped.
			if strings.ContainsRune(string(chunk), 3) {
				os.Stdout.WriteString("\r\n")
				return
			}
			continue
		}
		mu.Lock() // the delayed draw of -lossy reads buf/cur
		pending = append(pending, chunk...)
		for len(pending) > 0 {
			switch {
			case pending[0] == 3: // Ctrl+C
				mu.Unlock()
				os.Stdout.WriteString("\r\n")
				return
			case pending[0] == 0x0c: // Ctrl+L: clear the input (for tests)
				buf, cur = nil, 0
				pending = pending[1:]
			case strings.HasPrefix(string(pending), "\x1b[C"):
				if cur < len(buf) {
					cur++
				}
				pending = pending[3:]
			case strings.HasPrefix(string(pending), "\x1b[D"):
				if cur > 0 {
					cur--
				}
				pending = pending[3:]
			case pending[0] == 0x1b:
				if len(pending) < 3 {
					goto more
				}
				pending = pending[1:] // unknown escape: drop ESC
			case pending[0] == 0x7f || pending[0] == 8:
				if cur > 0 {
					buf = append(buf[:cur-1], buf[cur:]...)
					cur--
				}
				pending = pending[1:]
			case pending[0] < 0x20:
				pending = pending[1:]
			default:
				s := string(pending)
				r := []rune(s)[0]
				if r == 0xfffd && len(pending) < 4 {
					goto more // incomplete UTF-8
				}
				buf = append(buf[:cur], append([]rune{r}, buf[cur:]...)...)
				cur++
				pending = pending[len(string(r)):]
			}
		}
	more:
		if lossy {
			// Draw a little later, like a slow re-render; control keys that
			// arrive before it are lost.
			drawnAt = time.Now().Add(lossyRender)
			mu.Unlock()
			time.AfterFunc(lossyRender, func() {
				mu.Lock()
				draw()
				mu.Unlock()
			})
			continue
		}
		draw()
		mu.Unlock()
	}
}

var mu sync.Mutex

// hasControl reports whether b holds a control key (Backspace, an arrow, ...).
func hasControl(b []byte) bool {
	for _, c := range b {
		if c == 0x7f || c == 0x08 || c == 0x1b {
			return true
		}
	}
	return false
}
