//go:build !windows && !(darwin && !ios && !purego)

package main

import (
	"context"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func captureAuthSessionNative(_ context.Context, _ authBrowserRequest) (*plugins.AppUpdateAuthSession, error) {
	return nil, errAuthBrowserUnsupported
}
