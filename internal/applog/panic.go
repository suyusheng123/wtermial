package applog

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"sort"
	"strconv"
	"time"
)

// The panic log: the Go runtime writes the report of an unrecovered panic
// in any goroutine, or of a fatal error such as concurrent map writes, to
// the file given to debug.SetCrashOutput. Each process writes into
// <dir>\running-<start>-<pid>.tmp, which starts with a short header. On a
// normal exit the file is deleted; the next start turns a leftover file
// that has crash output into panic-<crash time>-<pid>.log, and deletes one
// that has none (the process was killed).

const (
	crashMarker      = "---- crash output ----"
	DefaultKeepPanic = 50
	DefaultPanicAge  = 180 * 24 * time.Hour
)

var (
	runningRe = regexp.MustCompile(`^running-\d{8}-\d{6}-(\d+)\.tmp$`)
	panicRe   = regexp.MustCompile(`^panic-\d{8}-\d{6}-\d+(-\d+)?\.log$`)
)

// PanicLog is this process's crash output file.
type PanicLog struct {
	f    *os.File
	path string
	// Found lists crash reports left by earlier runs, finalized by this start.
	Found []string
}

// StartPanicLog finalizes crash files of earlier runs, prunes old reports
// (keep newest keep, none older than maxAge; zero = defaults) and routes this
// process's crash output to a new file. header (version, OS, ...) is written
// at the top of every report.
func StartPanicLog(dir, header string, keep int, maxAge time.Duration) (*PanicLog, error) {
	if keep <= 0 {
		keep = DefaultKeepPanic
	}
	if maxAge <= 0 {
		maxAge = DefaultPanicAge
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	p := &PanicLog{Found: finalizeCrashes(dir)}
	prunePanics(dir, keep, maxAge)

	now := time.Now()
	p.path = filepath.Join(dir, fmt.Sprintf("running-%s-%d.tmp", now.Format(stampFmt), os.Getpid()))
	f, err := os.OpenFile(p.path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return p, err
	}
	fmt.Fprintf(f, "%s\r\nstarted: %s\r\n%s\r\n", bytes.TrimRight([]byte(header), "\r\n"), now.Format(lineTime), crashMarker)
	// Every goroutine's stack, not only the one that panicked.
	debug.SetTraceback("all")
	if err := debug.SetCrashOutput(f, debug.CrashOptions{}); err != nil {
		f.Close()
		os.Remove(p.path)
		return p, err
	}
	p.f = f
	return p, nil
}

// Close stops capturing and deletes this process's (crash-free) file. Call
// it on a normal exit only.
func (p *PanicLog) Close() {
	if p == nil || p.f == nil {
		return
	}
	debug.SetCrashOutput(nil, debug.CrashOptions{})
	p.f.Close()
	p.f = nil
	os.Remove(p.path)
}

// finalizeCrashes renames leftover running-*.tmp files of exited processes
// that contain crash output to panic-*.log and deletes the empty ones.
func finalizeCrashes(dir string) []string {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var found []string
	for _, e := range ents {
		m := runningRe.FindStringSubmatch(e.Name())
		if m == nil || e.IsDir() {
			continue
		}
		pid, _ := strconv.Atoi(m[1])
		if pid == os.Getpid() || processAlive(pid) {
			continue // another WTerm that is still running
		}
		path := filepath.Join(dir, e.Name())
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		i := bytes.Index(b, []byte(crashMarker))
		if i < 0 || len(bytes.TrimSpace(b[i+len(crashMarker):])) == 0 {
			os.Remove(path)
			continue
		}
		st, err := os.Stat(path)
		if err != nil {
			continue
		}
		base := fmt.Sprintf("panic-%s-%d", st.ModTime().Format(stampFmt), pid)
		dst := filepath.Join(dir, base+".log")
		for n := 2; fileExists(dst); n++ {
			dst = filepath.Join(dir, fmt.Sprintf("%s-%d.log", base, n))
		}
		if os.Rename(path, dst) == nil {
			found = append(found, dst)
		}
	}
	sort.Strings(found)
	return found
}

// prunePanics keeps the newest keep reports and none older than maxAge.
func prunePanics(dir string, keep int, maxAge time.Duration) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type rep struct {
		path string
		mod  time.Time
	}
	var list []rep
	for _, e := range ents {
		if e.IsDir() || !panicRe.MatchString(e.Name()) {
			continue
		}
		if info, err := e.Info(); err == nil {
			list = append(list, rep{filepath.Join(dir, e.Name()), info.ModTime()})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mod.After(list[j].mod) })
	for i, r := range list {
		if i >= keep || time.Since(r.mod) > maxAge {
			os.Remove(r.path)
		}
	}
}
