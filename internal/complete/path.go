package complete

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const maxPathItems = 120

// pathItems lists directory entries that complete tok (an unquoted, possibly
// partial path) relative to cwd. Results are quoted for the shell. A
// directory keeps an open quote so completion can continue inside it.
func pathItems(cwd, tok string, quote rune, kind string, dirsOnly bool) []Item {
	sep := `\`
	if kind == "bash" {
		sep = "/"
	}
	// Split typed text into the directory part (kept verbatim) and the
	// partial name being completed.
	dirPart, partial := "", tok
	if i := strings.LastIndexAny(tok, `\/`); i >= 0 {
		dirPart, partial = tok[:i+1], tok[i+1:]
	}
	base := dirPart
	switch {
	case strings.HasPrefix(base, "~") && kind != "cmd":
		home, _ := os.UserHomeDir()
		base = home + base[1:]
	case kind == "bash" && len(base) >= 2 && base[0] == '/' && (len(base) == 2 || base[2] == '/'):
		base = base[1:2] + ":" + base[2:] // /c/Users -> c:/Users
	}
	if base == "" {
		base = "."
	}
	if !filepath.IsAbs(base) && !(len(base) >= 2 && base[1] == ':') {
		base = filepath.Join(cwd, base)
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	lp := strings.ToLower(partial)
	showHidden := strings.HasPrefix(partial, ".")
	type ent struct {
		name string
		dir  bool
	}
	var list []ent
	for _, e := range entries {
		name := e.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		if !strings.HasPrefix(strings.ToLower(name), lp) {
			continue
		}
		dir := e.IsDir()
		if !dir && e.Type()&os.ModeSymlink != 0 {
			if st, err := os.Stat(filepath.Join(base, name)); err == nil && st.IsDir() {
				dir = true
			}
		}
		if dirsOnly && !dir {
			continue
		}
		list = append(list, ent{name, dir})
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].dir != list[j].dir {
			return list[i].dir
		}
		return strings.ToLower(list[i].name) < strings.ToLower(list[j].name)
	})
	if len(list) > maxPathItems {
		list = list[:maxPathItems]
	}
	items := make([]Item, 0, len(list))
	for _, e := range list {
		raw := dirPart + e.name
		kindName := "file"
		display := e.name
		if e.dir {
			raw += sep
			kindName = "dir"
			display += sep
		}
		if raw == tok && !e.dir {
			continue
		}
		// Quotes are always closed (Enter must work at any time); for a
		// directory the UI puts the cursor back inside the closing quote.
		items = append(items, Item{Text: quotePath(raw, quote, kind, true), Display: display, Kind: kindName})
	}
	return items
}

// quotePath quotes a path for the shell. closeQuote=false leaves a quote
// open (directories) so the user can keep completing inside it.
func quotePath(p string, quote rune, kind string, closeQuote bool) string {
	needs := quote != 0 || strings.ContainsAny(p, specialChars(kind))
	if !needs {
		return p
	}
	switch kind {
	case "bash":
		if quote == '"' || quote == '\'' {
			q := string(quote)
			return q + p + map[bool]string{true: q, false: ""}[closeQuote]
		}
		var b strings.Builder
		for _, c := range p {
			if strings.ContainsRune(specialChars(kind), c) {
				b.WriteByte('\\')
			}
			b.WriteRune(c)
		}
		return b.String()
	case "powershell":
		if quote == '"' {
			return `"` + p + map[bool]string{true: `"`, false: ""}[closeQuote]
		}
		return `'` + strings.ReplaceAll(p, `'`, `''`) + map[bool]string{true: `'`, false: ""}[closeQuote]
	default: // cmd
		return `"` + p + map[bool]string{true: `"`, false: ""}[closeQuote]
	}
}

func specialChars(kind string) string {
	switch kind {
	case "bash":
		return " \t()'\"$&;|<>*?!`\\[]{}#"
	case "powershell":
		return " \t(){};,`$&'\"#@|<>"
	default:
		return " \t&()^;,=<>|"
	}
}

// looksLikePath reports whether a token is clearly a path being typed.
func looksLikePath(tok string) bool {
	return strings.ContainsAny(tok, `\/`) || strings.HasPrefix(tok, ".") || strings.HasPrefix(tok, "~") ||
		(len(tok) >= 2 && tok[1] == ':')
}
