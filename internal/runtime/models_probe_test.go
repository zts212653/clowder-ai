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

	singlePrefixed := []acpFlatModel{
		{ModelID: "vendor/alpha-pro-v1", Name: "Alpha Pro"},
	}
	if got := resolveACPFlatModelID(singlePrefixed, "alpha-pro-v1"); got != "vendor/alpha-pro-v1" {
		t.Fatalf("bare -> prefixed unique match: want vendor/alpha-pro-v1, got %q", got)
	}
	if got := resolveACPFlatModelID(singlePrefixed, "vendor/alpha-pro-v1"); got != "vendor/alpha-pro-v1" {
		t.Fatalf("exact match: want vendor/alpha-pro-v1, got %q", got)
	}

	ambiguous := []acpFlatModel{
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

func TestResolveCanonicalModel(t *testing.T) {
	t.Parallel()

	opts := []ModelOption{
		{ID: "a1b2c3d4e5f6", Label: "Profile A", ResolvedModel: "vendor-model-alpha"},
		{ID: "opus", Label: "Opus", ResolvedModel: "claude-opus-4-6"},
		{ID: "plain-model", Label: "Plain"},
	}
	cases := []struct {
		in   string
		want string
	}{
		{"a1b2c3d4e5f6", "vendor-model-alpha"},
		{"A1B2C3D4E5F6", "vendor-model-alpha"},
		{"opus[1m]", "claude-opus-4-6"},
		{"plain-model", "plain-model"},
		{"vendor-model-alpha", "vendor-model-alpha"},
		{"unknown-id", "unknown-id"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := ResolveCanonicalModel(opts, tc.in); got != tc.want {
			t.Fatalf("ResolveCanonicalModel(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	if got := ResolveCanonicalModel(opts, "vendor/a1b2c3d4e5f6"); got != "vendor-model-alpha" {
		t.Fatalf("unambiguous prefixed alias = %q, want vendor-model-alpha", got)
	}
	ambiguous := []ModelOption{
		{ID: "A/fast", ResolvedModel: "gemini-4"},
		{ID: "B/fast", ResolvedModel: "claude-opus"},
	}
	for range 2 {
		if got := ResolveCanonicalModel(ambiguous, "fast"); got != "fast" {
			t.Fatalf("ambiguous bare slug = %q, want fast", got)
		}
		ambiguous[0], ambiguous[1] = ambiguous[1], ambiguous[0]
	}
	if got := ResolveCanonicalModel([]ModelOption{{ID: "A/fast", ResolvedModel: "gemini-4"}}, "B/fast"); got != "B/fast" {
		t.Fatalf("cross-provider prefixed slug = %q, want B/fast", got)
	}
}

func TestResolveEffectiveModel(t *testing.T) {
	t.Parallel()
	cached := []DetectedHarness{
		{
			ID:           "antigravity",
			DefaultModel: "default-alias",
			ModelOptions: []ModelOption{
				{ID: "default-alias", ResolvedModel: "gemini-4-neon", DefaultEffort: "high"},
				{ID: "claude-alias", ResolvedModel: "claude-opus-5-5", DefaultEffort: "medium"},
			},
		},
		{
			ID: "codex",
			ModelOptions: []ModelOption{
				{ID: "gpt-alt", IsDefault: true, ResolvedModel: "gpt-6.3-astra", DefaultEffort: "xhigh"},
			},
		},
	}
	for _, tc := range []struct {
		adapter, model, wantID, wantCanon, wantEff string
	}{
		{"ANTIGRAVITY", "", "default-alias", "gemini-4-neon", "high"},
		{"antigravity", "claude-alias", "claude-alias", "claude-opus-5-5", "medium"},
		{"antigravity", "vendor/claude-alias", "vendor/claude-alias", "claude-opus-5-5", "medium"},
		{"codex", "", "gpt-alt", "gpt-6.3-astra", "xhigh"},
		{"claude", "", "claude-opus-4-6", "claude-opus-4-6", ""},
	} {
		_, got, _ := ResolveEffectiveModel(cached, tc.adapter, tc.model)
		gotEff := ""
		if got.Option != nil {
			gotEff = got.Option.DefaultEffort
		}
		if got.ModelID != tc.wantID || got.CanonicalID != tc.wantCanon || gotEff != tc.wantEff {
			t.Fatalf("ResolveEffectiveModel(%q, %q) = (%q, %q, eff=%q), want (%q, %q, eff=%q)",
				tc.adapter, tc.model, got.ModelID, got.CanonicalID, gotEff, tc.wantID, tc.wantCanon, tc.wantEff)
		}
	}
}
