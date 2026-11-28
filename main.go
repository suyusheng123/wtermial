package main

import (
	"embed"
	"net/http"
	"os"
	"strings"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/logger"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"

	"wterm/internal/applog"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	if hasArg("--uninstall") {
		cliUninstall() // before NewApp, which would create the data folder again
		return
	}
	setupLogging()
	defer closeLogging()
	app := NewApp()
	err := wails.Run(&options.App{
		Logger:             wailsLogger{},
		LogLevel:           logger.INFO,
		LogLevelProduction: logger.INFO,
		Title:              "WTerm",
		Width:              1200,
		Height:             760,
		MinWidth:           420,
		MinHeight:          240,
		BackgroundColour:   &options.RGBA{R: 24, G: 24, B: 27, A: 255},
		AssetServer:        &assetserver.Options{Assets: assets, Middleware: profilingHeader},
		OnStartup:          app.startup,
		OnShutdown:         app.shutdown,
		Bind:               []interface{}{app},
		Windows: &windows.Options{
			IsZoomControlEnabled: false,
			ZoomFactor:           1.0,
			Theme:                windows.Dark,
		},
	})
	if err != nil {
		applog.Error("wails: %v", err)
		println("Error:", err.Error())
	}
}

// profilingHeader enables the JS Self-Profiling API for profile runs
// (WTERM_STRESS containing "jsprofile"), so the page can sample its own CPU.
func profilingHeader(next http.Handler) http.Handler {
	if !strings.Contains(os.Getenv("WTERM_STRESS"), "jsprofile") {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Document-Policy", "js-profiling")
		next.ServeHTTP(w, r)
	})
}
