package complete

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

// pwshScript answers one JSON request per stdin line with TabExpansion2.
// It runs without the user's profile, so it knows built-in cmdlets,
// installed modules, parameters and paths, but not functions or variables
// defined in the user's live session.
const pwshScript = `
$ErrorActionPreference = 'SilentlyContinue'
$u = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $u
[Console]::OutputEncoding = $u
$in = [Console]::In
while ($null -ne ($line = $in.ReadLine())) {
  $o = $null
  try {
    $r = $line | ConvertFrom-Json
    if ($r.cwd) { Set-Location -LiteralPath $r.cwd }
    $c = TabExpansion2 -inputScript $r.line -cursorColumn ([int]$r.cursor)
    $items = @()
    foreach ($m in ($c.CompletionMatches | Select-Object -First 80)) {
      $tip = [string]$m.ToolTip
      if ($tip.Length -gt 160) { $tip = $tip.Substring(0, 160) }
      $items += ,@{ t = $m.CompletionText; d = $m.ListItemText; k = [string]$m.ResultType; h = $tip }
    }
    $o = @{ id = $r.id; start = $c.ReplacementIndex; len = $c.ReplacementLength; items = $items }
  } catch {
    $o = @{ id = $r.id; error = [string]$_ }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $o -Compress -Depth 4))
  [Console]::Out.Flush()
}
`

type pwshReq struct {
	ID     int64  `json:"id"`
	Line   string `json:"line"`
	Cursor int    `json:"cursor"` // UTF-16 index, as .NET counts
	Cwd    string `json:"cwd"`
}

type pwshItem struct {
	T string `json:"t"`
	D string `json:"d"`
	K string `json:"k"`
	H string `json:"h"`
}

type pwshResp struct {
	ID    int64      `json:"id"`
	Start int        `json:"start"`
	Len   int        `json:"len"`
	Items []pwshItem `json:"items"`
	Error string     `json:"error"`
}

// pwshHelper is a long-lived hidden powershell.exe answering completion
// requests. Requests are serialized; a busy helper returns errBusy so the
// UI never waits behind an older keystroke.
type pwshHelper struct {
	exe string

	mu     sync.Mutex // guards process fields
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	lines  chan []byte
	dead   chan struct{}
	busy   atomic.Bool
	nextID atomic.Int64
	ready  atomic.Bool  // answered at least once (module loading done)
	used   atomic.Int64 // unix nanos of the last request
}

// pwshIdle is how long the helper may sit unused before it is stopped. It
// costs ~65 MB and restarts on the next PowerShell completion request.
const pwshIdle = 3 * time.Minute

var errBusy = errors.New("pwsh helper busy")

func newPwshHelper(exe string) *pwshHelper { return &pwshHelper{exe: exe} }

func (h *pwshHelper) start() error {
	if h.cmd != nil {
		select {
		case <-h.dead:
		default:
			return nil // running
		}
	}
	u := utf16.Encode([]rune(pwshScript))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		b[2*i], b[2*i+1] = byte(c), byte(c>>8)
	}
	cmd := hiddenCmd(context.Background(), "", h.exe, "-NoLogo", "-NoProfile", "-NonInteractive",
		"-ExecutionPolicy", "Bypass", "-EncodedCommand", base64.StdEncoding.EncodeToString(b))
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	if p, err := windows.OpenProcess(windows.PROCESS_SET_INFORMATION, false, uint32(cmd.Process.Pid)); err == nil {
		windows.SetPriorityClass(p, windows.BELOW_NORMAL_PRIORITY_CLASS)
		windows.CloseHandle(p)
	}
	lines := make(chan []byte, 4)
	dead := make(chan struct{})
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64<<10), 4<<20)
		for sc.Scan() {
			lines <- append([]byte(nil), sc.Bytes()...)
		}
		close(dead)
		cmd.Wait()
	}()
	h.cmd, h.stdin, h.lines, h.dead = cmd, stdin, lines, dead
	h.ready.Store(false)
	h.used.Store(time.Now().UnixNano())
	go h.reapWhenIdle(cmd, dead)
	return nil
}

// reapWhenIdle stops this helper process once it has gone unused for pwshIdle.
func (h *pwshHelper) reapWhenIdle(cmd *exec.Cmd, dead chan struct{}) {
	t := time.NewTicker(pwshIdle / 6)
	defer t.Stop()
	for {
		select {
		case <-dead:
			return
		case <-t.C:
		}
		if time.Since(time.Unix(0, h.used.Load())) < pwshIdle || !h.busy.CompareAndSwap(false, true) {
			continue
		}
		h.mu.Lock()
		if h.cmd == cmd {
			h.stdin.Close()
			cmd.Process.Kill()
		}
		h.mu.Unlock()
		h.busy.Store(false)
		return
	}
}

// warming reports whether the helper is running but has not answered yet
// (PowerShell is still loading its modules).
func (h *pwshHelper) warming() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cmd == nil {
		return false
	}
	select {
	case <-h.dead:
		return false
	default:
	}
	return !h.ready.Load()
}

// Warm starts the helper and runs one completion so modules are loaded
// before the user needs them.
func (h *pwshHelper) Warm() {
	go h.complete(context.Background(), "Get-Ch", 6, "")
}

// complete runs TabExpansion2. cursor is a rune index into line.
func (h *pwshHelper) complete(ctx context.Context, line string, cursor int, cwd string) (*pwshResp, error) {
	if !h.busy.CompareAndSwap(false, true) {
		return nil, errBusy
	}
	defer h.busy.Store(false)
	h.used.Store(time.Now().UnixNano())
	h.mu.Lock()
	if err := h.start(); err != nil {
		h.mu.Unlock()
		return nil, err
	}
	stdin, lines, dead := h.stdin, h.lines, h.dead
	h.mu.Unlock()

	// Drop answers to requests that timed out earlier.
drain:
	for {
		select {
		case <-lines:
		default:
			break drain
		}
	}
	id := h.nextID.Add(1)
	r := []rune(line)
	if cursor > len(r) {
		cursor = len(r)
	}
	req, _ := json.Marshal(pwshReq{ID: id, Line: line, Cursor: utf16Len(r[:cursor]), Cwd: cwd})
	if _, err := stdin.Write(append(req, '\n')); err != nil {
		return nil, err
	}
	for {
		select {
		case l := <-lines:
			var resp pwshResp
			if json.Unmarshal(l, &resp) != nil || resp.ID != id {
				continue // stale answer
			}
			h.ready.Store(true)
			if resp.Error != "" {
				return nil, errors.New(resp.Error)
			}
			return &resp, nil
		case <-dead:
			return nil, errors.New("pwsh helper exited")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// Close stops the helper process.
func (h *pwshHelper) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cmd != nil && h.cmd.Process != nil {
		h.stdin.Close()
		h.cmd.Process.Kill()
	}
}

func utf16Len(r []rune) int {
	n := 0
	for _, c := range r {
		if c >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// runeIndex converts a UTF-16 offset in line to a rune index.
func runeIndex(line string, u16 int) int {
	n := 0
	for i, c := range []rune(line) {
		if n >= u16 {
			return i
		}
		if c >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return len([]rune(line))
}

// pwshKind maps a CompletionResultType to our item kinds.
func pwshKind(k string) string {
	switch k {
	case "Command":
		return "command"
	case "ParameterName":
		return "option"
	case "ProviderContainer":
		return "dir"
	case "ProviderItem":
		return "file"
	case "ParameterValue", "Property", "Method", "Type", "Variable", "Namespace":
		return "param"
	}
	return strings.ToLower(k)
}
