package applog

import (
	"compress/gzip"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func names(t *testing.T, dir, pattern string) []string {
	t.Helper()
	m, _ := filepath.Glob(filepath.Join(dir, pattern))
	for i := range m {
		m[i] = filepath.Base(m[i])
	}
	return m
}

func readGz(t *testing.T, p string) string {
	t.Helper()
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(zr)
	return string(b)
}

func TestLevelsAndFormat(t *testing.T) {
	dir := t.TempDir()
	l, err := Open(Options{Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	l.SetLevel(LevelWarn)
	l.Log(LevelInfo, "hidden")
	l.Log(LevelWarn, "careful")
	l.Log(LevelError, "broke\nline two")
	l.Close()
	b, _ := os.ReadFile(filepath.Join(dir, "wterm.log"))
	s := string(b)
	if strings.Contains(s, "hidden") {
		t.Errorf("info written at warn level:\n%s", s)
	}
	if !strings.Contains(s, " WARN  careful\r\n") || !strings.Contains(s, " ERROR broke\r\n    line two\r\n") {
		t.Errorf("unexpected format:\n%q", s)
	}
	if ParseLevel("WARNING") != LevelWarn || ParseLevel("error") != LevelError || ParseLevel("x") != LevelInfo {
		t.Error("ParseLevel")
	}
}

func TestRotateBySizeAndArchive(t *testing.T) {
	dir := t.TempDir()
	c := &clock{t: time.Date(2026, 11, 28, 9, 0, 0, 0, time.Local)}
	l, err := Open(Options{Dir: dir, MaxSize: 300, Now: c.now})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		l.Log(LevelInfo, strings.Repeat("x", 40))
		c.add(time.Second)
	}
	l.Sweep()
	arch := names(t, filepath.Join(dir, "archive"), "*.gz")
	if len(arch) < 2 {
		t.Fatalf("expected several archives, got %v", arch)
	}
	if left := names(t, dir, "wterm.2*.log"); len(left) != 0 {
		t.Errorf("rotated files not archived: %v", left)
	}
	if st, _ := os.Stat(filepath.Join(dir, "wterm.log")); st.Size() > 300 {
		t.Errorf("active file %d bytes > MaxSize", st.Size())
	}
	if s := readGz(t, filepath.Join(dir, "archive", arch[0])); !strings.Contains(s, "INFO  xxxx") {
		t.Errorf("archive content: %q", s)
	}
	l.Close()
}

func TestRotateByDayAndContinueSameDay(t *testing.T) {
	dir := t.TempDir()
	c := &clock{t: time.Date(2026, 11, 28, 23, 59, 0, 0, time.Local)}
	l, _ := Open(Options{Dir: dir, Now: c.now})
	l.Log(LevelInfo, "day one")
	l.Close()
	// Reopened the same day: appends.
	l, _ = Open(Options{Dir: dir, Now: c.now})
	l.Log(LevelInfo, "day one again")
	c.add(2 * time.Minute) // past midnight
	l.Log(LevelInfo, "day two")
	l.Sweep()
	l.Close()
	b, _ := os.ReadFile(filepath.Join(dir, "wterm.log"))
	if s := string(b); strings.Contains(s, "day one") || !strings.Contains(s, "day two") {
		t.Errorf("active file after midnight:\n%s", s)
	}
	arch := names(t, filepath.Join(dir, "archive"), "*.gz")
	if len(arch) != 1 {
		t.Fatalf("archives: %v", arch)
	}
	s := readGz(t, filepath.Join(dir, "archive", arch[0]))
	if !strings.Contains(s, "day one\r\n") || !strings.Contains(s, "day one again") {
		t.Errorf("archived day: %q", s)
	}
}

func TestOldActiveFileRotatedOnOpen(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "wterm.log")
	os.WriteFile(p, []byte("yesterday\r\n"), 0o644)
	old := time.Now().Add(-48 * time.Hour)
	os.Chtimes(p, old, old)
	l, _ := Open(Options{Dir: dir})
	l.Sweep()
	l.Close()
	if arch := names(t, filepath.Join(dir, "archive"), "*.gz"); len(arch) != 1 {
		t.Errorf("yesterday's file not archived: %v", arch)
	}
}

func TestSecondProcessFileAndStaleOne(t *testing.T) {
	dir := t.TempDir()
	a, _ := Open(Options{Dir: dir})
	b, err := Open(Options{Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(b.Path()) == "wterm.log" {
		t.Fatal("second logger got the primary file")
	}
	b.Log(LevelInfo, "second")
	b.Close()
	// Left behind by a WTerm that is gone.
	os.WriteFile(filepath.Join(dir, "wterm.999999.log"), []byte("stale\r\n"), 0o644)
	a.Sweep()
	a.Close()
	if left := names(t, dir, "wterm.999999.log"); len(left) != 0 {
		t.Error("stale secondary file not archived")
	}
	if arch := names(t, filepath.Join(dir, "archive"), "*.gz"); len(arch) != 1 {
		t.Errorf("archives: %v", arch)
	}
}

func TestPrune(t *testing.T) {
	dir := t.TempDir()
	l, _ := Open(Options{Dir: dir, MaxArchives: 3, MaxAge: 10 * 24 * time.Hour})
	arch := filepath.Join(dir, "archive")
	for i := 0; i < 6; i++ {
		p := filepath.Join(arch, "wterm.2026010"+string(rune('1'+i))+"-000000.log.gz")
		os.WriteFile(p, []byte("x"), 0o644)
		m := time.Now().Add(-time.Duration(i) * time.Hour)
		os.Chtimes(p, m, m)
	}
	ancient := filepath.Join(arch, "wterm.20200101-000000.log.gz")
	os.WriteFile(ancient, []byte("x"), 0o644)
	m := time.Now().Add(-30 * 24 * time.Hour)
	os.Chtimes(ancient, m, m)
	l.Sweep()
	l.Close()
	got := names(t, arch, "*.gz")
	if len(got) != 3 {
		t.Errorf("kept %v, want the 3 newest", got)
	}
	for _, g := range got {
		if g == filepath.Base(ancient) {
			t.Error("old archive kept")
		}
	}
}

func TestPanicLogCleanExit(t *testing.T) {
	dir := t.TempDir()
	p, err := StartPanicLog(dir, "WTerm test", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Found) != 0 {
		t.Errorf("found %v", p.Found)
	}
	p.Close()
	if left := names(t, dir, "*"); len(left) != 0 {
		t.Errorf("files left after a clean exit: %v", left)
	}
}

// TestPanicChild is the crashing process of TestPanicCapture.
func TestPanicChild(t *testing.T) {
	dir := os.Getenv("APPLOG_PANIC_DIR")
	if dir == "" {
		t.Skip("helper process")
	}
	if _, err := StartPanicLog(dir, "WTerm crash test", 0, 0); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		panic("boom from a goroutine")
	}()
	<-done
}

func TestPanicCapture(t *testing.T) {
	dir := t.TempDir()
	// A killed process leaves a header-only file: deleted, not reported.
	os.WriteFile(filepath.Join(dir, "running-20260101-000000-999999.tmp"), []byte("hdr\r\n"+crashMarker+"\r\n"), 0o644)

	cmd := exec.Command(os.Args[0], "-test.run=^TestPanicChild$", "-test.count=1")
	cmd.Env = append(os.Environ(), "APPLOG_PANIC_DIR="+dir)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("child did not crash:\n%s", out)
	}
	p, err := StartPanicLog(dir, "WTerm test", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if len(p.Found) != 1 {
		t.Fatalf("found %v, files %v", p.Found, names(t, dir, "*"))
	}
	b, _ := os.ReadFile(p.Found[0])
	s := string(b)
	for _, want := range []string{"WTerm crash test", crashMarker, "panic: boom from a goroutine", "goroutine "} {
		if !strings.Contains(s, want) {
			t.Errorf("report lacks %q:\n%s", want, s)
		}
	}
	if left := names(t, dir, "running-20260101-*"); len(left) != 0 {
		t.Error("header-only file of a killed process not deleted")
	}
}
