//go:build !darwin && !windows

package browser

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

type linuxBrowserSpec struct {
	id            string
	name          string
	bins          []string
	desktopHint   string
	extensionsURL string
}

var linuxBrowsers = []linuxBrowserSpec{
	{id: "chrome", name: "Google Chrome", bins: []string{"google-chrome", "google-chrome-stable"}, desktopHint: "google-chrome", extensionsURL: "chrome://extensions"},
	{id: "brave", name: "Brave Browser", bins: []string{"brave-browser", "brave"}, desktopHint: "brave", extensionsURL: "brave://extensions"},
	{id: "edge", name: "Microsoft Edge", bins: []string{"microsoft-edge", "microsoft-edge-stable"}, desktopHint: "microsoft-edge", extensionsURL: "edge://extensions"},
	{id: "vivaldi", name: "Vivaldi", bins: []string{"vivaldi", "vivaldi-stable"}, desktopHint: "vivaldi", extensionsURL: "vivaldi://extensions"},
	{id: "chromium", name: "Chromium", bins: []string{"chromium", "chromium-browser"}, desktopHint: "chromium", extensionsURL: "chrome://extensions"},
	{id: "opera", name: "Opera", bins: []string{"opera"}, desktopHint: "opera", extensionsURL: "opera://extensions"},
}

func detectBrowsersOS() []BrowserInfo {
	defaultDesktop := detectDefaultDesktopLinux()
	running := detectRunningCommsLinux()
	var found []BrowserInfo
	for _, spec := range linuxBrowsers {
		var binPath string
		for _, bin := range spec.bins {
			if p, err := exec.LookPath(bin); err == nil {
				binPath = p
				break
			}
		}
		if binPath == "" {
			continue
		}
		isRunning := false
		for _, bin := range spec.bins {
			if running[strings.ToLower(bin)] {
				isRunning = true
				break
			}
		}
		isDefault := defaultDesktop != "" && strings.Contains(defaultDesktop, spec.desktopHint)
		found = append(found, BrowserInfo{
			ID:            spec.id,
			Name:          spec.name,
			ExtensionsURL: spec.extensionsURL,
			Running:       isRunning,
			IsDefault:     isDefault,
			Path:          binPath,
		})
	}
	return found
}

func detectDefaultDesktopLinux() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "xdg-settings", "get", "default-web-browser").Output()
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(string(out)))
}

func detectRunningCommsLinux() map[string]bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-eo", "comm").Output()
	if err != nil {
		return map[string]bool{}
	}
	running := map[string]bool{}
	for _, line := range strings.Split(string(out), "\n") {
		c := strings.ToLower(strings.TrimSpace(line))
		if c != "" {
			running[c] = true
		}
	}
	return running
}

func openExtensionsOS(target BrowserInfo, targetURL string, opts OpenOptions) (OpenResult, error) {
	var res OpenResult
	if target.Running {
		if exec.Command(target.Path, targetURL).Start() == nil {
			res.OpenedExtensionsPage = true
			res.ActivatedBrowser = true
			return res, nil
		}
		res.FallbackReason = "launch_failed"
	} else {
		res.FallbackReason = "cold_start"
	}
	res.CopiedURL = copyClipboardOS(targetURL)
	if opts.ActivateOnFallback {
		if exec.Command(target.Path).Start() == nil {
			res.ActivatedBrowser = true
		}
	}
	return res, nil
}

func copyClipboardOS(text string) bool {
	candidates := [][]string{
		{"wl-copy"},
		{"xclip", "-selection", "clipboard"},
		{"xsel", "--clipboard", "--input"},
	}
	for _, args := range candidates {
		if _, err := exec.LookPath(args[0]); err != nil {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		// perf:allow fallback across at most 3 clipboard utilities, returns on first success
		cmd := exec.CommandContext(ctx, args[0], args[1:]...)
		cmd.Stdin = strings.NewReader(text)
		err := cmd.Run()
		cancel()
		if err == nil {
			return true
		}
	}
	return false
}
