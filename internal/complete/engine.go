package complete

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"wterm/internal/history"
)

// Request is a completion query for the line typed at a prompt.
type Request struct {
	Line   string `json:"line"`
	Cursor int    `json:"cursor"` // rune index
	Cwd    string `json:"cwd"`
	Kind   string `json:"kind"` // powershell | cmd | bash
}

// Response replaces runes [Start, End) of the line with the chosen item.
type Response struct {
	Start  int     `json:"start"`
	End    int     `json:"end"`
	Items  []Item  `json:"items"`
	Ghost  string  `json:"ghost"`  // history prediction: text to append at the end of the line
	Auto   bool    `json:"auto"`   // worth showing the list without being asked
	Source string  `json:"source"` // which provider answered (diagnostics)
	Ms     float64 `json:"ms"`
	// Retry: PowerShell's completion helper is still starting (it loads
	// modules for a second or two); ask again shortly for its answer.
	Retry bool `json:"retry"`
}

// Engine answers completion requests.
type Engine struct {
	specs map[string]*Spec
	path  pathCommands
	gens  generators
	hist  *history.Store
	pwsh  *pwshHelper
}

const (
	maxItems    = 80
	pwshTimeout = 300 * time.Millisecond
	genTimeout  = 400 * time.Millisecond
)

// New creates an engine. hist may be nil.
func New(hist *history.Store) (*Engine, error) {
	specs, err := LoadSpecs()
	if err != nil {
		return nil, err
	}
	e := &Engine{specs: specs, hist: hist}
	exe := filepath.Join(os.Getenv("SystemRoot"), `System32\WindowsPowerShell\v1.0\powershell.exe`)
	if p, err := exec.LookPath("pwsh.exe"); err == nil {
		exe = p // PowerShell 7 completes faster and knows more
	}
	e.pwsh = newPwshHelper(exe)
	e.path.list() // start the PATH scan
	return e, nil
}

// WarmPowerShell starts the TabExpansion2 helper ahead of first use.
func (e *Engine) WarmPowerShell() { e.pwsh.Warm() }

// Close stops helper processes.
func (e *Engine) Close() { e.pwsh.Close() }

// Complete computes suggestions and the history prediction.
func (e *Engine) Complete(ctx context.Context, req Request) Response {
	t0 := time.Now()
	r := []rune(req.Line)
	if req.Cursor < 0 || req.Cursor > len(r) {
		req.Cursor = len(r)
	}
	resp := e.complete(ctx, req)
	if req.Cursor == len(r) && strings.TrimSpace(req.Line) != "" && e.hist != nil {
		if p, err := e.hist.Predict(ctx, req.Line, req.Cwd, 1, time.Now()); err == nil && len(p) > 0 {
			resp.Ghost = p[0].Command[len(req.Line):]
		}
	}
	if len(resp.Items) > maxItems {
		resp.Items = resp.Items[:maxItems]
	}
	resp.Ms = float64(time.Since(t0).Microseconds()) / 1000
	return resp
}

func (e *Engine) complete(ctx context.Context, req Request) Response {
	p := Parse(req.Line, req.Cursor, req.Kind)
	tok := p.Cur
	resp := Response{Start: tok.Start, End: tok.End}

	// First word: a command name (or a path to a script/program).
	if len(p.Words) == 0 {
		if tok.Text == "" {
			return resp
		}
		if looksLikePath(tok.Text) {
			resp.Items = pathItems(req.Cwd, tok.Text, tok.Quote, req.Kind, false)
			resp.Source = "path"
		} else if req.Kind == "powershell" {
			if pr, ok := e.fromPwsh(ctx, req); ok {
				return e.merge(pr, e.commandItems(tok.Text, req.Kind), tok.Text)
			}
			resp.Items = e.commandItems(tok.Text, req.Kind)
			resp.Source = "commands"
			resp.Retry = e.pwsh.warming()
		} else {
			resp.Items = e.commandItems(tok.Text, req.Kind)
			resp.Source = "commands"
		}
		sortItems(resp.Items, tok.Text)
		resp.Auto = len(resp.Items) > 0
		return resp
	}

	cmd := CommandName(p.Words[0])
	if spec := e.specs[cmd]; spec != nil {
		items, arg := specItems(spec, p.Words[1:], tok.Text)
		if arg != nil && !strings.HasPrefix(tok.Text, "-") {
			if arg.Generator != "" {
				gctx, cancel := context.WithTimeout(ctx, genTimeout)
				items = append(items, filterPrefix(e.gens.run(gctx, arg.Generator, req.Cwd), tok.Text)...)
				cancel()
			}
			if arg.Template == "filepaths" || arg.Template == "folders" {
				if tok.Text != "" || len(items) == 0 {
					items = append(items, pathItems(req.Cwd, tok.Text, tok.Quote, req.Kind, arg.Template == "folders")...)
				}
			}
		}
		sortItems(items, tok.Text)
		resp.Items = dedupe(items)
		resp.Source = "spec:" + cmd
		resp.Auto = len(resp.Items) > 0
		return resp
	}

	// Unknown command: PowerShell knows its cmdlets' parameters and paths.
	if req.Kind == "powershell" {
		if pr, ok := e.fromPwsh(ctx, req); ok {
			pr.Auto = tok.Text != "" && len(pr.Items) > 0
			return pr
		}
		resp.Retry = e.pwsh.warming()
	}
	if tok.Text != "" {
		resp.Items = pathItems(req.Cwd, tok.Text, tok.Quote, req.Kind, false)
		resp.Source = "path"
		resp.Auto = len(resp.Items) > 0 && looksLikePath(tok.Text)
	}
	return resp
}

func (e *Engine) fromPwsh(ctx context.Context, req Request) (Response, bool) {
	pctx, cancel := context.WithTimeout(ctx, pwshTimeout)
	defer cancel()
	pr, err := e.pwsh.complete(pctx, req.Line, req.Cursor, req.Cwd)
	if err != nil || pr == nil {
		return Response{}, false
	}
	start := runeIndex(req.Line, pr.Start)
	end := runeIndex(req.Line, pr.Start+pr.Len)
	resp := Response{Start: start, End: end, Source: "powershell"}
	for _, it := range pr.Items {
		kind := pwshKind(it.K)
		desc := it.H
		if desc == it.D || desc == it.T {
			desc = ""
		}
		resp.Items = append(resp.Items, Item{Text: it.T, Display: it.D, Kind: kind, Desc: firstLine(desc)})
	}
	resp.Auto = len(resp.Items) > 0
	return resp, true
}

// merge adds extra command items (specs, PATH) after PowerShell's results.
func (e *Engine) merge(pr Response, extra []Item, tok string) Response {
	seen := map[string]bool{}
	for _, it := range pr.Items {
		seen[strings.ToLower(it.Text)] = true
	}
	for _, it := range extra {
		if !seen[strings.ToLower(it.Text)] {
			pr.Items = append(pr.Items, it)
		}
	}
	pr.Auto = tok != "" && len(pr.Items) > 0
	return pr
}

func filterPrefix(items []Item, tok string) []Item {
	lt := strings.ToLower(tok)
	var out []Item
	for _, it := range items {
		if strings.HasPrefix(strings.ToLower(it.Text), lt) && it.Text != tok {
			out = append(out, it)
		}
	}
	return out
}

func dedupe(items []Item) []Item {
	seen := map[string]bool{}
	out := items[:0]
	for _, it := range items {
		if seen[it.Text] {
			continue
		}
		seen[it.Text] = true
		out = append(out, it)
	}
	return out
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		s = s[:i]
	}
	return s
}
