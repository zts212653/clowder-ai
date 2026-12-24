package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestUIStyleAPIAndAgentIdentityLifecycle(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	st, err := store.Open(filepath.Join(t.TempDir(), "uistyle-api.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. GET /api/v1/ui-style defaults to catcafe + zh-CN with all BuiltinSpecs presets.
	resp, err := http.Get(ts.URL + "/api/v1/ui-style")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/ui-style failed: err=%v status=%v", err, resp.StatusCode)
	}
	var styleSnap struct {
		Style          store.UIStyle         `json:"style"`
		Locale         i18n.LocalePref       `json:"locale"`
		ResolvedLocale i18n.Locale           `json:"resolvedLocale"`
		Presets        []store.CatCafePreset `json:"presets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&styleSnap); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if styleSnap.Style != store.UIStyleCatCafe {
		t.Fatalf("expected default catcafe, got %q", styleSnap.Style)
	}
	if styleSnap.Locale != i18n.PrefZhCN || styleSnap.ResolvedLocale != i18n.LocaleZhCN {
		t.Fatalf("expected default locale zh-CN, got locale=%q resolved=%q", styleSnap.Locale, styleSnap.ResolvedLocale)
	}
	if len(styleSnap.Presets) != len(runtime.BuiltinSpecs()) {
		t.Fatalf("presets len=%d != BuiltinSpecs len=%d", len(styleSnap.Presets), len(runtime.BuiltinSpecs()))
	}

	// 2. GET /api/v1/agents returns resolved Cat Cafe nicknames.
	listAgents := func() []store.Agent {
		t.Helper()
		r, err := http.Get(ts.URL + "/api/v1/agents")
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/agents: err=%v status=%v", err, r.StatusCode)
		}
		defer r.Body.Close()
		var out struct {
			Agents []store.Agent `json:"agents"`
		}
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Agents
	}

	ags := listAgents()
	if ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected 宪宪 & 砚砚 in catcafe mode, got %+v", ags)
	}

	// 3. Updating ONLY claude's model (keeping resolved name 宪宪) must NOT lock customName.
	patchAgent := func(id string, payload map[string]any) store.Agent {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+id, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("PATCH agent %s failed: err=%v status=%v", id, err, r.StatusCode)
		}
		defer r.Body.Close()
		var out store.Agent
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	updatedClaude := patchAgent("claude", map[string]any{
		"name":        "宪宪",
		"displayName": "宪宪",
		"adapter":     "claude",
		"model":       "claude-sonnet-4-6",
		"available":   true,
	})
	if updatedClaude.CustomName || updatedClaude.DisplayName != "宪宪" || updatedClaude.Model != "claude-sonnet-4-6" {
		t.Fatalf("updating model should keep customName=false: %+v", updatedClaude)
	}

	// 4. Renaming codex explicitly to "小太阳" locks customName=true.
	updatedCodex := patchAgent("codex", map[string]any{
		"name":        "小太阳",
		"displayName": "小太阳",
		"adapter":     "codex",
		"available":   true,
	})
	if !updatedCodex.CustomName || updatedCodex.DisplayName != "小太阳" {
		t.Fatalf("renaming codex should set customName=true: %+v", updatedCodex)
	}

	// 5. Switch to minimal: claude -> Claude, custom codex stays 小太阳.
	putStyle := func(style string) int {
		b, _ := json.Marshal(map[string]string{"style": style})
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/ui-style", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		return r.StatusCode
	}
	if code := putStyle("invalid"); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid style, got %d", code)
	}
	if code := putStyle("minimal"); code != http.StatusOK {
		t.Fatalf("expected 200 for minimal style, got %d", code)
	}
	ags = listAgents()
	if ags[0].DisplayName != "Claude" || ags[1].DisplayName != "小太阳" {
		t.Fatalf("expected Claude + 小太阳 in minimal mode, got %+v", ags)
	}

	// 6. Cross-style @mentions work in both modes: @宪宪 and @Claude both route to claude.
	if ids := engine.ParseUserMentions("请问 @宪宪 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @宪宪 to match claude even in minimal mode, got %v", ids)
	}
	if ids := engine.ParseUserMentions("请问 @Claude 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @Claude to match claude, got %v", ids)
	}

	// 7. Resetting codex's custom name restores style-following behavior.
	resetCodex := patchAgent("codex", map[string]any{
		"name":             "小太阳",
		"displayName":      "小太阳",
		"adapter":          "codex",
		"available":        true,
		"resetDefaultName": true,
	})
	if resetCodex.CustomName || resetCodex.DisplayName != "Codex" {
		t.Fatalf("expected resetDefaultName to restore Codex in minimal mode, got %+v", resetCodex)
	}
	if code := putStyle("catcafe"); code != http.StatusOK {
		t.Fatalf("expected 200 switching back to catcafe, got %d", code)
	}
	ags = listAgents()
	if ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected both agents back to 宪宪 & 砚砚 in catcafe mode, got %+v", ags)
	}
	if ids := engine.ParseUserMentions("@Claude 和 @codex 一起看", ags, nil); len(ids) != 2 || ids[0] != "claude" || ids[1] != "codex" {
		t.Fatalf("expected @Claude and @codex to still work in catcafe mode, got %v", ids)
	}

	// 8. Locale partial updates & SSE snapshot verification.
	putRaw := func(payload map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/ui-style", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}

	// Empty body -> 400.
	if code, _ := putRaw(map[string]any{}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty PUT body, got %d", code)
	}
	// Invalid locale -> 400.
	if code, _ := putRaw(map[string]any{"locale": "fr"}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid locale, got %d", code)
	}
	// Switch locale only -> preserves catcafe style, returns English presets & Clover/Inky.
	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	code, snap := putRaw(map[string]any{"locale": "en"})
	if code != http.StatusOK {
		t.Fatalf("expected 200 switching locale to en, got %d", code)
	}
	if snap["style"] != "catcafe" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("unexpected snapshot after locale=en: %+v", snap)
	}
	ags = listAgents()
	if ags[0].DisplayName != "Clover" || ags[1].DisplayName != "Inky" {
		t.Fatalf("expected Clover & Inky in catcafe en mode, got %+v", ags)
	}
	// Verify SSE broadcast carries complete snapshot including presets and resolvedLocale.
	select {
	case ev := <-subCh:
		if ev.Type != "ui_style_changed" {
			t.Fatalf("expected ui_style_changed event, got %q", ev.Type)
		}
		data, _ := ev.Data.(map[string]any)
		if data["locale"] != i18n.PrefEn || data["resolvedLocale"] != i18n.LocaleEn || data["presets"] == nil || data["agents"] == nil {
			t.Fatalf("incomplete ui_style_changed SSE payload: %+v", data)
		}
	default:
		t.Fatal("expected ui_style_changed SSE event to be broadcast")
	}

	// Cross-tab stale save: omitting name/displayName when updating model in en mode must NOT lock customName.
	staleUpdated := patchAgent("claude", map[string]any{
		"adapter":   "claude",
		"model":     "claude-opus-4-6",
		"available": true,
	})
	if staleUpdated.CustomName || staleUpdated.DisplayName != "Clover" {
		t.Fatalf("omitting name fields on model save in en mode should not lock customName: %+v", staleUpdated)
	}

	// Explicit rename in English mode: renaming Inky to "砚砚" (with customName=true) MUST stick as customName=true.
	explicitRename := patchAgent("codex", map[string]any{
		"name":        "砚砚",
		"displayName": "砚砚",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	})
	if !explicitRename.CustomName || explicitRename.DisplayName != "砚砚" {
		t.Fatalf("explicitly renaming Inky to 砚砚 in en mode must persist customName=true: %+v", explicitRename)
	}
	// Reset codex back to default before style-only check.
	_ = patchAgent("codex", map[string]any{
		"adapter":          "codex",
		"available":        true,
		"resetDefaultName": true,
	})

	// Mixed valid style with explicit locale:null must be strictly rejected with 400.
	if code, _ := putRaw(map[string]any{"style": "catcafe", "locale": nil}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for mixed style + locale:null, got %d", code)
	}

	// Style-only update preserves locale=en.
	code, snap = putRaw(map[string]any{"style": "minimal"})
	if code != http.StatusOK || snap["style"] != "minimal" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("style-only update must preserve locale=en: code=%d snap=%+v", code, snap)
	}
}

func TestAgentNameUniquenessGuard(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	st, err := store.Open(filepath.Join(t.TempDir(), "unique-agent-name.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, url string, payload map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(method, url, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, url, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Creating a custom member whose name matches the default Cat Cafe nickname "斑斑" must fail with 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "斑斑",
		"displayName": "斑斑",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate resolved name 斑斑, got %d", code)
	}

	// 2. Creating a second default-following antigravity member (customName=false) also resolves to "斑斑" -> 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "Antigravity",
		"displayName": "Antigravity",
		"customName":  false,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for second default antigravity member, got %d", code)
	}

	// 3. Creating a distinct prefix-sharing member "斑斑·丰" succeeds.
	code, created := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "斑斑·丰",
		"displayName": "斑斑·丰",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	})
	if code != http.StatusCreated {
		t.Fatalf("expected 201 for 斑斑·丰, got %d (%v)", code, created)
	}
	fengID, _ := created["id"].(string)

	// 4. Creating another member with same name (with surrounding spaces) fails with 409.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        " 斑斑·丰 ",
		"displayName": " 斑斑·丰 ",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate 斑斑·丰, got %d", code)
	}

	// 5. Renaming 斑斑·丰 to 斑斑 fails with 409.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"name":        "斑斑",
		"displayName": "斑斑",
		"customName":  true,
		"adapter":     "antigravity",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 renaming 斑斑·丰 to 斑斑, got %d", code)
	}

	// 6. Resetting 斑斑·丰 back to default name while 斑斑 exists fails with 409.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"adapter":          "antigravity",
		"available":        true,
		"resetDefaultName": true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 resetting 斑斑·丰 to occupied default name, got %d", code)
	}

	// 7. Updating an unrelated field on 斑斑·丰 (model) succeeds.
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/"+fengID, map[string]any{
		"name":        "斑斑·丰",
		"displayName": "斑斑·丰",
		"customName":  true,
		"adapter":     "antigravity",
		"model":       "gemini-4-neon",
		"available":   true,
	}); code != http.StatusOK {
		t.Fatalf("expected 200 updating model on 斑斑·丰, got %d", code)
	}

	// 8. Multi-'@' leading prefix still trips uniqueness guard.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "@@斑斑·丰",
		"displayName": "其他名称",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 for @@斑斑·丰 handle collision, got %d", code)
	}

	// 9. Cross-style collision guard: create custom "宪宪", switch to minimal, then create default claude.
	// It succeeds as "Claude" with customName=true so switching back to catcafe never collides.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "宪宪",
		"displayName": "宪宪",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	}); code != http.StatusCreated {
		t.Fatalf("expected 201 creating custom 宪宪, got %d", code)
	}
	if code, _ := doJSON(http.MethodPut, ts.URL+"/api/v1/ui-style", map[string]any{
		"style": "minimal",
	}); code != http.StatusOK {
		t.Fatalf("expected 200 switching to minimal, got %d", code)
	}
	code, createdClaude := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "Claude",
		"displayName": "Claude",
		"customName":  false,
		"adapter":     "claude",
		"available":   true,
	})
	if code != http.StatusCreated {
		t.Fatalf("expected 201 creating claude in minimal style, got %d (%v)", code, createdClaude)
	}
	if cn, _ := createdClaude["customName"].(bool); !cn {
		t.Fatalf("expected cross-style collision to lock customName=true, got %v", createdClaude)
	}
	if code, _ := doJSON(http.MethodPut, ts.URL+"/api/v1/ui-style", map[string]any{
		"style": "catcafe",
	}); code != http.StatusOK {
		t.Fatalf("expected 200 switching back to catcafe, got %d", code)
	}
	resp, err := http.Get(ts.URL + "/api/v1/agents")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/agents: err=%v status=%v", err, resp.StatusCode)
	}
	defer resp.Body.Close()
	var listOut struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listOut); err != nil {
		t.Fatal(err)
	}
	seenNames := map[string]bool{}
	for _, ag := range listOut.Agents {
		key := store.NormalizeAgentNameKey(ag.DisplayName)
		if seenNames[key] {
			t.Fatalf("duplicate displayName %q after switching back to catcafe: %+v", ag.DisplayName, listOut.Agents)
		}
		seenNames[key] = true
	}
}

func TestSwitchHarnessPreservesDefaultAgentNameAndStyleSwitchDedup(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	st, err := store.Open(filepath.Join(t.TempDir(), "harness-rename-dedup.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, ag := range []store.Agent{
		{ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true},
		{ID: "devin", Name: "Devin", DisplayName: "Devin", Adapter: "devin", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, url string, payload map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(method, url, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, url, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	assertNoDuplicateNames := func(stage string) []store.Agent {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/agents")
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("[%s] GET /api/v1/agents: err=%v status=%v", stage, err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var listOut struct {
			Agents []store.Agent `json:"agents"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&listOut); err != nil {
			t.Fatalf("[%s] decode agents: %v", stage, err)
		}
		seen := map[string]string{}
		for _, ag := range listOut.Agents {
			for _, raw := range []string{ag.DisplayName, ag.Name} {
				k := store.NormalizeAgentNameKey(raw)
				if prevID, dup := seen[k]; dup && prevID != ag.ID {
					t.Fatalf("[%s] duplicate agent identity %q between %s and %s: %+v", stage, k, prevID, ag.ID, listOut.Agents)
				}
				seen[k] = ag.ID
			}
		}
		return listOut.Agents
	}

	// 1. Switching harness on default-following "丁丁" (devin -> antigravity) when "斑斑" already exists
	// must NOT fail with 409 or rename it to "斑斑"; it must keep "丁丁" and lock customName=true.
	code, switched := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/devin", map[string]any{
		"adapter":   "antigravity",
		"available": true,
	})
	if code != http.StatusOK {
		t.Fatalf("expected 200 switching devin -> antigravity, got %d (%v)", code, switched)
	}
	if switched["displayName"] != "丁丁" || switched["name"] != "丁丁" || switched["customName"] != true || switched["adapter"] != "antigravity" {
		t.Fatalf("expected devin switch to keep 丁丁 with customName=true, got %+v", switched)
	}
	assertNoDuplicateNames("after devin->antigravity")

	// 2. Switching harness on default-following "砚砚" (codex -> opencode) when "金哥" is FREE
	// and caller echoes back customName=false + resolved name (like CLI patchAgentFields) must still preserve "砚砚".
	code, switchedCodex := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/codex", map[string]any{
		"name":        "砚砚",
		"displayName": "砚砚",
		"customName":  false,
		"adapter":     "opencode",
		"available":   true,
	})
	if code != http.StatusOK {
		t.Fatalf("expected 200 switching codex -> opencode, got %d (%v)", code, switchedCodex)
	}
	if switchedCodex["displayName"] != "砚砚" || switchedCodex["customName"] != true || switchedCodex["adapter"] != "opencode" {
		t.Fatalf("expected codex->opencode to preserve 砚砚 with customName=true, got %+v", switchedCodex)
	}
	assertNoDuplicateNames("after codex->opencode")

	// 3. Explicit resetDefaultName=true during or after switch still opts back into new harness's default name when free.
	code, resetOpencode := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/codex", map[string]any{
		"resetDefaultName": true,
	})
	if code != http.StatusOK || resetOpencode["displayName"] != "金哥" || resetOpencode["customName"] != false {
		t.Fatalf("expected explicit resetDefaultName to restore 金哥 (customName=false), got code=%d body=%+v", code, resetOpencode)
	}

	// 4. Custom name matching another default agent's minimal name ("Claude") in catcafe mode:
	// switching to minimal must reconcile names cleanly so zero duplicates exist.
	code, customMinimalCollision := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "Claude",
		"displayName": "Claude",
		"customName":  true,
		"adapter":     "pi",
		"available":   true,
	})
	if code != http.StatusCreated {
		t.Fatalf("expected 201 creating custom Claude in catcafe mode, got %d (%v)", code, customMinimalCollision)
	}
	customPiID, _ := customMinimalCollision["id"].(string)

	if code, _ := doJSON(http.MethodPut, ts.URL+"/api/v1/ui-style", map[string]any{"style": "minimal"}); code != http.StatusOK {
		t.Fatalf("expected 200 switching to minimal, got %d", code)
	}
	agsMinimal := assertNoDuplicateNames("after switching to minimal with custom Claude")
	var claudeAfterMin, piAfterMin store.Agent
	for _, a := range agsMinimal {
		if a.ID == "claude" {
			claudeAfterMin = a
		}
		if a.ID == customPiID {
			piAfterMin = a
		}
	}
	if piAfterMin.DisplayName != "Claude" || !piAfterMin.CustomName {
		t.Fatalf("custom-named member must keep its name Claude, got %+v", piAfterMin)
	}
	if claudeAfterMin.DisplayName != "Claude 2" || !claudeAfterMin.CustomName {
		t.Fatalf("colliding default claude must reconcile to Claude 2 (customName=true), got %+v", claudeAfterMin)
	}

	// 5. Same-name resetDefaultName in minimal mode must STILL run cross-style collision guard:
	// Create custom "金哥" (catcafe default of opencode), rename opencode ("codex") to custom "OpenCode",
	// then call resetDefaultName while in minimal mode (where resolved name stays "OpenCode", so nameChanged==false).
	if code, body := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "金哥",
		"displayName": "金哥",
		"customName":  true,
		"adapter":     "grok",
		"available":   true,
	}); code != http.StatusCreated {
		t.Fatalf("expected 201 creating custom 金哥 in minimal mode, got %d (%v)", code, body)
	}
	if code, body := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/codex", map[string]any{
		"name":        "OpenCode",
		"displayName": "OpenCode",
		"customName":  true,
	}); code != http.StatusOK {
		t.Fatalf("expected 200 locking opencode agent as OpenCode, got %d (%v)", code, body)
	}
	code, resetSameName := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/codex", map[string]any{
		"resetDefaultName": true,
	})
	if code != http.StatusOK {
		t.Fatalf("expected 200 on resetDefaultName in minimal mode, got %d (%v)", code, resetSameName)
	}
	if resetSameName["customName"] != true {
		t.Fatalf("cross-style collision must keep customName=true even when active minimal name didn't change, got %+v", resetSameName)
	}
	if code, _ := doJSON(http.MethodPut, ts.URL+"/api/v1/ui-style", map[string]any{"style": "catcafe"}); code != http.StatusOK {
		t.Fatalf("expected 200 switching back to catcafe, got %d", code)
	}
	assertNoDuplicateNames("after switching back to catcafe following minimal resetDefaultName")

	// 6. Locale switch (zh-CN -> en) reconciles when a custom member occupies another default member's English name.
	if code, body := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "Spots",
		"displayName": "Spots",
		"customName":  true,
		"adapter":     "grok",
		"available":   true,
	}); code != http.StatusCreated {
		t.Fatalf("expected 201 creating custom Spots in zh-CN mode, got %d (%v)", code, body)
	}
	if code, _ := doJSON(http.MethodPut, ts.URL+"/api/v1/ui-style", map[string]any{"locale": "en"}); code != http.StatusOK {
		t.Fatalf("expected 200 switching locale to en, got %d", code)
	}
	assertNoDuplicateNames("after switching locale to en with custom Spots")

	// 7. Reject pure-@ names on both create and update so uniqueness checks can never be bypassed.
	if code, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
		"name":        "@@@",
		"displayName": "@@@",
		"customName":  true,
		"adapter":     "codex",
		"available":   true,
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for pure-@ create, got %d", code)
	}
	if code, _ := doJSON(http.MethodPatch, ts.URL+"/api/v1/agents/devin", map[string]any{
		"name":        "@@@",
		"displayName": "@@@",
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for pure-@ update, got %d", code)
	}

	// 8. Concurrent creates with identical names must serialize cleanly: exactly one 201 and one 409.
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			c, _ := doJSON(http.MethodPost, ts.URL+"/api/v1/agents", map[string]any{
				"name":        "并发猫",
				"displayName": "并发猫",
				"customName":  true,
				"adapter":     "codex",
				"available":   true,
			})
			codes[idx] = c
		}(i)
	}
	wg.Wait()
	if !((codes[0] == http.StatusCreated && codes[1] == http.StatusConflict) ||
		(codes[0] == http.StatusConflict && codes[1] == http.StatusCreated)) {
		t.Fatalf("expected one 201 and one 409 for concurrent duplicate create, got %v", codes)
	}
	assertNoDuplicateNames("after concurrent create")
}
