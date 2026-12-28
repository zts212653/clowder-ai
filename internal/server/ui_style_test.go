package server

import (
	"net/http"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestUIStyleAPIAndAgentIdentityLifecycle(t *testing.T) {
	defer i18n.SetHostLocaleForTest(i18n.LocaleZhCN)()
	srv, _, eng, _ := newTestServer(t,
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true, Avatar: "/avatars/family/custom/photo.png"},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
	)
	h := srv.Handler()

	// 1. Default style is catcafe + zh-CN with all BuiltinSpecs presets.
	var styleSnap struct {
		Style          store.UIStyle         `json:"style"`
		Locale         i18n.LocalePref       `json:"locale"`
		ResolvedLocale i18n.Locale           `json:"resolvedLocale"`
		Presets        []store.CatCafePreset `json:"presets"`
	}
	getJSON(t, h, "/api/v1/ui-style", &styleSnap)
	if styleSnap.Style != store.UIStyleCatCafe || styleSnap.Locale != i18n.PrefZhCN ||
		styleSnap.ResolvedLocale != i18n.LocaleZhCN || len(styleSnap.Presets) != len(runtime.BuiltinSpecs()) {
		t.Fatalf("unexpected default ui-style: %+v", styleSnap)
	}

	listAgents := func() []store.Agent {
		t.Helper()
		var out struct {
			Agents []store.Agent `json:"agents"`
		}
		getJSON(t, h, "/api/v1/agents", &out)
		return out.Agents
	}
	patchAgent := func(id string, payload map[string]any) store.Agent {
		t.Helper()
		var out store.Agent
		patchJSON(t, h, "/api/v1/agents/"+id, payload, &out)
		return out
	}

	// 2. Cat Cafe nicknames resolved; updating model keeps customName=false; explicit rename locks customName=true.
	if ags := listAgents(); ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected 宪宪 & 砚砚 in catcafe mode, got %+v", ags)
	}
	if updated := patchAgent("claude", map[string]any{"name": "宪宪", "displayName": "宪宪", "adapter": "claude", "model": "claude-sonnet-4-6", "available": true}); updated.CustomName || updated.DisplayName != "宪宪" || updated.Model != "claude-sonnet-4-6" {
		t.Fatalf("updating model should keep customName=false: %+v", updated)
	}
	if updated := patchAgent("codex", map[string]any{"avatar": "/avatars/family/inky-se.png", "name": "小太阳", "displayName": "小太阳", "adapter": "codex", "available": true}); !updated.CustomName || updated.DisplayName != "小太阳" {
		t.Fatalf("renaming codex should set customName=true: %+v", updated)
	}

	for _, url := range []string{"/api/v1/ui-style", "/api/v1/agents"} {
		var out struct{ Agents []store.Agent }
		getJSON(t, h, url, &out)
		if len(out.Agents) != 2 || out.Agents[0].Avatar != "/avatars/family/custom/photo.png" || out.Agents[1].Avatar != "/avatars/family/inky-se.webp" {
			t.Fatalf("%s: unexpected avatars: %+v", url, out.Agents)
		}
	}

	// 3. Switch to minimal + cross-style @mentions + resetDefaultName.
	doJSON(t, h, http.MethodPut, "/api/v1/ui-style", map[string]string{"style": "invalid"}, http.StatusBadRequest, nil)
	putJSON(t, h, "/api/v1/ui-style", map[string]string{"style": "minimal"}, nil)
	ags := listAgents()
	if ags[0].DisplayName != "Claude" || ags[1].DisplayName != "小太阳" {
		t.Fatalf("expected Claude + 小太阳 in minimal mode, got %+v", ags)
	}
	if ids := engine.ParseUserMentions("请问 @宪宪 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @宪宪 to match claude in minimal mode, got %v", ids)
	}
	if ids := engine.ParseUserMentions("请问 @Claude 看看", ags, nil); len(ids) != 1 || ids[0] != "claude" {
		t.Fatalf("expected @Claude to match claude, got %v", ids)
	}

	if reset := patchAgent("codex", map[string]any{"name": "小太阳", "displayName": "小太阳", "adapter": "codex", "available": true, "resetDefaultName": true}); reset.CustomName || reset.DisplayName != "Codex" {
		t.Fatalf("resetDefaultName mismatch: %+v", reset)
	}
	putJSON(t, h, "/api/v1/ui-style", map[string]string{"style": "catcafe"}, nil)
	ags = listAgents()
	if ags[0].DisplayName != "宪宪" || ags[1].DisplayName != "砚砚" {
		t.Fatalf("expected 宪宪 & 砚砚 after switching back, got %+v", ags)
	}
	if ids := engine.ParseUserMentions("@Claude 和 @codex 一起看", ags, nil); len(ids) != 2 || ids[0] != "claude" || ids[1] != "codex" {
		t.Fatalf("expected @Claude and @codex to match in catcafe mode, got %v", ids)
	}

	// 4. Locale partial updates, validation & SSE snapshot.
	for _, bad := range []map[string]any{{}, {"locale": "fr"}, {"style": "catcafe", "locale": nil}} {
		doJSON(t, h, http.MethodPut, "/api/v1/ui-style", bad, http.StatusBadRequest, nil)
	}

	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	var snap map[string]any
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"locale": "en"}, &snap)
	if snap["style"] != "catcafe" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("unexpected snapshot after locale=en: %+v", snap)
	}
	if ags := listAgents(); ags[0].DisplayName != "Clover" || ags[1].DisplayName != "Inky" {
		t.Fatalf("expected Clover & Inky in catcafe en mode, got %+v", ags)
	}
	select {
	case ev := <-subCh:
		data, _ := ev.Data.(map[string]any)
		if ev.Type != "ui_style_changed" || data["locale"] != i18n.PrefEn || data["resolvedLocale"] != i18n.LocaleEn || data["presets"] == nil || data["agents"] == nil {
			t.Fatalf("incomplete ui_style_changed SSE payload: %+v", ev)
		}
	default:
		t.Fatal("expected ui_style_changed SSE event")
	}

	// Stale model save omitting name keeps customName=false; explicit rename to "砚砚" locks customName=true.
	if stale := patchAgent("claude", map[string]any{"adapter": "claude", "model": "claude-opus-4-6", "available": true}); stale.CustomName || stale.DisplayName != "Clover" {
		t.Fatalf("model save locked customName: %+v", stale)
	}
	if exp := patchAgent("codex", map[string]any{"name": "砚砚", "displayName": "砚砚", "customName": true, "adapter": "codex", "available": true}); !exp.CustomName || exp.DisplayName != "砚砚" {
		t.Fatalf("explicit rename in en mode failed: %+v", exp)
	}
	patchAgent("codex", map[string]any{"adapter": "codex", "available": true, "resetDefaultName": true})

	// Style-only update preserves locale=en.
	snap = nil
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"style": "minimal"}, &snap)
	if snap["style"] != "minimal" || snap["locale"] != "en" || snap["resolvedLocale"] != "en" {
		t.Fatalf("style-only update lost locale=en: %+v", snap)
	}
}

func TestAgentNameUniquenessGuard(t *testing.T) {
	defer i18n.SetHostLocaleForTest(i18n.LocaleZhCN)()
	srv, _, _, _ := newTestServer(t, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	})
	h := srv.Handler()

	// 1. Duplicate resolved name "斑斑" or second default antigravity -> 409.
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "斑斑", "displayName": "斑斑", "customName": true, "adapter": "antigravity", "available": true}, http.StatusConflict, nil)
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "Antigravity", "displayName": "Antigravity", "customName": false, "adapter": "antigravity", "available": true}, http.StatusConflict, nil)

	// 2. Distinct prefix-sharing name "斑斑·丰" succeeds; space/@@ duplicates & colliding renames/resets -> 409.
	var created map[string]any
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "斑斑·丰", "displayName": "斑斑·丰", "customName": true, "adapter": "antigravity", "available": true}, http.StatusCreated, &created)
	fengID, _ := created["id"].(string)

	for _, body := range []map[string]any{
		{"name": " 斑斑·丰 ", "displayName": " 斑斑·丰 ", "customName": true, "adapter": "codex", "available": true},
		{"name": "@@斑斑·丰", "displayName": "其他名称", "customName": true, "adapter": "codex", "available": true},
	} {
		postJSON(t, h, "/api/v1/agents", body, http.StatusConflict, nil)
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/"+fengID, map[string]any{"name": "斑斑", "displayName": "斑斑", "customName": true, "adapter": "antigravity", "available": true}, http.StatusConflict, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/"+fengID, map[string]any{"adapter": "antigravity", "available": true, "resetDefaultName": true}, http.StatusConflict, nil)
	patchJSON(t, h, "/api/v1/agents/"+fengID, map[string]any{"name": "斑斑·丰", "displayName": "斑斑·丰", "customName": true, "adapter": "antigravity", "model": "gemini-4-neon", "available": true}, nil)

	// 3. Cross-style collision guard: custom "宪宪" + minimal default claude locks customName=true.
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "宪宪", "displayName": "宪宪", "customName": true, "adapter": "codex", "available": true}, http.StatusCreated, nil)
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"style": "minimal"}, nil)
	var createdClaude map[string]any
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "Claude", "displayName": "Claude", "customName": false, "adapter": "claude", "available": true}, http.StatusCreated, &createdClaude)
	if cn, _ := createdClaude["customName"].(bool); !cn {
		t.Fatalf("expected cross-style collision to lock customName=true, got %v", createdClaude)
	}
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"style": "catcafe"}, nil)

	var listOut struct {
		Agents []store.Agent `json:"agents"`
	}
	getJSON(t, h, "/api/v1/agents", &listOut)
	seen := map[string]bool{}
	for _, ag := range listOut.Agents {
		k := store.NormalizeAgentNameKey(ag.DisplayName)
		if seen[k] {
			t.Fatalf("duplicate displayName %q after switching back to catcafe: %+v", ag.DisplayName, listOut.Agents)
		}
		seen[k] = true
	}
}

func TestSwitchHarnessPreservesDefaultAgentNameAndStyleSwitchDedup(t *testing.T) {
	defer i18n.SetHostLocaleForTest(i18n.LocaleZhCN)()
	srv, _, _, _ := newTestServer(t,
		store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true},
		store.Agent{ID: "devin", Name: "Devin", DisplayName: "Devin", Adapter: "devin", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
	)
	h := srv.Handler()

	assertNoDuplicateNames := func(stage string) []store.Agent {
		t.Helper()
		var listOut struct {
			Agents []store.Agent `json:"agents"`
		}
		getJSON(t, h, "/api/v1/agents", &listOut)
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

	// 1-3. Harness switch preserves default name with customName=true; explicit resetDefaultName restores new harness name.
	var switched, switchedCodex, resetOpencode map[string]any
	patchJSON(t, h, "/api/v1/agents/devin", map[string]any{"adapter": "antigravity", "available": true}, &switched)
	if switched["displayName"] != "丁丁" || switched["name"] != "丁丁" || switched["customName"] != true || switched["adapter"] != "antigravity" {
		t.Fatalf("devin switch mismatch: %+v", switched)
	}
	assertNoDuplicateNames("after devin->antigravity")

	patchJSON(t, h, "/api/v1/agents/codex", map[string]any{"name": "砚砚", "displayName": "砚砚", "customName": false, "adapter": "opencode", "available": true}, &switchedCodex)
	if switchedCodex["displayName"] != "砚砚" || switchedCodex["customName"] != true || switchedCodex["adapter"] != "opencode" {
		t.Fatalf("codex->opencode mismatch: %+v", switchedCodex)
	}
	assertNoDuplicateNames("after codex->opencode")

	patchJSON(t, h, "/api/v1/agents/codex", map[string]any{"resetDefaultName": true}, &resetOpencode)
	if resetOpencode["displayName"] != "金哥" || resetOpencode["customName"] != false {
		t.Fatalf("resetDefaultName mismatch: %+v", resetOpencode)
	}

	// 4. Custom "Claude" in catcafe mode reconciles default claude to "Claude 2" on switch to minimal.
	var customPi map[string]any
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "Claude", "displayName": "Claude", "customName": true, "adapter": "pi", "available": true}, http.StatusCreated, &customPi)
	customPiID, _ := customPi["id"].(string)
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"style": "minimal"}, nil)
	agsMinimal := assertNoDuplicateNames("after minimal with custom Claude")
	var claudeAfterMin, piAfterMin store.Agent
	for _, a := range agsMinimal {
		if a.ID == "claude" {
			claudeAfterMin = a
		}
		if a.ID == customPiID {
			piAfterMin = a
		}
	}
	if piAfterMin.DisplayName != "Claude" || !piAfterMin.CustomName || claudeAfterMin.DisplayName != "Claude 2" || !claudeAfterMin.CustomName {
		t.Fatalf("unexpected reconciliation: pi=%+v claude=%+v", piAfterMin, claudeAfterMin)
	}

	// 5. Same-name resetDefaultName in minimal mode still enforces cross-style collision guard.
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "金哥", "displayName": "金哥", "customName": true, "adapter": "grok", "available": true}, http.StatusCreated, nil)
	patchJSON(t, h, "/api/v1/agents/codex", map[string]any{"name": "OpenCode", "displayName": "OpenCode", "customName": true}, nil)
	var resetSameName map[string]any
	patchJSON(t, h, "/api/v1/agents/codex", map[string]any{"resetDefaultName": true}, &resetSameName)
	if resetSameName["customName"] != true {
		t.Fatalf("cross-style collision must keep customName=true: %+v", resetSameName)
	}
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"style": "catcafe"}, nil)
	assertNoDuplicateNames("after catcafe following minimal resetDefaultName")

	// 6. Locale switch zh-CN -> en reconciles custom Spots.
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "Spots", "displayName": "Spots", "customName": true, "adapter": "grok", "available": true}, http.StatusCreated, nil)
	putJSON(t, h, "/api/v1/ui-style", map[string]any{"locale": "en"}, nil)
	assertNoDuplicateNames("after en with custom Spots")

	// 7. Pure-@ names rejected on create and update.
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "@@@", "displayName": "@@@", "customName": true, "adapter": "codex", "available": true}, http.StatusBadRequest, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/agents/devin", map[string]any{"name": "@@@", "displayName": "@@@"}, http.StatusBadRequest, nil)

	// 8. Concurrent identical creates serialize cleanly: one 201 and one 409.
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			codes[idx] = doReq(t, h, http.MethodPost, "/api/v1/agents", map[string]any{
				"name": "并发猫", "displayName": "并发猫", "customName": true, "adapter": "codex", "available": true,
			}).Code
		}(i)
	}
	wg.Wait()
	if !((codes[0] == http.StatusCreated && codes[1] == http.StatusConflict) ||
		(codes[0] == http.StatusConflict && codes[1] == http.StatusCreated)) {
		t.Fatalf("expected one 201 and one 409 for concurrent duplicate create, got %v", codes)
	}
	assertNoDuplicateNames("after concurrent create")
}
