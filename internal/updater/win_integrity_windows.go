//go:build windows

package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func readMandatoryLabelSDDL(path string) (string, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION)
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if sd == nil {
		return "", nil
	}
	return sd.String(), nil
}

func isLowMandatoryIntegrity(path string) (bool, error) {
	sddl, err := readMandatoryLabelSDDL(path)
	if err != nil {
		return false, err
	}
	return hasLowMandatoryLabel(sddl), nil
}

func hasCappingMandatoryIntegrity(path string) (bool, error) {
	sddl, err := readMandatoryLabelSDDL(path)
	if err != nil {
		return false, err
	}
	return hasCappingMandatoryLabel(sddl), nil
}

func clearMandatoryIntegrity(path string) error {
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION, nil, nil, nil, nil); err != nil {
		return fmt.Errorf("clear mandatory label: %w", err)
	}
	capped, err := hasCappingMandatoryIntegrity(path)
	if err != nil {
		return fmt.Errorf("verify mandatory label: %w", err)
	}
	if capped {
		return errors.New("mandatory integrity label at or below Medium remains after clearing")
	}
	return nil
}

func ensurePathIntegrity(path string) error {
	p := strings.TrimSpace(path)
	if p == "" {
		return nil
	}
	capping, err := hasCappingMandatoryIntegrity(p)
	if err != nil {
		return err
	}
	if !capping {
		return nil
	}
	if err := clearMandatoryIntegrity(p); err != nil {
		return fmt.Errorf("检测到 %s 带有显式低/中 Mandatory Integrity Level 且自动清除失败，请移除其强制完整性标签后重试: %w", p, err)
	}
	return nil
}

// EnsureWindowsInstallIntegrity checks target binaries and their parent directories
// for explicit Windows Mandatory Integrity Labels at or below Medium (Low/Untrusted
// breaks COM/Wails startup, and explicit Medium caps elevated sessions below
// High-IL Explorer so UIPI blocks tray icons and taskbar badges) and clears them
// so executables naturally inherit the caller's integrity level.
func EnsureWindowsInstallIntegrity(targets ...string) error {
	seenDirs := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		trimmed := strings.TrimSpace(t)
		if trimmed == "" {
			continue
		}
		dir := filepath.Dir(trimmed)
		if dir == "" || dir == "." {
			continue
		}
		key := procutil.PathKey(dir)
		if _, ok := seenDirs[key]; ok {
			continue
		}
		seenDirs[key] = struct{}{}
		fi, err := os.Stat(dir)
		if err != nil || !fi.IsDir() {
			continue
		}
		if err := ensurePathIntegrity(dir); err != nil {
			return err
		}
	}

	seenFiles := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		trimmed := strings.TrimSpace(t)
		if trimmed == "" {
			continue
		}
		key := procutil.PathKey(trimmed)
		if _, ok := seenFiles[key]; ok {
			continue
		}
		seenFiles[key] = struct{}{}
		fi, err := os.Stat(trimmed)
		if err != nil || fi.IsDir() {
			continue
		}
		if err := ensurePathIntegrity(trimmed); err != nil {
			return err
		}
	}
	return nil
}
