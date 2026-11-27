package complete

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParse(t *testing.T) {
	cases := []struct {
		line, kind string
		cursor     int // -1 = end
		words      []string
		tok        string
		start, end int
	}{
		{"git ch", "bash", -1, []string{"git"}, "ch", 4, 6},
		{"git ", "bash", -1, []string{"git"}, "", 4, 4},
		{"git checkout main", "bash", 10, []string{"git"}, "checko", 4, 12},
		{`cd 'C:\Program Fi`, "powershell", -1, []string{"cd"}, `C:\Program Fi`, 3, 17},
		{`cd "My Do`, "cmd", -1, []string{"cd"}, "My Do", 3, 9},
		{`ls My\ Do`, "bash", -1, []string{"ls"}, "My Do", 3, 9},
		{"echo a | gr", "bash", -1, nil, "gr", 9, 11},
		{"dir & git sw", "cmd", -1, []string{"git"}, "sw", 10, 12},
		{"Get-ChildItem -Pa", "powershell", -1, []string{"Get-ChildItem"}, "-Pa", 14, 17},
		{"git commit -m \"中文 msg", "bash", -1, []string{"git", "commit", "-m"}, "中文 msg", 14, 21},
		// Cursor just inside a closing quote: the quote belongs to the token.
		{`cd 'My Docs\'`, "powershell", 12, []string{"cd"}, `My Docs\`, 3, 13},
	}
	for _, c := range cases {
		cur := c.cursor
		if cur < 0 {
			cur = len([]rune(c.line))
		}
		p := Parse(c.line, cur, c.kind)
		if strings.Join(p.Words, "|") != strings.Join(c.words, "|") || p.Cur.Text != c.tok || p.Cur.Start != c.start || p.Cur.End != c.end {
			t.Errorf("Parse(%q@%d) = words %q tok %q [%d,%d); want %q %q [%d,%d)",
				c.line, cur, p.Words, p.Cur.Text, p.Cur.Start, p.Cur.End, c.words, c.tok, c.start, c.end)
		}
	}
}

func texts(items []Item) []string {
	var out []string
	for _, it := range items {
		out = append(out, it.Text)
	}
	return out
}

func has(items []Item, text string) bool {
	for _, it := range items {
		if it.Text == text {
			return true
		}
	}
	return false
}

func TestSpecs(t *testing.T) {
	specs, err := LoadSpecs()
	if err != nil {
		t.Fatal(err)
	}
	git := specs["git"]
	items, _ := specItems(git, nil, "ch")
	if got := texts(items); len(got) != 2 || !has(items, "checkout") || !has(items, "cherry-pick") {
		t.Fatalf("git ch -> %q", got)
	}
	items, _ = specItems(git, []string{"commit"}, "--am")
	if !has(items, "--amend") {
		t.Fatalf("git commit --am -> %q", texts(items))
	}
	// Option value: after -m nothing is suggested from subcommands.
	items, arg := specItems(git, []string{"commit", "-m"}, "")
	if len(items) != 0 || arg == nil {
		t.Fatalf("git commit -m <msg> -> %q arg=%v", texts(items), arg)
	}
	// Nested subcommand and fixed suggestions.
	items, _ = specItems(specs["claude"], []string{"--model"}, "o")
	if !has(items, "opus") {
		t.Fatalf("claude --model o -> %q", texts(items))
	}
	items, _ = specItems(specs["claude"], []string{"mcp"}, "")
	if !has(items, "add") || !has(items, "list") {
		t.Fatalf("claude mcp -> %q", texts(items))
	}
	if specs["pnpm"] == nil || specs["pip3"] == nil || specs["cd"] == nil {
		t.Fatal("alias names not registered")
	}
}

func TestPathQuoting(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "My Docs", "inner"), 0o755)
	os.MkdirAll(filepath.Join(dir, "src"), 0o755)
	os.WriteFile(filepath.Join(dir, "main.go"), nil, 0o644)
	os.WriteFile(filepath.Join(dir, "My Docs", "a b.txt"), nil, 0o644)
	os.WriteFile(filepath.Join(dir, ".hidden"), nil, 0o644)

	check := func(kind, tok string, quote rune, dirsOnly bool, want ...string) {
		t.Helper()
		got := texts(pathItems(dir, tok, quote, kind, dirsOnly))
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Errorf("%s %q -> %q, want %q", kind, tok, got, want)
		}
	}
	// Quotes are always closed, directories included.
	check("powershell", "", 0, false, `'My Docs\'`, `src\`, "main.go")
	check("powershell", "my", 0, false, `'My Docs\'`)
	check("powershell", `My Docs\`, '\'', false, `'My Docs\inner\'`, `'My Docs\a b.txt'`)
	check("cmd", "My", 0, false, `"My Docs\"`)
	check("cmd", `My Docs\a`, '"', false, `"My Docs\a b.txt"`)
	check("bash", "My", 0, false, `My\ Docs/`)
	check("bash", "My Docs/a", 0, false, `My\ Docs/a\ b.txt`)
	check("bash", "", 0, true, `My\ Docs/`, "src/")
	check("bash", ".h", 0, false, ".hidden")
}

func TestEngine(t *testing.T) {
	e, err := New(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "src"), 0o755)
	os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"scripts":{"build":"vite build","dev":"vite"}}`), 0o644)
	ctx := context.Background()

	r := e.Complete(ctx, Request{Line: "git ch", Cwd: dir, Kind: "cmd", Cursor: -1})
	if !has(r.Items, "checkout") || r.Start != 4 || r.End != 6 || !r.Auto {
		t.Fatalf("git ch -> %+v", r)
	}
	r = e.Complete(ctx, Request{Line: "npm run ", Cwd: dir, Kind: "cmd", Cursor: -1})
	if !has(r.Items, "build") || !has(r.Items, "dev") {
		t.Fatalf("npm run -> %q", texts(r.Items))
	}
	r = e.Complete(ctx, Request{Line: "cd s", Cwd: dir, Kind: "cmd", Cursor: -1})
	if got := texts(r.Items); len(got) != 1 || got[0] != `src\` {
		t.Fatalf("cd s -> %q", got)
	}
	r = e.Complete(ctx, Request{Line: "gi", Cwd: dir, Kind: "cmd", Cursor: -1})
	if !has(r.Items, "git") {
		t.Fatalf("gi -> %q", texts(r.Items))
	}
	r = e.Complete(ctx, Request{Line: "", Cwd: dir, Kind: "cmd", Cursor: -1})
	if len(r.Items) != 0 || r.Auto {
		t.Fatalf("empty line must not suggest: %+v", r)
	}
}

func TestGitGenerators(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) {
		c := exec.Command("git", args...)
		c.Dir = dir
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	run("init", "-q", "-b", "main")
	run("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x")
	run("branch", "feature/补全")
	os.WriteFile(filepath.Join(dir, "new file.txt"), nil, 0o644)

	e, _ := New(nil)
	defer e.Close()
	ctx := context.Background()
	r := e.Complete(ctx, Request{Line: "git checkout f", Cwd: dir, Kind: "bash", Cursor: -1})
	if !has(r.Items, "feature/补全") {
		t.Fatalf("branches -> %q", texts(r.Items))
	}
	r = e.Complete(ctx, Request{Line: "git add ", Cwd: dir, Kind: "bash", Cursor: -1})
	if !has(r.Items, "new file.txt") {
		t.Fatalf("changed files -> %q", texts(r.Items))
	}
}

func TestPowerShellHelper(t *testing.T) {
	e, _ := New(nil)
	defer e.Close()
	ctx := context.Background()
	// First call loads modules and may exceed the interactive timeout; wait
	// for the helper to become ready like the app's warm-up does.
	deadline := time.Now().Add(30 * time.Second)
	var r Response
	for time.Now().Before(deadline) {
		r = e.Complete(ctx, Request{Line: "Get-ChildI", Cwd: os.TempDir(), Kind: "powershell", Cursor: -1})
		if r.Source == "powershell" && has(r.Items, "Get-ChildItem") {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if r.Source != "powershell" || !has(r.Items, "Get-ChildItem") {
		t.Fatalf("cmdlet completion -> %+v", r)
	}
	// Parameters, with the replacement range from TabExpansion2.
	var samples []float64
	for i := 0; i < 10; i++ {
		r = e.Complete(ctx, Request{Line: "Get-ChildItem -Rec", Cwd: os.TempDir(), Kind: "powershell", Cursor: -1})
		samples = append(samples, r.Ms)
	}
	if !has(r.Items, "-Recurse") || r.Start != 14 || r.End != 18 {
		t.Fatalf("parameter completion -> %+v", r)
	}
	t.Logf("warm TabExpansion2 latency ms: %v", samples)
}
