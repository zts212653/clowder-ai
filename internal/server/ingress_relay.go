package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	webhookRelayFetchTimeout = 15 * time.Second
	webhookRelayRouteTimeout = 8 * time.Second
	webhookRelayAckTimeout   = 8 * time.Second
)

var errWebhookRelayUnavailable = errors.New("当前未配置可用中继地址，无法启用公网 Webhook")

func (s *Server) effectiveRelayBaseURL() string {
	if s.remoteState.relay == nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(s.remoteState.relay.EffectiveRelayURL()), "/")
}

func (s *Server) decorateIngressSource(sec store.IngressSourceSecret) store.IngressSource {
	out := sec.IngressSource
	out.RelayWebhookURL = ""
	if sec.RelayEnabled && strings.TrimSpace(sec.RelayToken) != "" {
		if base := s.effectiveRelayBaseURL(); base != "" {
			out.RelayWebhookURL = base + "/wh/" + strings.TrimSpace(sec.RelayToken)
		}
	}
	return out
}

func webhookRelaySyncStatusAndErr(err error) (int, error) {
	switch {
	case errors.Is(err, errWebhookRelayUnavailable):
		return http.StatusBadRequest, err
	case errors.Is(err, relay.ErrWebhookRouteLimit):
		return http.StatusTooManyRequests, fmt.Errorf("已达中继公网 Webhook 路由上限（%d 条），请先关闭或删除其他公网事件源: %w", relay.DefaultWebhookMaxRoutesPerDevice, err)
	case errors.Is(err, relay.ErrWebhookUnsupported):
		return http.StatusNotImplemented, fmt.Errorf("当前中继服务端版本不支持公网 Webhook，请升级中继: %w", err)
	case errors.Is(err, relay.ErrWebhookTokenConflict):
		return http.StatusConflict, err
	default:
		return http.StatusBadGateway, fmt.Errorf("同步中继公网路由失败：%w", err)
	}
}

func writeIngressMutationErr(w http.ResponseWriter, status int, err error) {
	if status == http.StatusInternalServerError {
		writeStoreErr(w, err)
		return
	}
	writeErr(w, status, err)
}

func (s *Server) publishIngressSourcesChanged() {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "ingress_sources_changed",
		Data: map[string]any{"updatedAt": time.Now().UTC().Format(time.RFC3339Nano)},
	})
}

func (s *Server) reconcileWebhookRelayDemand(ctx context.Context) bool {
	if s.remoteState.relay == nil || s.store == nil {
		return false
	}
	secs, err := s.store.ListIngressSourceSecrets(ctx)
	if err != nil {
		return false
	}
	need := false
	for _, sec := range secs {
		if sec.Enabled && sec.RelayEnabled && strings.TrimSpace(sec.RelayToken) != "" {
			need = true
			break
		}
	}
	s.remoteState.relay.SetDemandWebhookRelay(need)
	return need
}

// syncSingleWebhookRoute registers or revokes a source's public route on the active relay.
// Registration failures are returned directly so callers never persist or advertise a 404 URL.
func (s *Server) syncSingleWebhookRoute(ctx context.Context, sec store.IngressSourceSecret) error {
	mgr := s.remoteState.relay
	wantActive := sec.Enabled && sec.RelayEnabled && strings.TrimSpace(sec.RelayToken) != ""
	if mgr == nil || mgr.Identity() == nil || mgr.EffectiveRelayURL() == "" {
		if wantActive {
			return errWebhookRelayUnavailable
		}
		return nil
	}
	routeID := relay.WebhookRouteID(mgr.Identity().DeviceID(), sec.ID)
	rctx, cancel := context.WithTimeout(ctx, webhookRelayRouteTimeout)
	defer cancel()
	if wantActive {
		if err := mgr.RegisterWebhookRoute(rctx, routeID, relay.HashWebhookToken(sec.RelayToken)); err != nil {
			return err
		}
		mgr.SetDemandWebhookRelay(true)
		return nil
	}
	err := mgr.DeleteWebhookRoute(rctx, routeID)
	s.reconcileWebhookRelayDemand(ctx)
	if err != nil && !errors.Is(err, relay.ErrWebhookUnsupported) {
		s.remoteState.webhookPendingCleanup.Store(true)
		log.Printf("warn: delete relay webhook route %s failed: %v", sec.ID, err)
	}
	return nil
}

func (s *Server) deleteSingleWebhookRoute(ctx context.Context, sourceID string) {
	mgr := s.remoteState.relay
	if mgr == nil || mgr.Identity() == nil {
		return
	}
	s.reconcileWebhookRelayDemand(ctx)
	if mgr.EffectiveRelayURL() == "" {
		return
	}
	routeID := relay.WebhookRouteID(mgr.Identity().DeviceID(), sourceID)
	rctx, cancel := context.WithTimeout(ctx, webhookRelayRouteTimeout)
	defer cancel()
	if err := mgr.DeleteWebhookRoute(rctx, routeID); err != nil && !errors.Is(err, relay.ErrWebhookUnsupported) {
		s.remoteState.webhookPendingCleanup.Store(true)
		log.Printf("warn: delete relay webhook route %s failed: %v", sourceID, err)
	}
}

func (s *Server) cleanupOldRelayWebhookRoutes(ctx context.Context, oldURL, oldToken string) {
	mgr := s.remoteState.relay
	if mgr == nil || strings.TrimSpace(oldURL) == "" {
		return
	}
	cctx, cancel := context.WithTimeout(ctx, webhookRelayRouteTimeout)
	defer cancel()
	if err := mgr.DeleteAllWebhookRoutesAt(cctx, oldURL, oldToken); err != nil {
		log.Printf("warn: revoke old relay webhook routes at %s failed: %v", oldURL, err)
	}
}

func (s *Server) rollbackWebhookRoutesAt(baseURL, authToken string, routeIDs []string) {
	mgr := s.remoteState.relay
	if mgr == nil || len(routeIDs) == 0 || strings.TrimSpace(baseURL) == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), webhookRelayRouteTimeout)
	defer cancel()
	for _, rid := range routeIDs {
		_ = mgr.DeleteWebhookRouteAt(ctx, baseURL, authToken, rid)
	}
}

// preRegisterActiveWebhookRoutes ensures every active local public webhook source can be
// registered on the target relay BEFORE mutating relay config or revoking the old relay.
// Returns the registered route IDs so callers can roll them back if config persistence fails.
func (s *Server) preRegisterActiveWebhookRoutes(ctx context.Context, prevURL, nextURL, nextToken string, activeRoutes map[string]string) ([]string, error) {
	mgr := s.remoteState.relay
	if mgr == nil || strings.TrimSpace(nextURL) == "" || len(activeRoutes) == 0 {
		return nil, nil
	}
	rctx, cancel := context.WithTimeout(ctx, webhookRelayFetchTimeout)
	defer cancel()
	registered := make([]string, 0, len(activeRoutes))
	for rid, tokenHash := range activeRoutes {
		if err := mgr.RegisterWebhookRouteAt(rctx, nextURL, nextToken, rid, tokenHash); err != nil {
			if prevURL != nextURL {
				s.rollbackWebhookRoutesAt(nextURL, nextToken, registered)
			}
			return nil, err
		}
		registered = append(registered, rid)
	}
	return registered, nil
}

// switchRelayWithWebhookGuard serializes relay endpoint switches under webhookRouteMu:
// reads active public webhook routes once, pre-registers them on nextURL before switching,
// preserves the old relay when pre-registration fails and the old relay is still allowed
// to serve, rolls back on mutation failure, and revokes old routes when switched away.
func (s *Server) switchRelayWithWebhookGuard(
	ctx context.Context,
	preview func() (nextURL, nextToken string, needSwitch bool, err error),
	mustSwitchOnPreRegFail func(prevURL, nextURL string) bool,
	apply func(prevURL, nextURL string, preRegErr error) error,
) (preRegErr, applyErr error) {
	mgr := s.remoteState.relay
	if mgr == nil {
		return nil, nil
	}
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	prevURL := mgr.EffectiveRelayURL()
	prevToken := mgr.RelayAuthToken()
	nextURL, nextToken, needSwitch, pErr := preview()
	if pErr != nil || !needSwitch {
		return nil, pErr
	}

	var activeRoutes map[string]string
	if mgr.Identity() != nil && s.store != nil {
		var err error
		activeRoutes, err = s.listActiveWebhookRoutes(ctx, mgr.Identity().DeviceID())
		if err != nil {
			return err, nil
		}
	}
	hasLocalRoutes := len(activeRoutes) > 0 || s.remoteState.webhookPendingCleanup.Load()

	var preRegistered []string
	if nextURL != "" && (prevURL != nextURL || prevToken != nextToken) && len(activeRoutes) > 0 {
		var regErr error
		preRegistered, regErr = s.preRegisterActiveWebhookRoutes(ctx, prevURL, nextURL, nextToken, activeRoutes)
		if regErr != nil {
			if mustSwitchOnPreRegFail == nil || !mustSwitchOnPreRegFail(prevURL, nextURL) {
				if err := apply(prevURL, nextURL, regErr); err != nil {
					return regErr, err
				}
				return regErr, nil
			}
			preRegErr = regErr
			log.Printf("warn: pre-register relay webhook routes at %s failed during forced policy switch: %v", nextURL, regErr)
		}
	}

	if err := apply(prevURL, nextURL, nil); err != nil {
		if prevURL != nextURL {
			s.rollbackWebhookRoutesAt(nextURL, nextToken, preRegistered)
		}
		return nil, err
	}

	switchedURL := mgr.EffectiveRelayURL()
	if prevURL != "" && prevURL != switchedURL && hasLocalRoutes {
		s.cleanupOldRelayWebhookRoutes(ctx, prevURL, prevToken)
	}
	return preRegErr, nil
}

func (s *Server) triggerWebhookSync(reconcileRoutes bool) {
	s.enqueueWebhookSync(reconcileRoutes, false)
}

func (s *Server) triggerWebhookNotify() {
	s.enqueueWebhookSync(false, true)
}

func (s *Server) enqueueWebhookSync(reconcileRoutes, forceFetch bool) {
	if s.lifecycle.draining.Load() || s.remoteState.relay == nil {
		return
	}
	s.remoteState.webhookSyncMu.Lock()
	if reconcileRoutes {
		s.remoteState.webhookReconcile = true
	}
	if forceFetch {
		s.remoteState.webhookForceFetch = true
	}
	if s.remoteState.webhookSyncing {
		s.remoteState.webhookDirty = true
		s.remoteState.webhookSyncMu.Unlock()
		return
	}
	s.remoteState.webhookSyncing = true
	s.remoteState.webhookDirty = false
	s.remoteState.webhookSyncMu.Unlock()

	s.lifecycle.mu.Lock()
	ctx := s.lifecycle.ctx
	if s.lifecycle.closed || ctx == nil || ctx.Err() != nil {
		s.lifecycle.mu.Unlock()
		s.remoteState.webhookSyncMu.Lock()
		s.remoteState.webhookSyncing = false
		s.remoteState.webhookDirty = false
		s.remoteState.webhookReconcile = false
		s.remoteState.webhookForceFetch = false
		s.remoteState.webhookSyncMu.Unlock()
		return
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	go func() {
		defer s.lifecycle.bgWG.Done()
		s.runWebhookSyncLoop(ctx)
	}()
}

func (s *Server) runWebhookSyncLoop(ctx context.Context) {
	for {
		s.remoteState.webhookSyncMu.Lock()
		doReconcile := s.remoteState.webhookReconcile
		forceFetch := s.remoteState.webhookForceFetch
		s.remoteState.webhookReconcile = false
		s.remoteState.webhookForceFetch = false
		s.remoteState.webhookSyncMu.Unlock()

		if ctx.Err() == nil && !s.lifecycle.draining.Load() {
			if doReconcile {
				s.reconcileAllWebhookRoutes(ctx)
			}
			s.syncRelayWebhooks(ctx, forceFetch)
		}

		s.remoteState.webhookSyncMu.Lock()
		if !s.remoteState.webhookDirty || ctx.Err() != nil || s.lifecycle.draining.Load() {
			s.remoteState.webhookSyncing = false
			s.remoteState.webhookDirty = false
			s.remoteState.webhookSyncMu.Unlock()
			return
		}
		s.remoteState.webhookDirty = false
		s.remoteState.webhookSyncMu.Unlock()
	}
}

func (s *Server) listActiveWebhookRoutes(ctx context.Context, devID string) (map[string]string, error) {
	secs, err := s.store.ListIngressSourceSecrets(ctx)
	if err != nil {
		return nil, err
	}
	active := make(map[string]string)
	for _, sec := range secs {
		if sec.Enabled && sec.RelayEnabled && strings.TrimSpace(sec.RelayToken) != "" {
			active[relay.WebhookRouteID(devID, sec.ID)] = relay.HashWebhookToken(sec.RelayToken)
		}
	}
	return active, nil
}

func (s *Server) reconcileAllWebhookRoutes(parentCtx context.Context) {
	mgr := s.remoteState.relay
	if mgr == nil || s.store == nil || mgr.EffectiveRelayURL() == "" {
		return
	}
	id := mgr.Identity()
	if id == nil {
		return
	}
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	ctx, cancel := context.WithTimeout(parentCtx, webhookRelayFetchTimeout)
	defer cancel()

	devID := id.DeviceID()
	activeRoutes, err := s.listActiveWebhookRoutes(ctx, devID)
	if err != nil {
		return
	}
	mgr.SetDemandWebhookRelay(len(activeRoutes) > 0)
	pendingCleanup := s.remoteState.webhookPendingCleanup.Load()
	if len(activeRoutes) == 0 && !pendingCleanup {
		return
	}

	for rid, tokenHash := range activeRoutes {
		if ctx.Err() != nil {
			return
		}
		if err := mgr.RegisterWebhookRoute(ctx, rid, tokenHash); err != nil {
			if errors.Is(err, relay.ErrWebhookUnsupported) {
				return
			}
			log.Printf("warn: reconcile register relay webhook route %s failed: %v", rid, err)
		}
	}

	remoteRoutes, err := mgr.ListWebhookRoutes(ctx)
	if err != nil {
		if errors.Is(err, relay.ErrWebhookUnsupported) && len(activeRoutes) == 0 {
			s.remoteState.webhookPendingCleanup.Store(false)
		}
		return
	}
	allCleaned := true
	for _, rid := range remoteRoutes {
		if ctx.Err() != nil {
			return
		}
		if _, ok := activeRoutes[rid]; !ok {
			if dErr := mgr.DeleteWebhookRoute(ctx, rid); dErr != nil && !errors.Is(dErr, relay.ErrWebhookUnsupported) {
				allCleaned = false
			}
		}
	}
	if pendingCleanup && allCleaned {
		s.remoteState.webhookPendingCleanup.Store(false)
	}
}

// syncRelayWebhooksOnce fetches pending encrypted webhook batches for active public sources.
func (s *Server) syncRelayWebhooksOnce(parentCtx context.Context) {
	s.syncRelayWebhooks(parentCtx, false)
}

// syncRelayWebhooks fetches pending encrypted webhook batches using bounded network
// timeouts, ingests them with the parent lifecycle context (decoupled from network timeouts
// so long-running local check scripts never abort sibling sources), and ACKs ONLY items
// that were durably persisted, deduplicated, or deterministically rejected as poison.
// When no public webhook source is locally enabled and forceFetch is false, it skips the
// network round-trip completely to avoid probing relays unnecessarily.
func (s *Server) syncRelayWebhooks(parentCtx context.Context, forceFetch bool) {
	mgr := s.remoteState.relay
	if mgr == nil || s.store == nil || s.engine == nil || mgr.EffectiveRelayURL() == "" {
		return
	}
	id := mgr.Identity()
	if id == nil {
		return
	}

	devID := id.DeviceID()
	if !forceFetch {
		active, err := s.listActiveWebhookRoutes(parentCtx, devID)
		if err != nil || len(active) == 0 {
			return
		}
	}

	fetchCtx, fetchCancel := context.WithTimeout(parentCtx, webhookRelayFetchTimeout)
	batches, err := mgr.FetchWebhookInbox(fetchCtx)
	fetchCancel()
	if err != nil {
		if !errors.Is(err, relay.ErrWebhookUnsupported) && !errors.Is(err, relay.ErrRelayDisconnected) {
			log.Printf("warn: fetch relay webhook inbox failed: %v", err)
		}
		return
	}
	if len(batches) == 0 {
		return
	}

	var ackItemIDs []string
	var ackDrops []relay.WebhookDroppedAck

	for _, rb := range batches {
		if parentCtx.Err() != nil || s.lifecycle.draining.Load() {
			break
		}
		// Resolve current source state under webhookRouteMu (never held across batch ingest
		// or check scripts) so sources created/enabled while FetchWebhookInbox was in flight
		// are never mistaken for orphan routes and deleted.
		sec, found, lErr := s.resolveOrDeleteWebhookRoute(parentCtx, mgr, devID, rb.RouteID)
		if lErr != nil {
			continue
		}
		if !found {
			for _, it := range rb.Items {
				ackItemIDs = append(ackItemIDs, it.ID)
			}
			if rb.DroppedCount > 0 {
				ackDrops = append(ackDrops, relay.WebhookDroppedAck{RouteID: rb.RouteID, Count: rb.DroppedCount})
			}
			continue
		}

		routeAckIDs, ackDrop := s.consumeRelayWebhookBatch(parentCtx, id, sec, rb)
		ackItemIDs = append(ackItemIDs, routeAckIDs...)
		if ackDrop && rb.DroppedCount > 0 {
			ackDrops = append(ackDrops, relay.WebhookDroppedAck{RouteID: rb.RouteID, Count: rb.DroppedCount})
		}
	}

	if len(ackItemIDs) > 0 || len(ackDrops) > 0 {
		ackCtx, ackCancel := context.WithTimeout(context.Background(), webhookRelayAckTimeout)
		_ = mgr.AckWebhookInbox(ackCtx, ackItemIDs, ackDrops)
		ackCancel()
	}
}

func (s *Server) resolveOrDeleteWebhookRoute(ctx context.Context, mgr *relay.Manager, devID, routeID string) (store.IngressSourceSecret, bool, error) {
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	secs, err := s.store.ListIngressSourceSecrets(ctx)
	if err != nil {
		return store.IngressSourceSecret{}, false, err
	}
	for _, sec := range secs {
		if relay.WebhookRouteID(devID, sec.ID) == routeID {
			if sec.Enabled && sec.RelayEnabled {
				return sec, true, nil
			}
			break
		}
	}
	delCtx, delCancel := context.WithTimeout(ctx, webhookRelayRouteTimeout)
	_ = mgr.DeleteWebhookRoute(delCtx, routeID)
	delCancel()
	return store.IngressSourceSecret{}, false, nil
}

func (s *Server) consumeRelayWebhookBatch(
	ctx context.Context,
	id *relay.IdentityKey,
	sec store.IngressSourceSecret,
	rb relay.WebhookInboxRoute,
) (ackIDs []string, ackDrop bool) {
	defaultMode, mErr := store.NormalizeEventMode(sec.DefaultMode)
	if mErr != nil {
		defaultMode = store.EventModeWake
	}

	parsedInputs := make([]engine.EventInput, 0, len(rb.Items))
	parsedItemIDs := make([]string, 0, len(rb.Items))

	for _, it := range rb.Items {
		pt, oErr := relay.OpenWebhookBox(id, rb.RouteID, it.Ciphertext)
		if oErr != nil {
			log.Printf("warn: decrypt relay webhook item %s failed: %v", it.ID, oErr)
			ackIDs = append(ackIDs, it.ID)
			continue
		}
		var env relay.WebhookPlainEnvelope
		if uErr := json.Unmarshal(pt, &env); uErr != nil {
			log.Printf("warn: decode relay webhook envelope %s failed: %v", it.ID, uErr)
			ackIDs = append(ackIDs, it.ID)
			continue
		}
		var rawBody []byte
		if env.BodyB64 != "" {
			var dErr error
			rawBody, dErr = base64.StdEncoding.DecodeString(env.BodyB64)
			if dErr != nil {
				log.Printf("warn: decode relay webhook body %s failed: %v", it.ID, dErr)
				ackIDs = append(ackIDs, it.ID)
				continue
			}
		}
		if strings.TrimSpace(sec.HMACSecret) != "" {
			sigHeader := headerLookupFold(env.Headers, "X-Clowder-Signature", "X-Hub-Signature-256")
			if !verifyHMACSHA256(sigHeader, sec.HMACSecret, rawBody) {
				log.Printf("warn: relay webhook %s for source %s failed HMAC verification", it.ID, sec.ID)
				ackIDs = append(ackIDs, it.ID)
				continue
			}
		}
		parsedInputs = append(parsedInputs, buildEventInputFromWebhook(sec, defaultMode, it.ID, rawBody, env.ContentType, env.Headers))
		parsedItemIDs = append(parsedItemIDs, it.ID)
	}

	if rb.DroppedCount > 0 || len(parsedInputs) > 0 {
		bRes, bErr := s.engine.IngestEventBatch(ctx, engine.EventBatchInput{
			SourceID:            sec.ID,
			SourceName:          sec.Name,
			DefaultMode:         defaultMode,
			DefaultProjectID:    sec.DefaultProjectID,
			DefaultTopicID:      sec.DefaultTopicID,
			DefaultTopicKey:     defaultWebhookTopicKey(sec),
			DefaultTargets:      sec.DefaultTargets,
			MaxWakesPerHour:     sec.MaxWakesPerHour,
			WakePattern:         sec.WakePattern,
			WakeCooldownSec:     sec.WakeCooldownSec,
			WakeCheckCmd:        sec.WakeCheckCmd,
			WakeCheckTimeoutSec: sec.WakeCheckTimeoutSec,
			WakeFallbackMode:    sec.WakeFallbackMode,
			DroppedCount:        rb.DroppedCount,
			DroppedFirstAt:      rb.DroppedFirstAt,
			DroppedLastAt:       rb.DroppedLastAt,
			MaxRetention:        relay.DefaultWebhookMaxItemsPerRoute,
			Items:               parsedInputs,
		})
		for _, idx := range bRes.AckedIndexes {
			if idx >= 0 && idx < len(parsedItemIDs) {
				ackIDs = append(ackIDs, parsedItemIDs[idx])
			}
		}
		if bRes.Persisted > 0 || bRes.SummaryMsgID != "" {
			_ = s.store.TouchIngressSourceLastEvent(context.Background(), sec.ID, time.Now().UTC())
		}
		if bErr != nil || bRes.Failed > 0 {
			log.Printf("warn: ingest relay webhook batch for %s partial failure (failed=%d, err=%v); unacked items retained", sec.ID, bRes.Failed, bErr)
		}
		ackDrop = rb.DroppedCount > 0 && bRes.SummaryOK && bRes.Failed == 0 && bErr == nil
	}
	return ackIDs, ackDrop
}

func defaultWebhookTopicKey(sec store.IngressSourceSecret) string {
	if strings.TrimSpace(sec.DefaultTopicID) != "" {
		return ""
	}
	return "webhook"
}

func headerLookupFold(headers map[string]string, keys ...string) string {
	if len(headers) == 0 {
		return ""
	}
	for _, want := range keys {
		if v, ok := headers[want]; ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		for k, v := range headers {
			if strings.EqualFold(k, want) && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
	}
	return ""
}

func formatJSONOrRawWebhookBody(trimmed []byte) string {
	var pretty bytes.Buffer
	if json.Indent(&pretty, trimmed, "", "  ") == nil {
		return "```json\n" + pretty.String() + "\n```"
	}
	if utf8.Valid(trimmed) {
		return string(trimmed)
	}
	return fmt.Sprintf("(二进制内容，共 %d 字节)", len(trimmed))
}

// parseFlexibleWebhookPayload accepts standard Clowder JSON, arbitrary third-party JSON,
// or plain text bodies without vendor-specific schema coupling.
func parseFlexibleWebhookPayload(rawBody []byte, headers map[string]string) ingestPayload {
	var p ingestPayload
	trimmed := bytes.TrimSpace(rawBody)
	switch {
	case len(trimmed) == 0:
		p.Body = "(空消息)"
	case trimmed[0] == '{' && json.Valid(trimmed):
		_ = json.Unmarshal(trimmed, &p)
		if strings.TrimSpace(p.Title) == "" && strings.TrimSpace(p.Body) == "" {
			p.Body = formatJSONOrRawWebhookBody(trimmed)
		}
	case trimmed[0] == '[' && json.Valid(trimmed):
		p.Body = formatJSONOrRawWebhookBody(trimmed)
	default:
		if utf8.Valid(trimmed) {
			p.Body = string(trimmed)
		} else {
			p.Body = fmt.Sprintf("(二进制内容，共 %d 字节)", len(trimmed))
		}
	}
	if strings.TrimSpace(p.EventType) == "" {
		p.EventType = headerLookupFold(headers, "X-Event-Type", "X-GitHub-Event", "X-Gitlab-Event")
	}
	if strings.TrimSpace(p.IdempotencyKey) == "" {
		p.IdempotencyKey = headerLookupFold(headers, "Idempotency-Key", "X-Idempotency-Key", "X-GitHub-Delivery")
	}
	if strings.TrimSpace(p.IdempotencyKey) == "" {
		p.IdempotencyKey = strings.TrimSpace(p.ExternalID)
	}
	return p
}

func buildEventInputFromWebhook(
	sec store.IngressSourceSecret,
	defaultMode store.EventMode,
	relayItemID string,
	rawBody []byte,
	contentType string,
	headers map[string]string,
) engine.EventInput {
	p := parseFlexibleWebhookPayload(rawBody, headers)
	mode := defaultMode
	if strings.TrimSpace(string(p.Mode)) != "" {
		if reqMode, err := store.NormalizeEventMode(p.Mode); err == nil && eventModePrivilege(reqMode) <= eventModePrivilege(defaultMode) {
			mode = reqMode
		}
	}
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if idemKey == "" && strings.TrimSpace(relayItemID) != "" {
		idemKey = "relay:" + strings.TrimSpace(relayItemID)
	}
	topicKey := ""
	if strings.TrimSpace(sec.DefaultTopicID) == "" {
		topicKey = strings.TrimSpace(p.TopicKey)
		if topicKey == "" {
			topicKey = defaultWebhookTopicKey(sec)
		}
	}
	return engine.EventInput{
		SourceID:            sec.ID,
		SourceName:          sec.Name,
		Local:               false,
		IdempotencyKey:      idemKey,
		EventType:           p.EventType,
		Title:               p.Title,
		Body:                p.Body,
		URL:                 p.URL,
		TopicKey:            topicKey,
		Mode:                mode,
		MaxWakesPerHour:     sec.MaxWakesPerHour,
		DefaultProjectID:    sec.DefaultProjectID,
		DefaultTopicID:      sec.DefaultTopicID,
		DefaultTargets:      sec.DefaultTargets,
		WakePattern:         sec.WakePattern,
		WakeCooldownSec:     sec.WakeCooldownSec,
		WakeCheckCmd:        sec.WakeCheckCmd,
		WakeCheckTimeoutSec: sec.WakeCheckTimeoutSec,
		WakeFallbackMode:    sec.WakeFallbackMode,
		RawBody:             rawBody,
	}
}
