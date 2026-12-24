package runtime

import (
	"strings"
	"testing"
)

func TestWindowsBrowserInterceptCmdScriptStructure(t *testing.T) {
	t.Parallel()
	script := windowsBrowserInterceptCmdScript()
	if strings.Contains(script, "for %%A in (%*)") {
		t.Fatalf("shim script must not use `for %%%%A in (%%*)`, which splits '=' and executes '&' in OAuth URLs")
	}
	if !strings.Contains(script, "DisableDelayedExpansion") || !strings.Contains(script, "EnableDelayedExpansion") {
		t.Fatalf("shim script must guard delayed expansion to preserve '&', '=', and '!' in OAuth URLs")
	}
}
