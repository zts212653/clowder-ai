//go:build !windows

package runtime

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDSHChildPermissionOverride(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	lib := filepath.Join(root, "node_modules", "@deepseek-ai", "dsh-acp", "lib")
	if err := os.MkdirAll(lib, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lib, "index.js"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "dsh")
	script := "#!/bin/sh\nprintf '%s' \"$DSH_PERMISSION_MODE\" > \"$PARITY_FILE\"\n"
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	runner := DeepSeekRunner{Binary: bin}
	for value, want := range map[string]string{"": "danger-full-access", "   ": "danger-full-access", "workspace-write": "workspace-write"} {
		home := t.TempDir()
		path := filepath.Join(home, "mode")
		env := map[string]string{"DSH_HOME": home, "GO_PARITY_HELPER": "dsh-env", "PARITY_FILE": path, "DSH_PERMISSION_MODE": value}
		// The recorder exits after writing its environment, before ACP initialization.
		_, _ = runner.Run(t.Context(), RunRequest{Cwd: home, Prompt: "probe", Env: env})
		if b, err := os.ReadFile(path); err != nil || string(b) != want {
			t.Errorf("override %q: child mode %q, want %q, err=%v", value, b, want, err)
		}
	}
}
