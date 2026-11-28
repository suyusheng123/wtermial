package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"

	"golang.org/x/sys/windows"

	"wterm/internal/applog"
)

const appVersion = "0.3.0"

var (
	appLog   *applog.Logger
	panicLog *applog.PanicLog
)

// logDir holds the runtime log (wterm.log, archive\), panicDir the crash
// reports; both live in the data folder.
func logDir() string   { return filepath.Join(dataDir(), "log") }
func panicDir() string { return filepath.Join(dataDir(), "panic") }

// setupLogging opens the runtime log, sends the standard library's log
// output there and captures crash output in the panic folder. Crash reports
// left by an earlier run are finalized and noted in the log.
func setupLogging() {
	if l, err := applog.Open(applog.Options{Dir: logDir()}); err == nil {
		appLog = l
		applog.SetDefault(l)
		log.SetFlags(0)
		log.SetOutput(l.Writer(applog.LevelInfo))
	}
	_, _, build := windows.RtlGetNtVersionNumbers()
	exe, _ := os.Executable()
	header := fmt.Sprintf("WTerm %s\r\npid: %d\r\nexe: %s\r\nWindows build: %d\r\nGo: %s %s/%s",
		appVersion, os.Getpid(), exe, build, runtime.Version(), runtime.GOOS, runtime.GOARCH)
	p, err := applog.StartPanicLog(panicDir(), header, 0, 0)
	panicLog = p
	applog.Info("WTerm %s starting (pid %d, Windows build %d)", appVersion, os.Getpid(), build)
	if err != nil {
		applog.Warn("panic log unavailable: %v", err)
	}
	if p != nil {
		for _, f := range p.Found {
			applog.Error("an earlier WTerm run crashed; report: %s", f)
		}
	}
}

// closeLogging runs on a normal exit: this run's empty crash file goes away.
func closeLogging() {
	applog.Info("WTerm exiting")
	panicLog.Close()
	if appLog != nil {
		appLog.Close()
	}
}

// wailsLogger routes Wails' own messages into the runtime log.
type wailsLogger struct{}

func (wailsLogger) Print(m string)   { applog.Info("[wails] %s", m) }
func (wailsLogger) Trace(string)     {}
func (wailsLogger) Debug(string)     {}
func (wailsLogger) Info(m string)    { applog.Info("[wails] %s", m) }
func (wailsLogger) Warning(m string) { applog.Warn("[wails] %s", m) }
func (wailsLogger) Error(m string)   { applog.Error("[wails] %s", m) }
func (wailsLogger) Fatal(m string)   { applog.Error("[wails] fatal: %s", m) }
