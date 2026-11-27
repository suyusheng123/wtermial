package complete

import (
	"embed"
	"encoding/json"
	"path"
	"sort"
	"strings"
)

// Item is one suggestion.
type Item struct {
	Text    string `json:"text"`    // inserted text (already quoted)
	Display string `json:"display"` // label in the list
	Kind    string `json:"kind"`    // subcommand|option|arg|file|dir|command|param|history
	Desc    string `json:"desc,omitempty"`
}

// Spec describes a command, a subset of the Fig autocomplete spec shape.
type Spec struct {
	Name        Names     `json:"name"`
	Description string    `json:"description"`
	Subcommands []*Spec   `json:"subcommands"`
	Options     []*Option `json:"options"`
	Args        *Arg      `json:"args"`
}

// Option is a flag such as -m / --message.
type Option struct {
	Name        Names  `json:"name"`
	Description string `json:"description"`
	Args        *Arg   `json:"args"`
}

// Arg describes what a positional argument (or option value) accepts.
type Arg struct {
	Name        string   `json:"name"`
	Template    string   `json:"template"`    // "filepaths" | "folders"
	Generator   string   `json:"generator"`   // dynamic source, see generators
	Suggestions []string `json:"suggestions"` // fixed values
}

// Names accepts "x" or ["x","y"] in JSON.
type Names []string

func (n *Names) UnmarshalJSON(b []byte) error {
	var one string
	if json.Unmarshal(b, &one) == nil {
		*n = Names{one}
		return nil
	}
	var many []string
	if err := json.Unmarshal(b, &many); err != nil {
		return err
	}
	*n = many
	return nil
}

func (n Names) has(w string) bool {
	for _, x := range n {
		if x == w {
			return true
		}
	}
	return false
}

//go:embed specs/*.json
var specFS embed.FS

// LoadSpecs parses the embedded specs, keyed by every command name.
func LoadSpecs() (map[string]*Spec, error) {
	out := map[string]*Spec{}
	entries, err := specFS.ReadDir("specs")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		b, err := specFS.ReadFile(path.Join("specs", e.Name()))
		if err != nil {
			return nil, err
		}
		var s Spec
		if err := json.Unmarshal(b, &s); err != nil {
			return nil, err
		}
		for _, n := range s.Name {
			out[strings.ToLower(n)] = &s
		}
	}
	return out, nil
}

// specState is where the words typed so far leave us inside a spec.
type specState struct {
	node       *Spec
	pendingArg *Arg // previous word was an option that takes a value
	positional int  // positional args already given to node
}

// walk follows subcommands and options through the typed words (excluding
// the command name itself).
func walk(root *Spec, words []string) specState {
	st := specState{node: root}
	for _, w := range words {
		if st.pendingArg != nil {
			st.pendingArg = nil
			continue
		}
		if strings.HasPrefix(w, "-") && len(w) > 1 {
			name, _, hasValue := strings.Cut(w, "=")
			if o := findOption(st.node, name); o != nil && o.Args != nil && !hasValue {
				st.pendingArg = o.Args
			}
			continue
		}
		if sub := findSub(st.node, w); sub != nil {
			st = specState{node: sub}
			continue
		}
		st.positional++
	}
	return st
}

func findSub(s *Spec, w string) *Spec {
	for _, sub := range s.Subcommands {
		if sub.Name.has(w) {
			return sub
		}
	}
	return nil
}

func findOption(s *Spec, w string) *Option {
	for _, o := range s.Options {
		if o.Name.has(w) {
			return o
		}
	}
	return nil
}

// specItems returns suggestions for the current token plus the argument
// template (if any) the caller should fill with paths/generators.
func specItems(root *Spec, words []string, tok string) (items []Item, arg *Arg) {
	st := walk(root, words)
	if st.pendingArg != nil {
		return fixed(st.pendingArg, tok), st.pendingArg
	}
	lt := strings.ToLower(tok)
	if strings.HasPrefix(tok, "-") {
		for _, o := range st.node.Options {
			for _, n := range o.Name {
				if strings.HasPrefix(strings.ToLower(n), lt) && n != tok {
					items = append(items, Item{Text: n, Display: strings.Join(o.Name, ", "), Kind: "option", Desc: o.Description})
					break
				}
			}
		}
		return items, nil
	}
	for _, sub := range st.node.Subcommands {
		for _, n := range sub.Name {
			if strings.HasPrefix(strings.ToLower(n), lt) && n != tok {
				items = append(items, Item{Text: n, Display: n, Kind: "subcommand", Desc: sub.Description})
				break
			}
		}
	}
	if st.node.Args != nil {
		items = append(items, fixed(st.node.Args, tok)...)
		arg = st.node.Args
	}
	return items, arg
}

func fixed(a *Arg, tok string) []Item {
	var out []Item
	lt := strings.ToLower(tok)
	for _, s := range a.Suggestions {
		if strings.HasPrefix(strings.ToLower(s), lt) && s != tok {
			out = append(out, Item{Text: s, Display: s, Kind: "arg"})
		}
	}
	return out
}

// sortItems orders suggestions: exact-case prefix first, then by kind
// priority, then alphabetically.
func sortItems(items []Item, tok string) {
	rank := map[string]int{"subcommand": 0, "arg": 1, "param": 1, "dir": 2, "file": 3, "option": 4, "command": 5}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		ap, bp := strings.HasPrefix(a.Display, tok), strings.HasPrefix(b.Display, tok)
		if ap != bp {
			return ap
		}
		if rank[a.Kind] != rank[b.Kind] {
			return rank[a.Kind] < rank[b.Kind]
		}
		return strings.ToLower(a.Display) < strings.ToLower(b.Display)
	})
}
