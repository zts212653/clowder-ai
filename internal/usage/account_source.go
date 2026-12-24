package usage

import (
	"context"
	"time"
)

type AccountQuotaSource interface {
	AccountQuotaCards() []QuotaCard
	RefreshAccountQuotas(ctx context.Context, provider, accountID string, force bool, ttl time.Duration, activeOnly bool)
}

func (qs *QuotaService) SetAccountQuotaSource(src AccountQuotaSource) {
	qs.mu.Lock()
	qs.source = src
	qs.mu.Unlock()
}

func (qs *QuotaService) accountSource() AccountQuotaSource {
	qs.mu.Lock()
	defer qs.mu.Unlock()
	return qs.source
}

func accountOwns(accounts []QuotaCard, provider string) bool {
	for _, a := range accounts {
		if a.Provider == provider {
			return true
		}
	}
	return false
}

func (qs *QuotaService) addAccounts(resp *QuotasResponse) {
	if src := qs.accountSource(); src != nil {
		accounts := src.AccountQuotaCards()
		cards := resp.Cards[:0]
		for _, c := range resp.Cards {
			if !accountOwns(accounts, c.Provider) {
				cards = append(cards, c)
			}
		}
		resp.Cards = append(accounts, cards...)
	}
}

func (qs *QuotaService) Snapshot(ctx context.Context, historyDays int) QuotasResponse {
	now := time.Now().UTC()
	qs.mu.Lock()
	resp := qs.buildCachedResponseLocked(now, clampHistoryDays(historyDays))
	qs.mu.Unlock()
	qs.addAccounts(&resp)
	qs.attachHistoryIfNeeded(ctx, resp.Cards, resp.Days, now)
	return resp
}

func (qs *QuotaService) TriggerAccountRefresh() { qs.refreshOnDemand("", false) }

func (qs *QuotaService) refreshOnDemand(provider string, direct bool) {
	qs.mu.Lock()
	src := qs.source
	if src == nil || qs.lifeCtx.Err() != nil {
		qs.mu.Unlock()
		return
	}
	qs.asyncWG.Add(1)
	qs.mu.Unlock()
	go func() {
		defer qs.asyncWG.Done()
		ctx, cancel := context.WithTimeout(qs.lifeCtx, defaultQuotaBgProbeTimeout)
		defer cancel()
		if direct {
			qs.refreshSync(ctx, false, provider, 0, false)
		} else {
			src.RefreshAccountQuotas(ctx, provider, "", false, qs.ttl, false)
		}
	}()
}

type quotaSweepKey struct{}

func (qs *QuotaService) RecordAccountCards(ctx context.Context, cards []QuotaCard) {
	now := time.Now().UTC()
	for _, card := range cards {
		qs.RecordCardSnapshots(qs.lifeCtx, card, now)
	}
	// A full sweep publishes after both direct and account probes finish.
	if ctx.Value(quotaSweepKey{}) == nil || ctx.Err() != nil {
		qs.emitUpdated(now)
	}
}

func (qs *QuotaService) SeedDirectCard(card QuotaCard, now time.Time) {
	if sp, ok := findDirectQuotaSpec(card.Provider); !ok || sp.Probe == nil {
		return
	}
	qs.mu.Lock()
	qs.cached[card.Provider] = card
	qs.cachedAt[card.Provider] = now
	snap := qs.snapshotPersistLocked()
	qs.mu.Unlock()
	qs.persistCache(snap)
	qs.RecordCardSnapshots(qs.lifeCtx, card, now)
	qs.emitUpdated(now)
}
