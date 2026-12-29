package usage

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// TestAllBuiltinHarnessesUsageParity is a structural enforcement guard:
// whenever a new built-in CLI is added to runtime.BuiltinSpecs(), this test FAILS
// unless internal/usage explicitly registers a QuotaSpec for it (either QuotaModeDirect
// with a working Probe, or QuotaModeDelegated with an explicit DelegatedNote).
func TestAllBuiltinHarnessesUsageParity(t *testing.T) {
	t.Parallel()
	specs := clowderruntime.BuiltinSpecs()
	if len(specs) == 0 {
		t.Fatal("runtime.BuiltinSpecs() returned empty list")
	}

	quotaSpecs := BuiltinQuotaSpecs()
	bySpecID := map[string]QuotaSpec{}
	seenProvider := map[string]bool{}
	for _, qs := range quotaSpecs {
		if qs.ProviderID != "" {
			if seenProvider[qs.ProviderID] {
				t.Errorf("duplicate QuotaSpec ProviderID %q", qs.ProviderID)
			}
			seenProvider[qs.ProviderID] = true
		}
		if qs.SpecID != "" {
			if _, dup := bySpecID[qs.SpecID]; dup {
				t.Errorf("duplicate QuotaSpec SpecID %q", qs.SpecID)
			}
			bySpecID[qs.SpecID] = qs
		}
	}

	specIDs := map[string]bool{}
	for _, sp := range specs {
		specIDs[sp.ID] = true
		qsp, ok := bySpecID[sp.ID]
		if !ok {
			t.Errorf("CLI %q (%s) 已注册在 runtime.BuiltinSpecs()，但缺少 internal/usage BuiltinQuotaSpecs() 登记；禁止静默遗漏内置 CLI", sp.ID, sp.Label)
			continue
		}
		switch qsp.Mode {
		case QuotaModeDirect:
			if strings.TrimSpace(qsp.ProviderID) == "" || (!qsp.AccountBacked && qsp.Probe == nil) {
				t.Errorf("CLI %q 声明 QuotaModeDirect，但缺少 ProviderID 或 Probe 函数", sp.ID)
			}
			if got := AdapterQuotaProvider(sp.ID); got != qsp.ProviderID {
				t.Errorf("AdapterQuotaProvider(%q) = %q, want %q", sp.ID, got, qsp.ProviderID)
			}
			if got := CanonicalQuotaProvider(sp.ID); got != qsp.ProviderID {
				t.Errorf("CanonicalQuotaProvider(%q) = %q, want %q", sp.ID, got, qsp.ProviderID)
			}
		case QuotaModeDelegated:
			if strings.TrimSpace(qsp.DelegatedNote) == "" {
				t.Errorf("CLI %q 声明 QuotaModeDelegated，但缺少 DelegatedNote 说明", sp.ID)
			}
		default:
			t.Errorf("CLI %q 的 QuotaSpec Mode=%q 非法", sp.ID, qsp.Mode)
		}
	}
	if AdapterQuotaProvider("pi") != "google-ai-ultra" || CanonicalQuotaProvider("dsh") != "deepseek" || CanonicalQuotaProvider("all") != "" {
		t.Errorf("unexpected alias mappings: pi=%q dsh=%q all=%q", AdapterQuotaProvider("pi"), CanonicalQuotaProvider("dsh"), CanonicalQuotaProvider("all"))
	}

	// Ensure no orphan SpecID exists outside runtime.BuiltinSpecs().
	for _, qsp := range quotaSpecs {
		if qsp.SpecID != "" && !specIDs[qsp.SpecID] {
			t.Errorf("orphan QuotaSpec SpecID %q is not present in runtime.BuiltinSpecs()", qsp.SpecID)
		}
	}

	// Verify InvalidateProvider alias resolution (e.g. switching "antigravity" clears "agy",
	// switching "pi" clears "zai").
	svc := NewQuotaService(nil)
	now := time.Now().UTC()
	svc.mu.Lock()
	svc.cached["agy"] = QuotaCard{Provider: "agy", Name: "Antigravity"}
	svc.cachedAt["agy"] = now
	svc.cached["zai"] = QuotaCard{Provider: "zai", Name: "GLM Coding Plan"}
	svc.cachedAt["zai"] = now
	svc.cached["google-ai-ultra"] = QuotaCard{Provider: "google-ai-ultra", Name: "Google AI Ultra"}
	svc.cachedAt["google-ai-ultra"] = now
	svc.mu.Unlock()

	svc.InvalidateProvider("antigravity")
	svc.mu.Lock()
	_, agyStillCached := svc.cached["agy"]
	svc.mu.Unlock()
	if agyStillCached {
		t.Fatalf("InvalidateProvider(\"antigravity\") failed to clear \"agy\" quota cache")
	}

	svc.InvalidateProvider("pi")
	svc.mu.Lock()
	_, zaiStillCached := svc.cached["zai"]
	_, ultraStillCached := svc.cached["google-ai-ultra"]
	svc.mu.Unlock()
	if zaiStillCached {
		t.Fatalf("InvalidateProvider(\"pi\") failed to clear \"zai\" quota cache")
	}
	if ultraStillCached {
		t.Fatalf("InvalidateProvider(\"pi\") failed to clear \"google-ai-ultra\" quota cache")
	}
}

func TestProbeGeminiQuota(t *testing.T) {
	t.Parallel()
	resetAt := time.Now().UTC().Add(4 * time.Hour).Truncate(time.Second)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer gem-access-123" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, ":loadCodeAssist"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloudaicompanionProject": "demo-gcp-proj",
				"currentTier": map[string]any{
					"id":   "standard-tier",
					"name": "Code Assist Standard",
				},
			})
		case strings.HasSuffix(r.URL.Path, ":retrieveUserQuota"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"buckets": []map[string]any{
					{
						"modelId":           "gemini-2.5-pro",
						"remainingFraction": 0.72,
						"resetTime":         resetAt.Format(time.RFC3339),
					},
					{
						"modelId":           "gemini-2.5-pro_vertex",
						"remainingFraction": 0.5,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	plan, windows, _, err := ProbeGeminiCodeAssist(context.Background(), srv.Client(), srv.URL, "gem-access-123", "", time.Now())
	if err != nil || plan != "Code Assist Standard" {
		t.Fatal(plan, err)
	}
	card := QuotaCard{Windows: windows}
	if len(card.Windows) != 1 || card.Windows[0].Name != "gemini-2.5-pro" || card.Windows[0].UsedPercent != 28 {
		t.Fatalf("unexpected gemini windows: %+v", card.Windows)
	}
}
