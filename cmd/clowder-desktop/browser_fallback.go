package main

import (
	"errors"
	"log"
	"net"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

var openDesktopBrowser, waitDesktopExit, webView2Installed = openDefaultBrowser, waitForDesktopExitSignal, detectWebView2

func openDefaultBrowser(rawURL string) error {
	return opener.OpenURL(rawURL, opener.URLOptions{})
}

func isWebViewInitError(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "webview") ||
		strings.Contains(lower, "creating controller") ||
		strings.Contains(lower, "composition controller")
}

func isLoopbackHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := u.Hostname()
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func fallbackIfWebView2Missing(rawURL string, cleanup func()) bool {
	if webView2Installed() {
		return false
	}
	runDesktopFallback(errors.New("WebView2 runtime not installed"), rawURL, cleanup)
	return true
}

func runDesktopFallback(cause error, rawURL string, cleanup func()) {
	if !isLoopbackHTTPURL(rawURL) {
		log.Printf("desktop: refusing to open non-loopback URL %q", rawURL)
		return
	}
	applog.Warn("desktop", "webview.fallback", "cause", cause, "url", rawURL)
	log.Printf("desktop: WebView2 unavailable (%v); opening default browser at %s and keeping backend alive until exit signal", cause, rawURL)
	if err := openDesktopBrowser(rawURL); err != nil {
		log.Printf("desktop: open default browser at %s failed: %v", rawURL, err)
	}
	waitDesktopExit()
	cleanup()
}

type desktopErrorContext struct {
	fromRun  bool
	quitting bool
	uiReady  bool
}

func handleDesktopError(err error, ctx desktopErrorContext, backendURL func() string, cleanup func()) bool {
	var fatal *application.FatalError
	cause := err
	isFatal := errors.As(err, &fatal)
	if isFatal {
		cause = fatal.Unwrap()
	} else if !isWebViewInitError(err) {
		applog.Warn("desktop", "wails.error", "fromRun", ctx.fromRun, "err", err)
		return false
	}
	if ctx.quitting || ctx.uiReady || (cause != nil && !isWebViewInitError(cause)) {
		applog.Warn("desktop", "wails.error.ignored", "fromRun", ctx.fromRun, "quitting", ctx.quitting, "uiReady", ctx.uiReady, "err", cause)
		return false
	}
	runDesktopFallback(cause, backendURL(), cleanup)
	return true
}

func waitForDesktopExitSignal() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(ch)
	<-ch
}
