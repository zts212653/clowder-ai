package runtime

import "testing"

func TestResolveModelOption(t *testing.T) {
	t.Parallel()

	bareOnly := []ModelOption{
		{ID: "alpha-pro-v1", Label: "Alpha Pro", DefaultEffort: "high"},
	}
	prefixedOnly := []ModelOption{
		{ID: "vendor/alpha-pro-v1", Label: "Alpha Pro", DefaultEffort: "high"},
	}
	both := []ModelOption{
		{ID: "alpha-pro-v1", Label: "Alpha Pro (Bare)", DefaultEffort: "low"},
		{ID: "vendor/alpha-pro-v1", Label: "Alpha Pro (Vendor)", DefaultEffort: "high"},
	}
	withResolved := []ModelOption{
		{ID: "opus", Label: "Opus", ResolvedModel: "route/claude-opus-5-5"},
		{ID: "auto/claude-opus-5-5[1m]", Label: "Opus 1M"},
	}

	if got := ResolveModelOption(bareOnly, "vendor/alpha-pro-v1"); got == nil || got.ID != "alpha-pro-v1" {
		t.Fatalf("prefixed query against bare list: got %+v", got)
	}
	if got := ResolveModelOption(prefixedOnly, "alpha-pro-v1"); got == nil || got.ID != "vendor/alpha-pro-v1" {
		t.Fatalf("bare query against prefixed list: got %+v", got)
	}
	if got := ResolveModelOption(both, "vendor/alpha-pro-v1"); got == nil || got.ID != "vendor/alpha-pro-v1" {
		t.Fatalf("exact prefixed match should win: got %+v", got)
	}
	if got := ResolveModelOption(both, "alpha-pro-v1"); got == nil || got.ID != "alpha-pro-v1" {
		t.Fatalf("exact bare match should win: got %+v", got)
	}
	if got := ResolveModelOption(both, "ALPHA-PRO-V1"); got == nil || got.ID != "alpha-pro-v1" {
		t.Fatalf("case-insensitive match should prefer bare exact CI match: got %+v", got)
	}
	if got := ResolveModelOption(withResolved, "auto/claude-opus-5-5"); got == nil || got.ID != "auto/claude-opus-5-5[1m]" {
		t.Fatalf("context-suffix match failed: got %+v", got)
	}
	if got := ResolveModelOption(withResolved, "route/claude-opus-5-5"); got == nil || got.ID != "opus" {
		t.Fatalf("resolvedModel match failed: got %+v", got)
	}
	if got := ResolveModelOption([]ModelOption{{ID: "provider/"}}, "other/"); got != nil {
		t.Fatalf("empty slug must not match: got %+v", got)
	}
	if got := ResolveModelOption([]ModelOption{{ID: "provider/"}}, "[1m]"); got != nil {
		t.Fatalf("context-only empty slug must not match: got %+v", got)
	}
}

func TestResolveACPFlatModelID(t *testing.T) {
	t.Parallel()

	type availItem = struct {
		ModelID     string `json:"modelId"`
		ID          string `json:"id"`
		Name        string `json:"name"`
		Description string `json:"description"`
	}

	singlePrefixed := []availItem{
		{ModelID: "vendor/alpha-pro-v1", Name: "Alpha Pro"},
	}
	if got := resolveACPFlatModelID(singlePrefixed, "alpha-pro-v1"); got != "vendor/alpha-pro-v1" {
		t.Fatalf("bare -> prefixed unique match: want vendor/alpha-pro-v1, got %q", got)
	}
	if got := resolveACPFlatModelID(singlePrefixed, "vendor/alpha-pro-v1"); got != "vendor/alpha-pro-v1" {
		t.Fatalf("exact match: want vendor/alpha-pro-v1, got %q", got)
	}

	ambiguous := []availItem{
		{ModelID: "vendor-a/alpha-pro-v1"},
		{ModelID: "vendor-b/alpha-pro-v1"},
	}
	if got := resolveACPFlatModelID(ambiguous, "alpha-pro-v1"); got != "alpha-pro-v1" {
		t.Fatalf("ambiguous slug must preserve requested ID: want alpha-pro-v1, got %q", got)
	}
	if got := resolveACPFlatModelID(ambiguous, "vendor-b/alpha-pro-v1"); got != "vendor-b/alpha-pro-v1" {
		t.Fatalf("exact match among ambiguous slugs: want vendor-b/alpha-pro-v1, got %q", got)
	}
}
