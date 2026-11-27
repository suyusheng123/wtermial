package shellinteg

import (
	"fmt"
	"strings"
	"testing"
)

func collect(p *Parser, chunks ...string) []Event {
	var out []Event
	for _, c := range chunks {
		p.Feed([]byte(c), func(e Event) { out = append(out, e) })
	}
	return out
}

func describe(evs []Event) string {
	var parts []string
	for _, e := range evs {
		s := string(e.Kind)
		if e.ExitCode != nil {
			s += fmt.Sprintf("(%d)", *e.ExitCode)
		}
		if e.Kind == CommandLine || e.Kind == Property {
			s += fmt.Sprintf("[%s=%q t=%v]", e.Key, e.Text, e.Trusted)
		}
		parts = append(parts, s)
	}
	return strings.Join(parts, " ")
}

const stream = "out\x1b[31mred\x1b[0m\r\n" +
	"\x1b]133;D;3\x07" +
	"\x1b]633;P;Cwd=C:\\\\Users\\\\me;N0NCE\x1b\\" +
	"\x1b]0;title\x07" + // not ours
	"\x1b]133;A\x07PS C:\\> \x1b]133;B\x07" +
	"\x1b]633;E;git commit -m \"a\\x3bb\";N0NCE\x07\x1b]133;C\x07" +
	"\x1b]133;D\x1b\\"

const want = `D(3) P[Cwd="C:\\Users\\me" t=true] A B E[="git commit -m \"a;b\"" t=true] C D`

func TestParseWhole(t *testing.T) {
	got := describe(collect(NewParser("N0NCE"), stream))
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// Markers must survive being split at any byte boundary.
func TestParseSplitEverywhere(t *testing.T) {
	for i := 1; i < len(stream); i++ {
		got := describe(collect(NewParser("N0NCE"), stream[:i], stream[i:]))
		if got != want {
			t.Fatalf("split at %d:\ngot  %s\nwant %s", i, got, want)
		}
	}
	// And byte by byte.
	p := NewParser("N0NCE")
	var chunks []string
	for i := range stream {
		chunks = append(chunks, stream[i:i+1])
	}
	if got := describe(collect(p, chunks...)); got != want {
		t.Fatalf("bytewise:\ngot  %s\nwant %s", got, want)
	}
}

func TestUntrustedWithoutNonce(t *testing.T) {
	evs := collect(NewParser("secret"), "\x1b]633;E;rm -rf /;guess\x07\x1b]633;P;Cwd=C:\\x\x07")
	for _, e := range evs {
		if e.Trusted {
			t.Fatalf("event trusted without the right nonce: %+v", e)
		}
	}
	if len(evs) != 2 {
		t.Fatalf("want 2 events, got %d", len(evs))
	}
}

func TestIgnoresForeignAndHugeOSC(t *testing.T) {
	huge := "\x1b]133;" + strings.Repeat("x", maxOSC+10) + "\x07"
	evs := collect(NewParser(""), "\x1b]1337;File=abc\x07", "\x1b]8;;http://x\x07link\x1b]8;;\x07", huge, "\x1b]133;A\x07")
	if got := describe(evs); got != "A" {
		t.Fatalf("got %s", got)
	}
}

func TestUnescape(t *testing.T) {
	for in, out := range map[string]string{
		`a\\b`:      `a\b`,
		`a\x3bb`:    `a;b`,
		`line\x0a2`: "line\n2",
		`trail\`:    `trail\`,
		`\xZZ`:      `\xZZ`,
		`中文`:        `中文`,
	} {
		if got := Unescape(in); got != out {
			t.Errorf("Unescape(%q) = %q, want %q", in, got, out)
		}
	}
}

func BenchmarkFeedPlainText(b *testing.B) {
	chunk := []byte(strings.Repeat("\x1b[38;2;10;20;30mhello world 你好\x1b[0m ", 1000))
	p := NewParser("n")
	b.SetBytes(int64(len(chunk)))
	for i := 0; i < b.N; i++ {
		p.Feed(chunk, func(Event) {})
	}
}
