//go:build windows

package migration

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const legacyUninstallKey = `{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}_is1`

func extraDefaultRoots() []string {
	var out []string
	regTargets := []struct {
		root registry.Key
		path string
	}{
		{registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall\` + legacyUninstallKey},
		{registry.LOCAL_MACHINE, `Software\Microsoft\Windows\CurrentVersion\Uninstall\` + legacyUninstallKey},
		{registry.LOCAL_MACHINE, `Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\` + legacyUninstallKey},
	}
	for _, t := range regTargets {
		k, err := registry.OpenKey(t.root, t.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		for _, valName := range []string{"InstallLocation", "Inno Setup: App Path"} {
			v, _, err := k.GetStringValue(valName)
			if err != nil {
				continue
			}
			v = strings.Trim(strings.TrimSpace(v), `"`)
			if v != "" && exists(v, true) {
				out = append(out, v)
			}
		}
		_ = k.Close()
	}
	if app := os.Getenv("LOCALAPPDATA"); app != "" {
		for _, p := range []string{
			filepath.Join(app, "Programs", "Clowder AI"),
			filepath.Join(app, "ClowderAI"),
		} {
			if exists(p, true) {
				out = append(out, p)
			}
		}
	}
	if pf := os.Getenv("ProgramFiles"); pf != "" {
		for _, p := range []string{
			filepath.Join(pf, "Clowder AI"),
			filepath.Join(pf, "ClowderAI"),
		} {
			if exists(p, true) {
				out = append(out, p)
			}
		}
	}
	return out
}
