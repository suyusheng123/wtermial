package complete

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const createNoWindow = 0x08000000

// hiddenCmd builds a command that never flashes a console window (we are a
// GUI process).
func hiddenCmd(ctx context.Context, dir, name string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, name, args...)
	c.Dir = dir
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	return c
}

type genEntry struct {
	at    time.Time
	items []Item
}

// generators produce dynamic argument values, cached briefly per directory.
type generators struct {
	mu    sync.Mutex
	cache map[string]genEntry
}

const genTTL = 5 * time.Second

func (g *generators) run(ctx context.Context, name, cwd string) []Item {
	key := name + "\x00" + cwd
	g.mu.Lock()
	if e, ok := g.cache[key]; ok && time.Since(e.at) < genTTL {
		g.mu.Unlock()
		return e.items
	}
	g.mu.Unlock()
	var items []Item
	switch name {
	case "git-branches":
		items = gitLines(ctx, cwd, "branch", "git", "for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads", "refs/remotes")
	case "git-remotes":
		items = gitLines(ctx, cwd, "remote", "git", "remote")
	case "git-changed":
		items = gitChanged(ctx, cwd)
	case "npm-scripts":
		items = npmScripts(cwd)
	case "npm-deps":
		items = npmDeps(cwd)
	}
	g.mu.Lock()
	if g.cache == nil {
		g.cache = map[string]genEntry{}
	}
	g.cache[key] = genEntry{time.Now(), items}
	g.mu.Unlock()
	return items
}

func gitLines(ctx context.Context, cwd, desc string, name string, args ...string) []Item {
	out, err := hiddenCmd(ctx, cwd, name, args...).Output()
	if err != nil {
		return nil
	}
	var items []Item
	for _, l := range strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasSuffix(l, "/HEAD") {
			continue
		}
		items = append(items, Item{Text: l, Display: l, Kind: "arg", Desc: desc})
	}
	return items
}

func gitChanged(ctx context.Context, cwd string) []Item {
	out, err := hiddenCmd(ctx, cwd, "git", "-c", "core.quotepath=off", "status", "--porcelain").Output()
	if err != nil {
		return nil
	}
	var items []Item
	for _, l := range strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n") {
		if len(l) < 4 {
			continue
		}
		state, p := strings.TrimSpace(l[:2]), l[3:]
		if i := strings.Index(p, " -> "); i >= 0 {
			p = p[i+4:]
		}
		p = strings.Trim(p, `"`)
		desc := map[string]string{"M": "已修改", "A": "已添加", "D": "已删除", "??": "未跟踪", "R": "已重命名", "MM": "已修改", "AM": "已添加"}[state]
		if desc == "" {
			desc = state
		}
		items = append(items, Item{Text: p, Display: p, Kind: "file", Desc: desc})
	}
	return items
}

// findUp locates name in cwd or a parent directory.
func findUp(cwd, name string) string {
	for d := cwd; ; {
		p := filepath.Join(d, name)
		if _, err := os.Stat(p); err == nil {
			return p
		}
		parent := filepath.Dir(d)
		if parent == d {
			return ""
		}
		d = parent
	}
}

func readPackageJSON(cwd string) map[string]json.RawMessage {
	p := findUp(cwd, "package.json")
	if p == "" {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return m
}

func npmScripts(cwd string) []Item {
	var scripts map[string]string
	if raw, ok := readPackageJSON(cwd)["scripts"]; ok {
		json.Unmarshal(raw, &scripts)
	}
	var items []Item
	for k, v := range scripts {
		items = append(items, Item{Text: k, Display: k, Kind: "arg", Desc: v})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Text < items[j].Text })
	return items
}

func npmDeps(cwd string) []Item {
	pkg := readPackageJSON(cwd)
	var items []Item
	for _, field := range []string{"dependencies", "devDependencies"} {
		var deps map[string]string
		if raw, ok := pkg[field]; ok {
			json.Unmarshal(raw, &deps)
		}
		for k, v := range deps {
			items = append(items, Item{Text: k, Display: k, Kind: "arg", Desc: v})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Text < items[j].Text })
	return items
}
