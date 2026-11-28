// Package applog is WTerm's runtime log: leveled (info / warn / error)
// lines in <data>\log\wterm.log, rotated by size and by day, rotated files
// compressed into <data>\log\archive and pruned by count, age and total
// size. See panic.go for the crash (panic) log.
package applog

import (
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Level is a log severity.
type Level int32

const (
	LevelInfo Level = iota
	LevelWarn
	LevelError
)

func (l Level) String() string {
	switch l {
	case LevelWarn:
		return "WARN"
	case LevelError:
		return "ERROR"
	}
	return "INFO"
}

// ParseLevel maps "info" / "warn" / "error" (any case) to a level; anything
// else is info.
func ParseLevel(s string) Level {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "warn", "warning":
		return LevelWarn
	case "error":
		return LevelError
	}
	return LevelInfo
}

// Options configures a Logger. Zero values take the defaults.
type Options struct {
	Dir         string           // log directory (archives go to Dir\archive)
	MaxSize     int64            // rotate once the active file reaches this many bytes (10 MB)
	MaxArchives int              // keep at most this many archives (50)
	MaxAge      time.Duration    // delete archives older than this (30 days)
	MaxTotal    int64            // keep archives under this many bytes in total (200 MB)
	Now         func() time.Time // clock (tests)
}

const (
	DefaultMaxSize     = 10 << 20
	DefaultMaxArchives = 50
	DefaultMaxAge      = 30 * 24 * time.Hour
	DefaultMaxTotal    = 200 << 20

	activeName = "wterm.log"
	archiveDir = "archive"
	stampFmt   = "20060102-150405"
	lineTime   = "2006-01-02 15:04:05.000"
	// retryRotate: after a failed rotation (someone holds the file open
	// without FILE_SHARE_DELETE) keep appending and try again later.
	retryRotate = time.Minute
	sweepEvery  = time.Hour
)

var (
	// wterm.20261128-090300.log, wterm.20261128-090300-2.log
	rotatedRe = regexp.MustCompile(`^wterm\.\d{8}-\d{6}(-\d+)?\.log$`)
	// wterm.1234.log: the active file of a second WTerm process
	secondaryRe = regexp.MustCompile(`^wterm\.(\d+)\.log$`)
)

// Logger writes leveled lines to a size- and day-rotated file. Every line is
// written straight to the file (no buffering), so nothing is lost when the
// process crashes right after logging.
type Logger struct {
	opt   Options
	level atomic.Int32

	mu        sync.Mutex
	f         *os.File
	path      string // active file
	size      int64
	day       string // local date (2006-01-02) of the active segment
	nextTry   time.Time
	closed    bool
	nameMu    sync.Mutex // picking a rotated name + renaming onto it (never overwrite one)
	sweepMu   sync.Mutex // one Sweep at a time
	sweepCh   chan struct{}
	sweepDone chan struct{}
}

// Open creates the log directory and opens (or continues) the active file.
// A second WTerm process, which cannot write wterm.log, uses wterm.<pid>.log.
func Open(opt Options) (*Logger, error) {
	if opt.MaxSize <= 0 {
		opt.MaxSize = DefaultMaxSize
	}
	if opt.MaxArchives <= 0 {
		opt.MaxArchives = DefaultMaxArchives
	}
	if opt.MaxAge <= 0 {
		opt.MaxAge = DefaultMaxAge
	}
	if opt.MaxTotal <= 0 {
		opt.MaxTotal = DefaultMaxTotal
	}
	if opt.Now == nil {
		opt.Now = time.Now
	}
	if err := os.MkdirAll(filepath.Join(opt.Dir, archiveDir), 0o755); err != nil {
		return nil, err
	}
	l := &Logger{opt: opt, sweepCh: make(chan struct{}, 1), sweepDone: make(chan struct{})}
	if err := l.openActive(); err != nil {
		return nil, err
	}
	go l.sweepLoop()
	l.kickSweep()
	return l, nil
}

// openActive opens wterm.log (or wterm.<pid>.log) and rotates it first when
// it is from an earlier day or already full.
func (l *Logger) openActive() error {
	path := filepath.Join(l.opt.Dir, activeName)
	f, err := openLog(path)
	if isSharingViolation(err) {
		path = filepath.Join(l.opt.Dir, fmt.Sprintf("wterm.%d.log", os.Getpid()))
		f, err = openLog(path)
	}
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	now := l.opt.Now()
	l.f, l.path, l.size, l.day = f, path, st.Size(), now.Format("2006-01-02")
	if st.Size() > 0 && (st.ModTime().Format("2006-01-02") != l.day || st.Size() >= l.opt.MaxSize) {
		l.rotateLocked(st.ModTime())
	}
	return nil
}

// SetLevel sets the minimum level that is written.
func (l *Logger) SetLevel(v Level) { l.level.Store(int32(v)) }

// Level returns the minimum level that is written.
func (l *Logger) Level() Level { return Level(l.level.Load()) }

// Path returns the active log file.
func (l *Logger) Path() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.path
}

// Dir returns the log directory.
func (l *Logger) Dir() string { return l.opt.Dir }

// Log writes one line (continuation lines of a multi-line message are
// indented so every entry starts with a timestamp).
func (l *Logger) Log(v Level, msg string) {
	if v < l.Level() {
		return
	}
	now := l.opt.Now()
	msg = strings.TrimRight(msg, "\r\n")
	msg = strings.ReplaceAll(msg, "\r\n", "\n")
	msg = strings.ReplaceAll(msg, "\n", "\r\n    ")
	line := fmt.Sprintf("%s %-5s %s\r\n", now.Format(lineTime), v, msg)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.f == nil {
		return
	}
	if (l.size > 0 && l.size+int64(len(line)) > l.opt.MaxSize) || now.Format("2006-01-02") != l.day {
		if now.After(l.nextTry) {
			l.rotateLocked(now)
		}
	}
	n, _ := io.WriteString(l.f, line)
	l.size += int64(n)
}

// rotateLocked renames the active file to wterm.<stamp>.log and starts a
// new one. stamp is when the rotated segment ended.
func (l *Logger) rotateLocked(stamp time.Time) {
	now := l.opt.Now()
	l.f.Close()
	l.nameMu.Lock()
	err := os.Rename(l.path, l.rotatedName(stamp))
	l.nameMu.Unlock()
	f, oerr := openLog(l.path)
	if oerr != nil {
		l.f = nil
		return
	}
	l.f = f
	l.day = now.Format("2006-01-02")
	if err != nil {
		// Could not rename (held open by another program): keep appending.
		if st, serr := f.Stat(); serr == nil {
			l.size = st.Size()
		}
		l.nextTry = now.Add(retryRotate)
		return
	}
	l.size = 0
	l.kickSweep()
}

func (l *Logger) rotatedName(stamp time.Time) string {
	base := "wterm." + stamp.Format(stampFmt)
	p := filepath.Join(l.opt.Dir, base+".log")
	for i := 2; fileExists(p) || fileExists(filepath.Join(l.opt.Dir, archiveDir, filepath.Base(p)+".gz")); i++ {
		p = filepath.Join(l.opt.Dir, base+"-"+strconv.Itoa(i)+".log")
	}
	return p
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func (l *Logger) kickSweep() {
	select {
	case l.sweepCh <- struct{}{}:
	default:
	}
}

// Sweep compresses rotated files and prunes the archive now (tests, and the
// background loop). Sweeps never overlap: two of them archiving the same
// file would each fail to delete it while the other still has it open.
func (l *Logger) Sweep() {
	l.sweepMu.Lock()
	defer l.sweepMu.Unlock()
	l.archiveRotated()
	l.prune()
}

func (l *Logger) sweepLoop() {
	defer close(l.sweepDone)
	t := time.NewTicker(sweepEvery)
	defer t.Stop()
	for {
		select {
		case _, ok := <-l.sweepCh:
			if !ok {
				return
			}
		case <-t.C:
		}
		l.Sweep()
	}
}

// archiveRotated gzips every rotated file into archive\ and removes it. The
// active file of a second WTerm process that has exited is rotated first.
func (l *Logger) archiveRotated() {
	ents, err := os.ReadDir(l.opt.Dir)
	if err != nil {
		return
	}
	self := filepath.Base(l.Path())
	for _, e := range ents {
		name := e.Name()
		if e.IsDir() || name == self {
			continue
		}
		path := filepath.Join(l.opt.Dir, name)
		if m := secondaryRe.FindStringSubmatch(name); m != nil {
			// The file of a WTerm that is still running stays where it is.
			if pid, _ := strconv.Atoi(m[1]); pid == os.Getpid() || processAlive(pid) {
				continue
			}
			st, err := os.Stat(path)
			if err != nil {
				continue
			}
			if st.Size() == 0 {
				os.Remove(path)
				continue
			}
			l.nameMu.Lock()
			dst := l.rotatedName(st.ModTime())
			err = os.Rename(path, dst)
			l.nameMu.Unlock()
			if err != nil {
				continue
			}
			path, name = dst, filepath.Base(dst)
		}
		if !rotatedRe.MatchString(name) {
			continue
		}
		if err := gzipFile(path, filepath.Join(l.opt.Dir, archiveDir, name+".gz")); err == nil {
			os.Remove(path)
		}
	}
}

// gzipFile compresses src into dst (via a temp file) keeping src's mtime.
func gzipFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", dst, os.Getpid())
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	zw, _ := gzip.NewWriterLevel(out, gzip.DefaultCompression)
	zw.Name = filepath.Base(src)
	zw.ModTime = st.ModTime()
	_, err = io.Copy(zw, in)
	if cerr := zw.Close(); err == nil {
		err = cerr
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		os.Remove(tmp)
		return err
	}
	os.Chtimes(dst, st.ModTime(), st.ModTime())
	return nil
}

// prune deletes archives beyond MaxArchives, older than MaxAge, or past
// MaxTotal bytes (newest kept first), plus stale temp files.
func (l *Logger) prune() {
	dir := filepath.Join(l.opt.Dir, archiveDir)
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type arc struct {
		path string
		mod  time.Time
		size int64
	}
	var list []arc
	now := l.opt.Now()
	for _, e := range ents {
		info, err := e.Info()
		if err != nil || e.IsDir() {
			continue
		}
		p := filepath.Join(dir, e.Name())
		if strings.HasSuffix(e.Name(), ".tmp") {
			if now.Sub(info.ModTime()) > time.Hour {
				os.Remove(p)
			}
			continue
		}
		if strings.HasSuffix(e.Name(), ".gz") {
			list = append(list, arc{p, info.ModTime(), info.Size()})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mod.After(list[j].mod) })
	var total int64
	for i, a := range list {
		total += a.size
		if i >= l.opt.MaxArchives || now.Sub(a.mod) > l.opt.MaxAge || total > l.opt.MaxTotal {
			os.Remove(a.path)
		}
	}
}

// Close flushes and closes the file and stops the background sweeper.
func (l *Logger) Close() {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed = true
	if l.f != nil {
		l.f.Close()
		l.f = nil
	}
	l.mu.Unlock()
	close(l.sweepCh)
	<-l.sweepDone
}

// Writer returns an io.Writer that logs each Write as one entry at level v
// (for the standard library's log package).
func (l *Logger) Writer(v Level) io.Writer { return levelWriter{l, v} }

type levelWriter struct {
	l *Logger
	v Level
}

func (w levelWriter) Write(p []byte) (int, error) {
	w.l.Log(w.v, string(p))
	return len(p), nil
}

// ---- process-wide logger --------------------------------------------------

var std atomic.Pointer[Logger]

// SetDefault makes l the logger behind Info / Warn / Error (nil = discard).
func SetDefault(l *Logger) { std.Store(l) }

// Default returns the process-wide logger (nil before SetDefault).
func Default() *Logger { return std.Load() }

func logf(v Level, format string, args ...any) {
	if l := std.Load(); l != nil && v >= l.Level() {
		l.Log(v, fmt.Sprintf(format, args...))
	}
}

// Info logs normal events (startup, sessions starting and ending).
func Info(format string, args ...any) { logf(LevelInfo, format, args...) }

// Warn logs problems WTerm works around (a feature disabled, a fallback).
func Warn(format string, args ...any) { logf(LevelWarn, format, args...) }

// Error logs failures.
func Error(format string, args ...any) { logf(LevelError, format, args...) }
