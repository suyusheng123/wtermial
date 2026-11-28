package uninstall

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSafeDir(t *testing.T) {
	for _, bad := range []string{"", "WTerm", `C:\`, `C:`, os.Getenv("APPDATA"), os.Getenv("LOCALAPPDATA"), os.Getenv("USERPROFILE"), os.Getenv("LOCALAPPDATA") + `\`} {
		if safeDir(bad) {
			t.Errorf("safeDir(%q) = true", bad)
		}
	}
	if !safeDir(filepath.Join(os.Getenv("LOCALAPPDATA"), "WTerm")) {
		t.Error("the WTerm data folder must be allowed")
	}
}

func TestScript(t *testing.T) {
	dir := t.TempDir()
	plan := Make(Paths{Data: dir, Config: dir, Exe: filepath.Join(dir, "x.exe"), Test: true})
	for _, it := range plan.Items {
		if it.Key || strings.Contains(it.Path, "EBWebView") {
			t.Errorf("test mode must not touch %s", it.Path)
		}
	}
	s, _ := buildScript(plan, true, false, 0)
	if strings.Contains(s, "\nDel ") {
		t.Error(`"Del" is a PowerShell alias of Remove-Item: the function must have another name`)
	}
	if !strings.Contains(s, "@('config.json', 'history.db*')") {
		t.Error("keepUserData must keep config.json and history.db*")
	}
	if strings.Contains(s, "x.exe") {
		t.Error("removeExe=false must keep the program")
	}
	s, _ = buildScript(plan, false, true, 42)
	if !strings.Contains(s, "x.exe") || !strings.Contains(s, "Get-Process -Id 42") {
		t.Error("removeExe and waitPid must be in the script")
	}
	if q("it's") != "'it''s'" {
		t.Error("single quotes must be doubled")
	}
}

// TestRealPlan only lists (never deletes) what a real uninstall would touch.
func TestRealPlan(t *testing.T) {
	exe := filepath.Join(os.TempDir(), "wterm.exe")
	plan := Make(Paths{Data: filepath.Join(os.Getenv("LOCALAPPDATA"), "WTerm"), Config: filepath.Join(os.Getenv("APPDATA"), "WTerm"), Exe: exe})
	for _, it := range plan.Items {
		t.Logf("%-40s exists=%-5v %8d  %s", it.Label, it.Exists, it.Bytes, it.Path)
	}
	want := []string{`\WTerm\config.json`, `\WTerm\history.db`, `Local\WTerm`, `Roaming\WTerm`, `Roaming\wterm.exe`, `AppUserModelId\WTerm`, `Notifications\Settings\WTerm`}
	for _, w := range want {
		found := false
		for _, it := range plan.Items {
			found = found || strings.HasSuffix(it.Path, w)
		}
		if !found {
			t.Errorf("plan misses %s", w)
		}
	}
}
