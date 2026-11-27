package main

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"

	"wterm/internal/pty"
)

// Bundled ConPTY from Microsoft.Windows.Console.ConPTY (see
// third_party/conpty/NOTICE.md). Embedded so wterm.exe stays one file.
const conptyVersion = "1.25.261109001"

//go:embed third_party/conpty/x64/conpty.dll
var conptyDLL []byte

//go:embed third_party/conpty/x64/OpenConsole.exe
var openConsoleExe []byte

var conptyFiles = []struct {
	name   string
	data   *[]byte
	sha256 string
}{
	{"conpty.dll", &conptyDLL, "e971856f89748dc3b458125e9afdd79b5e9574a7c937676116d3cbbd3b71f492"},
	{"OpenConsole.exe", &openConsoleExe, "b17e48b07ef153b420f0a6e178bacd31fb4c3390e21ae746586213fc0719a775"},
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// setupConpty selects the pseudo console implementation. mode "system"
// keeps the one built into Windows; anything else uses the bundled copy,
// written to <dataDir>/conpty/<version> and checked against known SHA256
// hashes before it is loaded. Any problem falls back to the system ConPTY.
func setupConpty(mode string) (string, error) {
	if mode == "system" {
		pty.UseSystem()
		return "system", nil
	}
	dir := filepath.Join(dataDir(), "conpty", conptyVersion)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "system", err
	}
	for _, f := range conptyFiles {
		if sha256Hex(*f.data) != f.sha256 {
			return "system", fmt.Errorf("embedded %s does not match its known hash", f.name)
		}
		p := filepath.Join(dir, f.name)
		if cur, err := os.ReadFile(p); err == nil && bytes.Equal(cur, *f.data) {
			continue // already in place and intact
		}
		// Missing or modified: rewrite via a temp file. (Fails while another
		// WTerm has the old file loaded; then we fall back below.)
		tmp := p + ".tmp"
		if err := os.WriteFile(tmp, *f.data, 0o755); err != nil {
			return "system", err
		}
		if err := os.Rename(tmp, p); err != nil {
			os.Remove(tmp)
			return "system", err
		}
	}
	// Verify what is on disk right before loading it.
	for _, f := range conptyFiles {
		b, err := os.ReadFile(filepath.Join(dir, f.name))
		if err != nil || sha256Hex(b) != f.sha256 {
			return "system", fmt.Errorf("%s on disk failed verification", f.name)
		}
	}
	if err := pty.UseBundled(dir); err != nil {
		return "system", err
	}
	return "bundled", nil
}
