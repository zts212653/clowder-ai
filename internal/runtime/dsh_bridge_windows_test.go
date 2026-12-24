//go:build windows

package runtime

import (
	"strings"
	"testing"
)

func TestDSHWindowsPermissionConflict(t *testing.T) {
	t.Parallel()

	env := map[string]string{"dsh_permission_MODE": "workspace-write"}
	_, err := (&DeepSeekRunner{Binary: "unused"}).Run(t.Context(), RunRequest{Env: env})
	if err == nil || !strings.Contains(err.Error(), "DSH_PERMISSION_MODE") || env["dsh_permission_MODE"] != "workspace-write" {
		t.Fatal(err)
	}
}
