package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestAllBuiltinHarnessesThemeParity enforces the AGENTS.md cross-CLI parity redline:
// whenever a new built-in CLI is added to runtime.BuiltinSpecs(), this test FAILS until
// store's ordered bilingual Cat Cafe preset (nickname, nicknameEn, breed, breedEn, avatar,
// minimalName, brandColor, accentColor) matches runtime.BuiltinSpecs() verbatim.
func TestAllBuiltinHarnessesThemeParity(t *testing.T) {
	t.Parallel()
	specs := runtime.BuiltinSpecs()
	if len(specs) == 0 {
		t.Fatal("runtime.BuiltinSpecs() returned empty list")
	}

	presets := store.BuiltinCatCafePresets()
	if len(presets) != len(specs) {
		t.Fatalf("BuiltinCatCafePresets() len=%d != BuiltinSpecs() len=%d", len(presets), len(specs))
	}
	presetsEn := store.BuiltinCatCafePresetsForLocale(i18n.LocaleEn)
	if len(presetsEn) != len(specs) {
		t.Fatalf("BuiltinCatCafePresetsForLocale(en) len=%d != BuiltinSpecs() len=%d", len(presetsEn), len(specs))
	}

	seenAdapters := map[string]bool{}
	seenNamesLower := map[string]string{}
	seenAvatars := map[string]string{}

	for i, sp := range specs {
		seenAdapters[sp.ID] = true
		p := presets[i]
		pEn := presetsEn[i]
		if p.Adapter != sp.ID || pEn.Adapter != sp.ID {
			t.Errorf("preset[%d].Adapter = (%q, %q), want %q (must match BuiltinSpecs order)", i, p.Adapter, pEn.Adapter, sp.ID)
		}
		wantMinimal := sp.Label
		if parts := strings.Fields(sp.Label); len(parts) > 0 {
			wantMinimal = parts[0]
		}
		if p.MinimalName != wantMinimal {
			t.Errorf("CLI %q MinimalName = %q, want %q (derived from runtime.BuiltinSpecs Label %q)", sp.ID, p.MinimalName, wantMinimal, sp.Label)
		}
		if p.BrandColor != sp.Color {
			t.Errorf("CLI %q BrandColor = %q, want %q (must match runtime.BuiltinSpecs Color)", sp.ID, p.BrandColor, sp.Color)
		}
		got, ok := store.CatCafePresetFor(sp.ID)
		if !ok {
			t.Errorf("CLI %q (%s) 已注册在 runtime.BuiltinSpecs()，但缺少猫咖主题预置；禁止遗漏内置 CLI", sp.ID, sp.Label)
			continue
		}
		if strings.TrimSpace(got.Nickname) == "" {
			t.Errorf("CLI %q missing Cat Cafe zh nickname", sp.ID)
		}
		if strings.TrimSpace(got.NicknameEn) == "" {
			t.Errorf("CLI %q missing Cat Cafe en nickname", sp.ID)
		}
		if strings.TrimSpace(got.Breed) == "" {
			t.Errorf("CLI %q missing Cat Cafe zh breed", sp.ID)
		}
		if strings.TrimSpace(got.BreedEn) == "" {
			t.Errorf("CLI %q missing Cat Cafe en breed", sp.ID)
		}
		if pEn.Nickname != got.NicknameEn || pEn.Breed != got.BreedEn {
			t.Errorf("CLI %q en preset mismatch: got (%q, %q), want (%q, %q)", sp.ID, pEn.Nickname, pEn.Breed, got.NicknameEn, got.BreedEn)
		}
		if !strings.HasPrefix(got.Avatar, "/avatars/cats/") || !strings.HasSuffix(got.Avatar, ".jpg") {
			t.Errorf("CLI %q avatar %q must be under /avatars/cats/*.jpg", sp.ID, got.Avatar)
		} else {
			assetPath := filepath.Join("..", "..", "web", "public", filepath.FromSlash(strings.TrimPrefix(got.Avatar, "/")))
			if st, err := os.Stat(assetPath); err != nil || st.Size() == 0 {
				t.Errorf("CLI %q avatar asset %q missing or empty on disk (err=%v)", sp.ID, assetPath, err)
			}
		}
		if strings.TrimSpace(got.AccentColor) == "" {
			t.Errorf("CLI %q missing AccentColor", sp.ID)
		}
		for _, candidate := range []string{got.Nickname, got.NicknameEn, got.MinimalName} {
			low := strings.ToLower(strings.TrimSpace(candidate))
			if prev, dup := seenNamesLower[low]; dup && prev != sp.ID {
				t.Errorf("case-insensitive Cat Cafe name collision %q shared by %q and %q", candidate, prev, sp.ID)
			}
			seenNamesLower[low] = sp.ID
		}
		if prev, dup := seenAvatars[got.Avatar]; dup {
			t.Errorf("duplicate Cat Cafe avatar %q shared by %q and %q", got.Avatar, prev, sp.ID)
		}
		seenAvatars[got.Avatar] = sp.ID
	}

	for _, pr := range presets {
		if !seenAdapters[pr.Adapter] {
			t.Errorf("orphan Cat Cafe preset %q is not present in runtime.BuiltinSpecs()", pr.Adapter)
		}
	}
}
