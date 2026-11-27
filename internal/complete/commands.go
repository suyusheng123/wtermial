package complete

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var builtins = map[string][]string{
	"cmd": {"assoc", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo", "endlocal", "erase",
		"exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink", "move", "path", "pause", "popd", "prompt",
		"pushd", "rd", "ren", "rename", "rmdir", "set", "setlocal", "shift", "start", "time", "title", "type", "ver", "vol"},
	"bash": {"alias", "bg", "cd", "echo", "exit", "export", "fg", "history", "jobs", "pwd", "read", "set", "source",
		"type", "unalias", "unset", "which", "ls", "cat", "grep", "find", "less", "mkdir", "rm", "cp", "mv", "touch"},
}

// pathCommands caches the executables found on PATH.
type pathCommands struct {
	mu      sync.Mutex
	names   []string
	scanned time.Time
	busy    bool
}

var exeExts = map[string]bool{".exe": true, ".cmd": true, ".bat": true, ".com": true, ".ps1": true}

func (p *pathCommands) list() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.busy && time.Since(p.scanned) > time.Minute {
		p.busy = true
		go p.scan()
	}
	return p.names
}

func (p *pathCommands) scan() {
	seen := map[string]bool{}
	var names []string
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			ext := strings.ToLower(filepath.Ext(e.Name()))
			if !exeExts[ext] {
				continue
			}
			n := strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
			if k := strings.ToLower(n); !seen[k] {
				seen[k] = true
				names = append(names, n)
			}
		}
	}
	sort.Slice(names, func(i, j int) bool { return strings.ToLower(names[i]) < strings.ToLower(names[j]) })
	p.mu.Lock()
	p.names = names
	p.scanned = time.Now()
	p.busy = false
	p.mu.Unlock()
}

// commandItems completes the first word of a command.
func (e *Engine) commandItems(tok, kind string) []Item {
	if tok == "" {
		return nil
	}
	lt := strings.ToLower(tok)
	seen := map[string]bool{}
	var out []Item
	add := func(name, desc string) {
		k := strings.ToLower(name)
		if seen[k] || !strings.HasPrefix(k, lt) || name == tok {
			return
		}
		seen[k] = true
		out = append(out, Item{Text: name, Display: name, Kind: "command", Desc: desc})
	}
	for name, s := range e.specs {
		if !strings.HasPrefix(name, lt) {
			continue
		}
		add(name, s.Description)
	}
	for _, b := range builtins[kind] {
		add(b, "内置命令")
	}
	for _, n := range e.path.list() {
		if len(out) >= 60 {
			break
		}
		add(n, "")
	}
	return out
}
