// Package shellinteg injects shell-integration scripts into launched shells
// and parses the markers (OSC 133 / 633) they emit.
package shellinteg

import (
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf16"
)

//go:embed scripts/wterm.ps1
var psScript string

//go:embed scripts/wterm.bash
var bashScript string

// Kind identifies how a shell can be integrated.
type Kind string

const (
	KindPowerShell Kind = "powershell"
	KindCmd        Kind = "cmd"
	KindBash       Kind = "bash"
	KindNone       Kind = ""
)

// NewNonce returns a random token that authenticates markers carrying data
// (command line, cwd) so program output cannot forge history entries.
func NewNonce() string {
	b := make([]byte, 12)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// Launch is the result of preparing a shell for integration.
type Launch struct {
	Cmdline string
	Env     map[string]string
}

var (
	bashOnce sync.Once
	bashPath string
)

// writeBashScript drops the bash script where bash can read it.
func writeBashScript() string {
	bashOnce.Do(func() {
		dir := filepath.Join(os.Getenv("LOCALAPPDATA"), "WTerm", "shell")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return
		}
		p := filepath.Join(dir, "wterm.bash")
		if err := os.WriteFile(p, []byte(strings.ReplaceAll(bashScript, "\r\n", "\n")), 0o644); err == nil {
			bashPath = p
		}
	})
	return bashPath
}

// Prepare returns the command line and extra environment that load the
// integration for the given shell. exe is the quoted executable path,
// baseArgs the shell's normal arguments.
func Prepare(kind Kind, exe, baseArgs, nonce string, env map[string]string) Launch {
	l := Launch{Cmdline: strings.TrimSpace(exe + " " + baseArgs), Env: map[string]string{}}
	for k, v := range env {
		l.Env[k] = v
	}
	switch kind {
	case KindPowerShell:
		// -EncodedCommand is not subject to the execution policy (Win10
		// clients default to Restricted, which would block a .ps1 file).
		l.Env["WTERM_NONCE"] = nonce
		l.Cmdline = exe + " -NoLogo -NoExit -EncodedCommand " + encodePS(psScript)
	case KindCmd:
		user := os.Getenv("PROMPT")
		if user == "" {
			user = "$P$G"
		}
		// cmd cannot report exit codes or the command line from its prompt;
		// the frontend supplies the typed line on Enter.
		l.Env["PROMPT"] = "$e]133;D$e\\$e]633;P;Cwd=$P;" + nonce + "$e\\$e]133;A$e\\" + user + "$e]133;B$e\\"
	case KindBash:
		if p := writeBashScript(); p != "" {
			l.Env["WTERM_NONCE"] = nonce
			l.Cmdline = exe + ` --init-file "` + filepath.ToSlash(p) + `" -i`
		}
	}
	return l
}

func encodePS(script string) string {
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		b[2*i] = byte(c)
		b[2*i+1] = byte(c >> 8)
	}
	return base64.StdEncoding.EncodeToString(b)
}
