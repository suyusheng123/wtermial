package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseMergesDefaults(t *testing.T) {
	c, err := Parse([]byte("\xef\xbb\xbf{\"fontSize\": 16, \"completion\": {\"ghost\": false}}"))
	if err != nil {
		t.Fatal(err)
	}
	if c.FontSize != 16 || c.Theme != "dark" || c.Completion.Ghost || !c.Notifications.Bell || c.Scrollback != 10000 {
		t.Fatalf("merge = %+v", c)
	}
	// Note: a partial "completion" object resets its other bools to false
	// only if they are listed; unlisted ones keep defaults.
	if !c.Completion.Enabled {
		t.Fatal("unlisted field lost its default")
	}
	c, _ = Parse([]byte(`{"fontSize": 2, "cursorStyle": "weird", "scrollback": 5}`))
	if c.FontSize != 14 || c.CursorStyle != "bar" || c.Scrollback != 10000 {
		t.Fatalf("clamp = %+v", c)
	}
	if _, err := Parse([]byte(`{bad json`)); err == nil {
		t.Fatal("expected error")
	}
}

func TestSave(t *testing.T) {
	p := filepath.Join(t.TempDir(), "config.json")
	s, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	reloads := make(chan Config, 4)
	s.Watch(20*time.Millisecond, func(c Config, _ string) { reloads <- c })

	c, _ := s.Get()
	c.FontSize = 200 // out of range: clamped
	c.Theme = "light"
	got, err := s.Save(c, false)
	if err != nil || got.FontSize != 14 || got.Theme != "light" {
		t.Fatalf("save = %+v, %v", got, err)
	}
	if b, _ := os.ReadFile(p); !strings.Contains(string(b), `"theme": "light"`) {
		t.Fatalf("file = %s", b)
	}
	select {
	case <-reloads:
		t.Fatal("our own save must not look like an external change")
	case <-time.After(200 * time.Millisecond):
	}

	// A hand edit with a syntax error is not silently overwritten.
	os.WriteFile(p, []byte(`{"theme": `), 0o644)
	<-reloads
	if _, err := s.Save(c, false); err != ErrFileBroken {
		t.Fatalf("save over broken file: %v", err)
	}
	if _, err := s.Save(Default(), true); err != nil {
		t.Fatalf("forced save: %v", err)
	}
	if cur, e := s.Get(); e != "" || cur.Theme != "dark" {
		t.Fatalf("after forced save: %+v %q", cur, e)
	}
}

func TestStoreCreatesAndReloads(t *testing.T) {
	p := filepath.Join(t.TempDir(), "sub", "config.json")
	s, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := os.Stat(p); err != nil {
		t.Fatal("default file not created")
	}
	changed := make(chan Config, 4)
	errs := make(chan string, 4)
	s.Watch(20*time.Millisecond, func(c Config, e string) {
		changed <- c
		errs <- e
	})
	time.Sleep(50 * time.Millisecond)
	os.WriteFile(p, []byte(`{"theme": "light"}`), 0o644)
	select {
	case c := <-changed:
		if c.Theme != "light" || <-errs != "" {
			t.Fatalf("reload = %+v", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no reload")
	}
	// A broken edit keeps the last good settings and reports the error.
	os.WriteFile(p, []byte(`{"theme": `), 0o644)
	select {
	case c := <-changed:
		if c.Theme != "light" || <-errs == "" {
			t.Fatalf("broken edit: %+v", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no reload after broken edit")
	}
}
