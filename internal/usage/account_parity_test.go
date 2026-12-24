package usage_test

import (
	"github.com/meow-club/clowder-ai-air/internal/accounts"
	rt "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"testing"
)

func TestAccountQuotaDrivers(t *testing.T) {
	t.Parallel()
	drivers := map[string]bool{}
	for _, d := range accounts.BuiltinDrivers() {
		drivers[d.ID()] = d.Capability(rt.AdapterSpec{ID: d.ID()}, true).SupportsQuota
	}
	for _, s := range usage.BuiltinQuotaSpecs() {
		if !s.AccountBacked {
			continue
		}
		id := s.SpecID
		if s.ProviderID == "google-ai-ultra" {
			id = "pi"
		}
		if !drivers[id] || s.Probe != nil {
			t.Errorf("%s must have exactly one account probe", s.ProviderID)
		}
	}
}
