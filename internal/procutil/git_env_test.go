package procutil

import (
	"slices"
	"strings"
	"testing"
)

func envMatches(env []string, key string) []string {
	var vals []string
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, key) {
			vals = append(vals, kv)
		}
	}
	return vals
}

func TestSetEnvDeduplicatesCaseInsensitively(t *testing.T) {
	t.Parallel()
	orig := []string{"FOO=bar", "gcm_interactive=auto", "GCM_INTERACTIVE=always", "OTHER=1"}
	snapshot := slices.Clone(orig)

	got := SetEnv(orig, "GCM_INTERACTIVE", "never")
	if !slices.Equal(orig, snapshot) {
		t.Fatalf("SetEnv mutated input slice: got %v, want %v", orig, snapshot)
	}
	if matches := envMatches(got, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
		t.Fatalf("unexpected GCM_INTERACTIVE entries: %v", matches)
	}
	if !slices.Contains(got, "FOO=bar") || !slices.Contains(got, "OTHER=1") {
		t.Fatalf("unrelated env vars were lost: %v", got)
	}
}

func TestWithNonInteractiveGitEnv(t *testing.T) {
	t.Parallel()
	base := []string{
		"PATH=/usr/bin",
		"GIT_TERMINAL_PROMPT=1",
		"git_terminal_prompt=1",
		"GCM_INTERACTIVE=always",
		"gcm_interactive=auto",
	}
	got := WithNonInteractiveGitEnv(base)
	if matches := envMatches(got, "GIT_TERMINAL_PROMPT"); !slices.Equal(matches, []string{"GIT_TERMINAL_PROMPT=0"}) {
		t.Fatalf("GIT_TERMINAL_PROMPT = %v, want [GIT_TERMINAL_PROMPT=0]", matches)
	}
	if matches := envMatches(got, "GCM_INTERACTIVE"); !slices.Equal(matches, []string{"GCM_INTERACTIVE=never"}) {
		t.Fatalf("GCM_INTERACTIVE = %v, want [GCM_INTERACTIVE=never]", matches)
	}
	if !slices.Contains(got, "PATH=/usr/bin") {
		t.Fatalf("expected PATH preserved, got %v", got)
	}
}

func TestNonInteractiveGitArgs(t *testing.T) {
	t.Parallel()
	in := []string{"clone", "--depth", "1", "https://example.com/repo.git", "/tmp/dest"}
	snapshot := slices.Clone(in)

	got := NonInteractiveGitArgs(in...)
	if !slices.Equal(in, snapshot) {
		t.Fatalf("NonInteractiveGitArgs mutated input slice")
	}
	want := []string{"-c", "credential.interactive=false", "clone", "--depth", "1", "https://example.com/repo.git", "/tmp/dest"}
	if !slices.Equal(got, want) {
		t.Fatalf("NonInteractiveGitArgs = %v, want %v", got, want)
	}
}
