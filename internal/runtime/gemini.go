package runtime

import "context"

// GeminiRunner runs Google Gemini CLI via native ACP (`gemini --acp --yolo`).
type GeminiRunner struct {
	Binary string // defaults to "gemini"
}

func (r *GeminiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "gemini"
	}
	return (&ACPRunner{
		Binary: bin,
		Args:   []string{"--acp", "--yolo"},
	}).Run(ctx, req)
}
