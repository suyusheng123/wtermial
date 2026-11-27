// Package notify shows Windows toast notifications (bottom-right corner,
// kept in the Action Center) through the WinRT API, and reports clicks.
package notify

import (
	"bytes"
	"encoding/xml"
	"errors"
	"sync"

	"git.sr.ht/~jackmordaunt/go-toast/v2/wintoast"
)

// AppID is the name Windows shows on WTerm's notifications.
const AppID = "WTerm"

var (
	mu      sync.Mutex
	ready   bool
	initErr error
)

// Init registers WTerm with the Windows notification system (per user:
// HKCU\Software\Classes\AppUserModelId\WTerm) and installs the click
// callback. iconPath is an absolute path to a PNG/ICO shown on toasts.
// onClick receives the arguments given to Show.
func Init(iconPath string, onClick func(args string)) error {
	mu.Lock()
	defer mu.Unlock()
	if ready {
		return nil
	}
	// No ActivationExe: clicking a toast after WTerm has exited does nothing
	// (that registry entry is shared by all apps using this library).
	if err := wintoast.SetAppData(wintoast.AppData{AppID: AppID, IconPath: iconPath}); err != nil {
		initErr = err
		return err
	}
	wintoast.SetActivationCallback(func(_ string, args string, _ []wintoast.UserData) {
		if onClick != nil {
			onClick(args)
		}
	})
	ready = true
	return nil
}

func esc(s string) string {
	var b bytes.Buffer
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

// Toast describes one notification.
type Toast struct {
	Title  string
	Body   string
	Args   string // passed back to the click callback
	Silent bool
}

// Build returns the toast XML (exported for tests).
func Build(t Toast) string {
	audio := `<audio src="ms-winsoundevent:Notification.Default"/>`
	if t.Silent {
		audio = `<audio silent="true"/>`
	}
	return `<toast activationType="foreground" launch="` + esc(t.Args) + `" duration="short">` +
		`<visual><binding template="ToastGeneric">` +
		`<text>` + esc(t.Title) + `</text>` +
		`<text>` + esc(t.Body) + `</text>` +
		`</binding></visual>` + audio + `</toast>`
}

// Show displays a toast. It uses the WinRT API only (no PowerShell fallback).
func Show(t Toast) error {
	mu.Lock()
	ok, err := ready, initErr
	mu.Unlock()
	if !ok {
		if err != nil {
			return err
		}
		return errors.New("notifications not initialized")
	}
	return wintoast.Push(AppID, Build(t))
}
