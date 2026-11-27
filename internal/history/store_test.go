package history

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "h.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func code(n int) *int { return &n }

func commands(es []Entry) []string {
	var out []string
	for _, e := range es {
		out = append(out, e.Command)
	}
	return out
}

func TestAddAndSearch(t *testing.T) {
	s := open(t)
	ctx := context.Background()
	for i, c := range []string{
		"git status", "git commit -m 修复补全", "npm run build", "git status",
		"  secret --token abc", "", "cd E:\\claude_workspace", "go test ./...",
	} {
		ec := code(0)
		if c == "npm run build" {
			ec = code(2)
		}
		s.Add(Entry{Command: c, Cwd: `C:\proj`, Shell: "powershell", ExitCode: ec, StartedAt: int64(1000 + i)})
	}
	s.Add(Entry{Command: "dir", Cwd: `D:\other`, Shell: "cmd", StartedAt: 2000})
	s.Flush(ctx)

	n, _ := s.Count(ctx)
	if n != 7 { // 9 added - leading-space - empty
		t.Fatalf("count = %d, want 7", n)
	}

	all, _ := s.Search(ctx, Query{})
	got := commands(all)
	want := []string{"dir", "go test ./...", `cd E:\claude_workspace`, "git status", "npm run build", "git commit -m 修复补全"}
	if len(got) != len(want) {
		t.Fatalf("recent = %q, want %q (duplicates collapsed, newest first)", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("recent = %q, want %q", got, want)
		}
	}

	cases := map[string][]string{
		"git":         {"git status", "git commit -m 修复补全"},
		"commit 修复补全": {"git commit -m 修复补全"},
		"claude_w":    {`cd E:\claude_workspace`},
		"go":          {"go test ./..."}, // short term -> LIKE path
		"./.":         {"go test ./..."},
		"100%":        nil,
		"nomatch":     nil,
	}
	for q, want := range cases {
		res, err := s.Search(ctx, Query{Text: q})
		if err != nil {
			t.Fatalf("search %q: %v", q, err)
		}
		if g := commands(res); len(g) != len(want) || (len(g) > 0 && g[0] != want[0]) {
			t.Errorf("search %q = %q, want %q", q, g, want)
		}
	}

	failed, _ := s.Search(ctx, Query{FailedOnly: true})
	if g := commands(failed); len(g) != 1 || g[0] != "npm run build" {
		t.Errorf("failed only = %q", g)
	}
	other, _ := s.Search(ctx, Query{Cwd: `d:\OTHER`}) // Windows paths: case-insensitive
	if g := commands(other); len(g) != 1 || g[0] != "dir" || other[0].ExitCode != nil {
		t.Errorf("cwd filter = %+v", other)
	}
	// Mixed short and long terms: both must match.
	if g := commands(mustSearch(t, s, Query{Text: "-m commit"})); len(g) != 1 || g[0] != "git commit -m 修复补全" {
		t.Errorf("mixed terms = %q", g)
	}
	if g := commands(mustSearch(t, s, Query{Text: "zz status"})); len(g) != 0 {
		t.Errorf("short term ignored: %q", g)
	}
	// Time filter.
	if g := commands(mustSearch(t, s, Query{Since: 1007})); len(g) != 2 || g[0] != "dir" {
		t.Errorf("since = %q", g)
	}
}

func mustSearch(t *testing.T, s *Store, q Query) []Entry {
	t.Helper()
	es, err := s.Search(context.Background(), q)
	if err != nil {
		t.Fatal(err)
	}
	return es
}

func TestPredictFrecency(t *testing.T) {
	s := open(t)
	ctx := context.Background()
	now := time.Now()
	ms := func(d time.Duration) int64 { return now.Add(-d).UnixMilli() }
	// "git status" ran often but long ago; "git stash" once, just now, here.
	for i := 0; i < 9; i++ {
		s.Add(Entry{Command: "git status", Cwd: `C:\a`, ExitCode: code(0), StartedAt: ms(30 * 24 * time.Hour)})
	}
	s.Add(Entry{Command: "git stash", Cwd: `C:\proj`, ExitCode: code(0), StartedAt: ms(time.Minute)})
	s.Add(Entry{Command: "git stash pop", Cwd: `C:\proj`, ExitCode: code(1), StartedAt: ms(time.Minute)})
	s.Add(Entry{Command: "Git Status", Cwd: `C:\proj`, ExitCode: code(0), StartedAt: ms(time.Minute)})
	s.Flush(ctx)

	p, err := s.Predict(ctx, "git st", `c:\PROJ`, 5, now)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, x := range p {
		got = append(got, x.Command)
	}
	if len(got) != 3 || got[0] != "git stash" || got[2] != "git status" {
		t.Fatalf("predict = %q (case-sensitive prefix, recent+here first, always-failed penalized)", got)
	}
	if p, _ := s.Predict(ctx, "git stash", "", 5, now); len(p) != 1 || p[0].Command != "git stash pop" {
		t.Fatalf("exact match must not be suggested: %+v", p)
	}
	if p, _ := s.Predict(ctx, "中", "", 5, now); len(p) != 0 {
		t.Fatalf("unexpected %+v", p)
	}
}
