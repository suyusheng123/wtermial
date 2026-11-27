// flood produces endless terminal output that resembles an AI coding agent
// streaming: colored lines, CJK text, and in-place redraws of a status
// region (cursor up + erase line), as Ink-based TUIs like Claude Code do.
//
//	flood [-mode mix|lines|redraw] [-rate bytesPerSec] [-seconds N]
package main

import (
	"bufio"
	"flag"
	"fmt"
	"os"
	"time"
)

var words = []string{
	"func", "return", "error", "session", "terminal", "render", "buffer",
	"补全", "搜索", "交互", "终端", "会话", "流畅", "输出", "the", "and", "of",
}

// A small truecolor palette, like a coding agent's UI theme.
var palette = [][3]int{
	{215, 119, 87}, {177, 185, 249}, {78, 186, 101}, {255, 107, 128}, {255, 193, 7},
	{153, 153, 153}, {80, 80, 80}, {235, 159, 127}, {72, 150, 140}, {200, 200, 200},
	{122, 180, 232}, {240, 240, 240},
}

var rainbow *bool

func main() {
	mode := flag.String("mode", "mix", "mix | lines | redraw")
	rate := flag.Int("rate", 0, "approximate bytes per second (0 = unlimited)")
	secs := flag.Int("seconds", 0, "stop after N seconds (0 = forever)")
	rainbow = flag.Bool("rainbow", false, "use thousands of distinct truecolors (glyph-atlas worst case)")
	flag.Parse()

	w := bufio.NewWriterSize(os.Stdout, 32<<10)
	defer w.Flush()
	start := time.Now()
	var written int
	spinner := `|/-\`
	for i := 0; ; i++ {
		if *secs > 0 && time.Since(start) > time.Duration(*secs)*time.Second {
			return
		}
		n := 0
		if *mode == "lines" || (*mode == "mix" && i%4 != 3) {
			color := 31 + i%7
			k, _ := fmt.Fprintf(w, "\x1b[%dm%6d\x1b[0m ", color, i)
			n += k
			for j := 0; j < 12; j++ {
				r, g, b := (i*7+j*13)%256, (i*3+j*29)%256, 200 // rainbow: thousands of colors
				if !*rainbow {
					c := palette[(i+j)%len(palette)]
					r, g, b = c[0], c[1], c[2]
				}
				k, _ = fmt.Fprintf(w, "\x1b[38;2;%d;%d;%dm%s\x1b[0m ", r, g, b, words[(i+j)%len(words)])
				n += k
			}
			k, _ = w.WriteString("\r\n")
			n += k
		} else {
			// Redraw a 3-line status block in place.
			if i > 3 {
				k, _ := w.WriteString("\x1b[3A")
				n += k
			}
			for l := 0; l < 3; l++ {
				k, _ := fmt.Fprintf(w, "\x1b[2K\x1b[36m%c\x1b[0m 思考中… step %d/%d \x1b[2m(%d tokens)\x1b[0m\r\n",
					spinner[(i+l)%4], i, l, i*17+l)
				n += k
			}
		}
		written += n
		if written >= 32<<10 {
			w.Flush()
			if *rate > 0 {
				time.Sleep(time.Duration(float64(written) / float64(*rate) * float64(time.Second)))
			}
			written = 0
		}
	}
}
