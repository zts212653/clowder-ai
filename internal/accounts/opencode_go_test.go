package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOpenCodeGoTargetsAndIsolation(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	auth := m.opencodeAuthPathFn()
	if err := writeFileAtomic(auth, []byte(`{"old":{"type":"api","key":"keep"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(auth), "opencode.db"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk_0123456789", Targets: map[string]bool{AdapterPi: true, AdapterOpenCode: true}})
	if err != nil {
		t.Fatal(err)
	}
	if p.Targets[AdapterOpenCode] || !p.Targets[AdapterPi] {
		t.Fatal(p.Targets)
	}
	targets := m.providerTargetsFromCaps([]AdapterCapability{{ID: AdapterOpenCode, AcceptsAPIProviders: true}})
	if !targets[0].Unavailable || targets[0].UnavailableCommand == "" {
		t.Fatal(targets)
	}
	if _, err := m.prepareProviderKeyRuntime(AdapterOpenCode, p.ID, p.Keys[0].ID); err == nil || !strings.Contains(err.Error(), "2.x") {
		t.Fatal(err)
	}
	if owned, err := syncOpenCodeProviders(m, nil, []string{"old"}); err != nil || len(owned) > 0 {
		t.Fatal(owned, err)
	}
	if raw, _ := os.ReadFile(auth); !strings.Contains(string(raw), "keep") {
		t.Fatal("v2 modified legacy file")
	}
	models := filepath.Join(m.piAgentDirFn(), "models.json")
	if _, err := os.Stat(models); !os.IsNotExist(err) {
		t.Fatal("unexpected models override")
	}
	if raw, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "auth.json")); !strings.Contains(string(raw), "opencode-go") {
		t.Fatal("missing pi auth")
	}
	manual := `{"providers":{"opencode-go":{"apiKey":"manual"}}}`
	if err := os.WriteFile(models, []byte(manual), 0600); err != nil {
		t.Fatal(err)
	}
	p, err = m.UpdateProvider(ctx, p.ID, UpdateAPIProviderRequest{Targets: map[string]bool{AdapterPi: true, AdapterOpenCode: true}})
	if err != nil || p.Targets[AdapterOpenCode] {
		t.Fatal(err, p.Targets)
	}
	rt, err := m.prepareProviderKeyRuntime(AdapterPi, p.ID, p.Keys[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(rt.ExtraEnv["PI_CODING_AGENT_DIR"], "models.json")); !os.IsNotExist(err) {
		t.Fatal("shadowed native Pi provider")
	}
	if raw, _ := os.ReadFile(models); string(raw) != manual {
		t.Fatal("modified host models")
	}
}

func TestOpenCodeGoNoTargetChanges(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	var active string
	m.OnProviderChange(func(preset string) { active, _ = m.ActiveAPIProviderKey(preset) })
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk-1234567890"})
	if err != nil || active != "oc_sk-1234567890" || p.Keys[0].MaskedKey == active {
		t.Fatal("create", err)
	}
	if _, err := m.DeleteProvider(ctx, p.ID); err != nil || active != "" {
		t.Fatal("delete", err)
	}
	for _, slug := range []string{"opencode-go", "opencode_go", "OpenCodeGo", "opencode"} {
		preset, _, _, _, _ := inferPresetFromHostKey(slug)
		if (preset == "opencode-go") != (slug != "opencode") {
			t.Fatal(slug, preset)
		}
	}
}

func TestOpenCodeGoProxyUsesModels(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer proxy-key" {
			t.Error("incorrect proxy request")
		}
		w.Write([]byte(`{"data":[{"id":"deepseek-v4.1-flash"}]}`))
	}))
	defer server.Close()
	p := APIProvider{Preset: "opencode-go", BaseURL: server.URL + "/v1", Protocol: ProviderProtocolOpenAI}
	probe := m.probeProviderKeyHTTP(context.Background(), p, "proxy-key")
	if probe.Error != "" || probe.Status == "" || len(probe.Windows) > 0 {
		t.Fatal(probe)
	}
}

type goProbeTransport int

func (status goProbeTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: int(status), Body: io.NopCloser(strings.NewReader(`{"type":"error","error":{"type":"EntitlementError","message":"oc_sk_private_key"}}`))}, nil
}
func TestOpenCodeGoProbeErrors(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	for _, code := range []int{401, 403} {
		m.httpClient = &http.Client{Transport: goProbeTransport(code)}
		probe := m.probeProviderKeyHTTP(context.Background(), APIProvider{Preset: "opencode-go"}, "oc_sk_private_key")
		raw, err := json.Marshal(probe)
		if err != nil || probe.Invalid != (code == 401) || probe.Error == "" || strings.Contains(string(raw), "oc_sk_private_key") {
			t.Fatalf("incorrect probe result for %d", code)
		}
	}
}

type goProbeRedirect struct{ endpoint string }

func (r goProbeRedirect) RoundTrip(req *http.Request) (*http.Response, error) {
	next, err := http.NewRequestWithContext(req.Context(), req.Method, r.endpoint+req.URL.Path, nil)
	if err != nil {
		return nil, err
	}
	next.Header = req.Header.Clone()
	return http.DefaultTransport.RoundTrip(next)
}

func TestOpenCodeGoProbeSharesReading(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk_0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) > 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if r.URL.Path != "/inference/go/v1/usage" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		io.WriteString(w, `{"usage":{"rolling":{"percent":31},"weekly":{"percent":42},"monthly":{"percent":50}}}`)
	}))
	defer srv.Close()
	m.httpClient = &http.Client{Transport: goProbeRedirect{srv.URL}}
	var card usage.QuotaCard
	qs := usage.NewQuotaService(nil)
	defer qs.Close()
	qs.SetBoundOpenCodeGo(m.ProbeBoundOpenCodeGo)
	qs.SetOnUpdated(func(res usage.QuotasResponse) {
		for _, c := range res.Cards {
			if c.Provider == "opencode-go" {
				card = c
			}
		}
	})
	m.SetDirectQuotaObserver(func(c usage.QuotaCard) { qs.SeedDirectCard(c, time.Now().UTC()) })
	view, err := m.ProbeProviderKey(ctx, p.ID, p.Keys[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	probe := view.Keys[0].Probe
	if requests.Load() != 1 || card.Provider != "opencode-go" || len(card.Windows) != 3 || card.Windows[0].UsedPercent != 31 || probe == nil || !card.ReadAt.Equal(*probe.ReadAt) {
		t.Fatalf("requests=%d card=%+v probe=%+v", requests.Load(), card, probe)
	}

	for _, origin := range []string{"settings", "usage"} {
		card = usage.QuotaCard{}
		if origin == "settings" {
			if _, err := m.ProbeProviderKey(ctx, p.ID, p.Keys[0].ID); err != nil {
				t.Fatal(err)
			}
		} else {
			qs.GetQuotas(ctx, true, "opencode-go", 0)
		}
		var failed *APIProviderKeyProbe
		for _, provider := range m.Snapshot().Providers {
			if provider.ID == p.ID {
				failed = provider.Keys[0].Probe
			}
		}
		if failed == nil || failed.Error == "" || failed.Error != card.Error || len(failed.Windows) != 3 || len(card.Windows) != 3 || failed.Windows[0].UsedPercent != 31 || card.Windows[0].UsedPercent != 31 || failed.ReadAt == nil || card.ReadAt == nil || !failed.ReadAt.Equal(*probe.ReadAt) || !card.ReadAt.Equal(*probe.ReadAt) {
			t.Fatalf("%s 429: settings=%+v usage=%+v", origin, failed, card)
		}
	}
}

func TestOpenCodeGoUsageRefreshSharesWithSettings(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk_0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			close(started)
			<-release
		}
		io.WriteString(w, `{"usage":{"rolling":{"percent":31},"weekly":{"percent":42},"monthly":{"percent":50}}}`)
	}))
	defer srv.Close()
	m.httpClient = &http.Client{Transport: goProbeRedirect{srv.URL}}
	qs := usage.NewQuotaService(nil)
	defer qs.Close()
	qs.SetBoundOpenCodeGo(m.ProbeBoundOpenCodeGo)
	done := make(chan usage.QuotasResponse, 1)
	go func() { done <- qs.GetQuotas(ctx, true, "opencode-go", 0) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("no usage probe")
	}
	waiter, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	_, err = m.ProbeProviderKey(waiter, p.ID, p.Keys[0].ID)
	close(release)
	res := <-done
	if !errors.Is(err, context.DeadlineExceeded) || requests.Load() != 1 || len(res.Cards) != 1 {
		t.Fatalf("wait err=%v requests=%d cards=%d", err, requests.Load(), len(res.Cards))
	}
	for _, v := range m.Snapshot().Providers {
		if v.ID != p.ID {
			continue
		}
		probe := v.Keys[0].Probe
		if probe == nil || len(probe.Windows) != 3 || probe.Windows[0].UsedPercent != 31 || !probe.ReadAt.Equal(*res.Cards[0].ReadAt) {
			t.Fatalf("settings did not receive usage reading: %+v", probe)
		}
		return
	}
	t.Fatal("missing provider")
}

func TestOpenCodeGoProbeRespectsCallerCancellationDuringDrain(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	ctx := context.Background()
	p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "opencode-go", APIKey: "oc_sk_0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
	}))
	defer srv.Close()
	m.httpClient = &http.Client{Transport: goProbeRedirect{srv.URL}}

	reqCtx, cancel := context.WithCancel(ctx)
	done := make(chan bool, 1)
	go func() {
		_, handled := m.ProbeBoundOpenCodeGo(reqCtx)
		done <- handled
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("expected OpenCode Go probe to start")
	}

	cancel()
	select {
	case handled := <-done:
		if !handled {
			t.Fatal("expected ProbeBoundOpenCodeGo to report handled=true on cancellation")
		}
	case <-time.After(500 * time.Millisecond):
		m.Close()
		t.Fatal("ProbeBoundOpenCodeGo ignored caller cancellation and blocked drain")
	}
	m.Close()
	if _, err := m.ProbeProviderKey(ctx, p.ID, p.Keys[0].ID); !errors.Is(err, context.Canceled) {
		t.Fatalf("new provider probe after close: %v", err)
	}
}
