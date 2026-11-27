package session

import (
	"os"
	"os/exec"
	"path/filepath"

	"wterm/internal/shellinteg"
)

// Shell describes a launchable shell.
type Shell struct {
	ID   string            `json:"id"`
	Name string            `json:"name"`
	Kind shellinteg.Kind   `json:"kind"`
	Exe  string            `json:"-"` // quoted executable
	Args string            `json:"-"` // default arguments
	Env  map[string]string `json:"-"`
}

// DetectShells lists the shells available on this machine. The first entry
// is the default.
func DetectShells() []Shell {
	sys := os.Getenv("SystemRoot")
	if sys == "" {
		sys = `C:\Windows`
	}
	var out []Shell
	if p, err := exec.LookPath("pwsh.exe"); err == nil {
		out = append(out, Shell{ID: "pwsh", Name: "PowerShell 7", Kind: shellinteg.KindPowerShell, Exe: quote(p), Args: "-NoLogo"})
	}
	ps := filepath.Join(sys, `System32\WindowsPowerShell\v1.0\powershell.exe`)
	if exists(ps) {
		out = append(out, Shell{ID: "powershell", Name: "Windows PowerShell", Kind: shellinteg.KindPowerShell, Exe: quote(ps), Args: "-NoLogo"})
	}
	cmd := os.Getenv("ComSpec")
	if cmd == "" {
		cmd = filepath.Join(sys, `System32\cmd.exe`)
	}
	out = append(out, Shell{ID: "cmd", Name: "Command Prompt", Kind: shellinteg.KindCmd, Exe: quote(cmd)})
	for _, gb := range []string{
		filepath.Join(os.Getenv("ProgramFiles"), `Git\bin\bash.exe`),
		filepath.Join(os.Getenv("LOCALAPPDATA"), `Programs\Git\bin\bash.exe`),
	} {
		if exists(gb) {
			out = append(out, Shell{ID: "gitbash", Name: "Git Bash", Kind: shellinteg.KindBash, Exe: quote(gb), Args: "--login -i",
				Env: map[string]string{"TERM": "xterm-256color", "CHERE_INVOKING": "1"}})
			break
		}
	}
	if wsl := filepath.Join(sys, `System32\wsl.exe`); exists(wsl) {
		out = append(out, Shell{ID: "wsl", Name: "WSL", Kind: shellinteg.KindNone, Exe: quote(wsl)})
	}
	return out
}

func exists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func quote(p string) string { return `"` + p + `"` }
