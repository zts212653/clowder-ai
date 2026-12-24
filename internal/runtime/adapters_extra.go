package runtime

import (
	"context"
	"strings"
)

// DevinRunner invokes the Devin CLI over ACP (`devin acp`), supporting session
// resume, structured tool calls, token usage, bypass permission mode, and native
// mid-turn Steer() via `cognition.ai/midTurnPrompts`.
type DevinRunner struct {
	Binary string   // defaults to "devin"
	Args   []string // optional override (defaults to ["acp"])
}

func (r *DevinRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := strings.TrimSpace(r.Binary)
	if bin == "" {
		bin = "devin"
	}
	args := r.Args
	if len(args) == 0 {
		args = []string{"acp"}
	}
	// Strip legacy placeholder model id if an older agent record still holds it.
	if strings.TrimSpace(req.Model) == "devin-default" {
		req.Model = ""
	}
	acp := &ACPRunner{
		Binary: bin,
		Args:   args,
		Mode:   "bypass",
	}
	return acp.Run(ctx, req)
}
