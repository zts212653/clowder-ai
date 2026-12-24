//go:build !windows

package opener

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func launch(cmd *exec.Cmd) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

func openOS(target string) error {
	return launch(openCommand(runtime.GOOS, target))
}

func revealOS(target string, dir bool) error {
	if runtime.GOOS != "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if procutil.CommandContext(ctx, "gdbus", showItemsArgs(target)...).Run() == nil {
			return nil
		}
	}
	return launch(revealCommand(runtime.GOOS, target, dir))
}

func OpenNotificationSettings() error {
	if runtime.GOOS != "darwin" {
		return errors.ErrUnsupported
	}
	return openOS("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
}

func openURL(target string) error { return openOS(target) }
