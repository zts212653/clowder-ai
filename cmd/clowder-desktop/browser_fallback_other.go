//go:build !windows

package main

import (
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func detectWebView2() bool { return true }

func openAppURL(app *application.App, rawURL string) error {
	target, err := opener.ValidateURL(rawURL)
	if err != nil {
		return err
	}
	return app.Browser.OpenURL(target)
}
