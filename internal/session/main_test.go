package session

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"wterm/internal/pty"
)

// WTERM_TEST_CONPTY=bundled runs the whole suite on the bundled ConPTY.
func TestMain(m *testing.M) {
	if os.Getenv("WTERM_TEST_CONPTY") == "bundled" {
		dir, _ := filepath.Abs(filepath.Join("..", "..", "third_party", "conpty", "x64"))
		if err := pty.UseBundled(dir); err != nil {
			fmt.Println("bundled conpty:", err)
			os.Exit(1)
		}
	}
	fmt.Println("conpty backend:", pty.Backend())
	os.Exit(m.Run())
}
