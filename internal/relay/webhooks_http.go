package relay

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	webhookMinTokenLen      = 16
	webhookMaxTokenLen      = 256
	webhookMaxHeaderValLen  = 512
	webhookMaxForwardedHdrs = 24
)

var webhookForwardedHeaderNames = []string{
	"Content-Type",
	"X-Clowder-Signature",
	"X-Hub-Signature-256",
	"X-Hub-Signature",
	"X-GitHub-Event",
	"X-GitHub-Delivery",
	"X-Gitlab-Event",
	"Idempotency-Key",
	"X-Idempotency-Key",
	"X-Event-Type",
	"X-Request-Id",
	"User-Agent",
}

// WebhookOptions configures public webhook retention and rate limits (primarily for tests/tuning).
type WebhookOptions struct {
	MaxItemsPerRoute   int
	MaxRoutesPerDevice int
	MaxBodyBytes       int64
	ItemTTL            time.Duration
	IngestPerIPMin     int64
	IngestPerTokenMin  int64
}

// SetWebhookOptions updates public webhook retention and rate-limit bounds on the hub.
func (h *Hub) SetWebhookOptions(opt WebhookOptions) {
	if h.webhooks != nil {
		h.webhooks.mu.Lock()
		if opt.MaxItemsPerRoute > 0 {
			h.webhooks.maxItemsPerRoute = opt.MaxItemsPerRoute
		}
		if opt.MaxRoutesPerDevice > 0 {
			h.webhooks.maxRoutesPerDev = opt.MaxRoutesPerDevice
		}
		if opt.MaxBodyBytes > 0 {
			h.webhooks.maxBodyBytes = opt.MaxBodyBytes
		}
		if opt.ItemTTL > 0 {
			h.webhooks.itemTTL = opt.ItemTTL
		}
		h.webhooks.mu.Unlock()
	}
	h.mu.Lock()
	if opt.IngestPerIPMin > 0 {
		h.webhookIPLimit = newRateCounterLimiter(opt.IngestPerIPMin, time.Minute)
	}
	if opt.IngestPerTokenMin > 0 {
		h.webhookTokenLimit = newRateCounterLimiter(opt.IngestPerTokenMin, time.Minute)
	}
	h.mu.Unlock()
}

func (h *Hub) registerWebhookRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /wh/{token}", h.handlePublicWebhookPost)
	mux.HandleFunc("PUT /relay/webhooks/routes/{routeId}", h.handleWebhookRouteUpsert)
	mux.HandleFunc("DELETE /relay/webhooks/routes/{routeId}", h.handleWebhookRouteDelete)
	mux.HandleFunc("GET /relay/webhooks/routes", h.handleWebhookRouteList)
	mux.HandleFunc("GET /relay/webhooks/inbox", h.handleWebhookInboxFetch)
	mux.HandleFunc("POST /relay/webhooks/ack", h.handleWebhookInboxAck)
}

func extractWebhookHeaders(h http.Header) map[string]string {
	out := make(map[string]string)
	for _, name := range webhookForwardedHeaderNames {
		if len(out) >= webhookMaxForwardedHdrs {
			break
		}
		v := strings.TrimSpace(h.Get(name))
		if v == "" {
			continue
		}
		if len(v) > webhookMaxHeaderValLen {
			v = v[:webhookMaxHeaderValLen]
		}
		out[name] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (h *Hub) handlePublicWebhookPost(w http.ResponseWriter, r *http.Request) {
	now := time.Now().UTC()
	ip := extractClientIP(r)
	if !h.webhookIPLimit.allow(ip, now) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	token := strings.TrimSpace(r.PathValue("token"))
	if len(token) < webhookMinTokenLen || len(token) > webhookMaxTokenLen {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	tokenHash := HashWebhookToken(token)
	deviceID, routeID, signPub, found, err := h.webhooks.LookupRouteByTokenHash(r.Context(), tokenHash)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !found {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if !h.webhookTokenLimit.allow(tokenHash, now) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	h.webhooks.mu.Lock()
	maxBody := h.webhooks.maxBodyBytes
	h.webhooks.mu.Unlock()
	if maxBody <= 0 {
		maxBody = DefaultWebhookMaxBodyBytes
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil {
		http.Error(w, "read body failed", http.StatusBadRequest)
		return
	}
	if int64(len(rawBody)) > maxBody {
		http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		return
	}

	pubRaw, err := DecodeB64U(signPub)
	if err != nil || len(pubRaw) != 65 || KeyIDFromPublicBytes(pubRaw) != deviceID {
		http.Error(w, "route key invalid", http.StatusInternalServerError)
		return
	}

	plain := WebhookPlainEnvelope{
		Version:     webhookEnvelopeVersion,
		RouteID:     routeID,
		ReceivedAt:  now.Format(time.RFC3339),
		ContentType: strings.TrimSpace(r.Header.Get("Content-Type")),
		Headers:     extractWebhookHeaders(r.Header),
	}
	if len(rawBody) > 0 {
		plain.BodyB64 = base64.StdEncoding.EncodeToString(rawBody)
	}
	plainJSON, err := json.Marshal(plain)
	if err != nil {
		http.Error(w, "encode envelope failed", http.StatusInternalServerError)
		return
	}
	sealed, err := SealWebhookForDevice(deviceID, routeID, pubRaw, plainJSON)
	if err != nil {
		http.Error(w, "encrypt payload failed", http.StatusInternalServerError)
		return
	}
	if _, err := h.webhooks.EnqueueSealed(r.Context(), tokenHash, deviceID, routeID, sealed, now); err != nil {
		if errors.Is(err, ErrWebhookRouteNotFound) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		http.Error(w, "enqueue failed", http.StatusInternalServerError)
		return
	}

	// Best-effort lightweight wake signal if the daemon is currently connected.
	// Always respond identically (202) regardless of device online state.
	h.mu.RLock()
	target := h.daemons[deviceID]
	h.mu.RUnlock()
	if target != nil {
		_ = target.enqueue(Envelope{Op: "webhook_notify", DeviceID: deviceID})
	}
	writeRoomJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
}

func (h *Hub) handleWebhookRouteUpsert(w http.ResponseWriter, r *http.Request) {
	devID, signPub, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	routeID := strings.TrimSpace(r.PathValue("routeId"))
	var req struct {
		TokenHash string `json:"tokenHash"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := h.webhooks.UpsertRoute(r.Context(), devID, routeID, req.TokenHash, signPub); err != nil {
		switch {
		case errors.Is(err, ErrWebhookRouteLimit):
			http.Error(w, err.Error(), http.StatusTooManyRequests)
		case errors.Is(err, ErrWebhookTokenConflict):
			http.Error(w, err.Error(), http.StatusConflict)
		default:
			http.Error(w, err.Error(), http.StatusBadRequest)
		}
		return
	}
	if h.mailbox != nil {
		_ = h.mailbox.UpsertPeerKeyWithProto(r.Context(), devID, signPub, requestProtoVersion(r))
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true, "routeId": routeID})
}

func (h *Hub) handleWebhookRouteDelete(w http.ResponseWriter, r *http.Request) {
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	routeID := strings.TrimSpace(r.PathValue("routeId"))
	if err := h.webhooks.DeleteRoute(r.Context(), devID, routeID); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleWebhookRouteList(w http.ResponseWriter, r *http.Request) {
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	routes, err := h.webhooks.ListRoutes(r.Context(), devID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if routes == nil {
		routes = []string{}
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"routes": routes})
}

// WebhookInboxPage holds one byte-bounded slice of encrypted webhook items ordered by (routeId, seq).
type WebhookInboxPage struct {
	Routes    []WebhookInboxRoute `json:"routes"`
	HasMore   bool                `json:"hasMore,omitempty"`
	NextRoute string              `json:"nextRoute,omitempty"`
	NextSeq   int64               `json:"nextSeq,omitempty"`
}

// sliceWebhookInboxPage extracts a byte-bounded deterministic page ordered by (routeId, seq).
// At least one item is always emitted when available so a single maximum-size 64 KiB payload
// can never wedge pagination.
func sliceWebhookInboxPage(all []WebhookInboxRoute, afterRoute string, afterSeq int64, maxBytes int) WebhookInboxPage {
	if maxBytes <= 0 {
		maxBytes = DefaultWebhookInboxPageBytes
	}
	page := WebhookInboxPage{Routes: []WebhookInboxRoute{}}
	usedBytes := 0
	emittedItems := 0
	lastRoute := ""
	var lastSeq int64

	for rIdx, rb := range all {
		if afterRoute != "" {
			if rb.RouteID < afterRoute || (rb.RouteID == afterRoute && len(rb.Items) == 0) {
				continue
			}
		}
		var filtered []WebhookInboxItem
		for _, it := range rb.Items {
			if afterRoute != "" && rb.RouteID == afterRoute && it.Seq <= afterSeq {
				continue
			}
			filtered = append(filtered, it)
		}
		if len(filtered) == 0 {
			if rb.DroppedCount > 0 && rb.RouteID != afterRoute {
				page.Routes = append(page.Routes, WebhookInboxRoute{
					RouteID:        rb.RouteID,
					DroppedCount:   rb.DroppedCount,
					DroppedFirstAt: rb.DroppedFirstAt,
					DroppedLastAt:  rb.DroppedLastAt,
					Items:          []WebhookInboxItem{},
				})
				usedBytes += 128
			}
			continue
		}

		outRoute := WebhookInboxRoute{
			RouteID:        rb.RouteID,
			DroppedCount:   rb.DroppedCount,
			DroppedFirstAt: rb.DroppedFirstAt,
			DroppedLastAt:  rb.DroppedLastAt,
			Items:          make([]WebhookInboxItem, 0, len(filtered)),
		}
		for iIdx, it := range filtered {
			itemEst := len(it.Ciphertext) + 160
			if emittedItems > 0 && usedBytes+itemEst > maxBytes {
				if len(outRoute.Items) > 0 {
					page.Routes = append(page.Routes, outRoute)
				}
				page.HasMore = true
				page.NextRoute = lastRoute
				page.NextSeq = lastSeq
				return page
			}
			outRoute.Items = append(outRoute.Items, it)
			usedBytes += itemEst
			emittedItems++
			lastRoute = rb.RouteID
			lastSeq = it.Seq

			hasRemaining := iIdx+1 < len(filtered) || hasRemainingWebhookRoutes(all[rIdx+1:])
			if hasRemaining && usedBytes >= maxBytes {
				page.Routes = append(page.Routes, outRoute)
				page.HasMore = true
				page.NextRoute = lastRoute
				page.NextSeq = lastSeq
				return page
			}
		}
		if len(outRoute.Items) > 0 {
			page.Routes = append(page.Routes, outRoute)
		}
	}
	return page
}

func hasRemainingWebhookRoutes(rest []WebhookInboxRoute) bool {
	for _, r := range rest {
		if len(r.Items) > 0 || r.DroppedCount > 0 {
			return true
		}
	}
	return false
}

func (h *Hub) handleWebhookInboxFetch(w http.ResponseWriter, r *http.Request) {
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	afterRoute := strings.TrimSpace(r.URL.Query().Get("afterRoute"))
	var afterSeq int64
	if rawSeq := strings.TrimSpace(r.URL.Query().Get("afterSeq")); rawSeq != "" {
		v, err := strconv.ParseInt(rawSeq, 10, 64)
		if err != nil || v < 0 {
			http.Error(w, "invalid afterSeq", http.StatusBadRequest)
			return
		}
		afterSeq = v
	}
	all, err := h.webhooks.FetchInbox(r.Context(), devID, time.Now().UTC())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeRoomJSON(w, http.StatusOK, sliceWebhookInboxPage(all, afterRoute, afterSeq, DefaultWebhookInboxPageBytes))
}

func (h *Hub) handleWebhookInboxAck(w http.ResponseWriter, r *http.Request) {
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	var req struct {
		ItemIDs     []string            `json:"itemIds"`
		DroppedAcks []WebhookDroppedAck `json:"droppedAcks"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := h.webhooks.Ack(r.Context(), devID, req.ItemIDs, req.DroppedAcks); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// isLegacyRelaySPAFallback reports whether a 200 HTML response came from an older
// Clowder relay's embedded WebApp SPA fallback rather than a third-party proxy or
// captive portal interception page.
func isLegacyRelaySPAFallback(status int, body string) bool {
	if status != http.StatusOK || body == "" {
		return false
	}
	lower := strings.ToLower(body)
	return strings.Contains(lower, `<div id="root"`) &&
		(strings.Contains(lower, "clowder") || strings.Contains(lower, "/site.webmanifest"))
}

func mapWebhookStatusErr(status int, body string, err error) error {
	if errors.Is(err, ErrRelayInvalidResponse) {
		if isLegacyRelaySPAFallback(status, body) {
			return ErrWebhookUnsupported
		}
		return err
	}
	switch status {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return ErrWebhookUnsupported
	case http.StatusTooManyRequests:
		return ErrWebhookRouteLimit
	case http.StatusConflict:
		return ErrWebhookTokenConflict
	default:
		return err
	}
}

// RegisterWebhookRouteAt idempotently registers or rotates a public webhook route on a specific relay URL.
func (m *Manager) RegisterWebhookRouteAt(ctx context.Context, baseURL, authToken, routeID, tokenHash string) error {
	routeID = strings.TrimSpace(routeID)
	status, body, err := m.doSignedRelayJSONAt(ctx, baseURL, authToken, http.MethodPut, "/relay/webhooks/routes/"+url.PathEscape(routeID), map[string]any{
		"tokenHash": strings.ToLower(strings.TrimSpace(tokenHash)),
	}, nil)
	if err != nil {
		return mapWebhookStatusErr(status, body, err)
	}
	return nil
}

// RegisterWebhookRoute idempotently registers or rotates a public webhook route token hash on the active relay.
func (m *Manager) RegisterWebhookRoute(ctx context.Context, routeID, tokenHash string) error {
	return m.RegisterWebhookRouteAt(ctx, m.EffectiveRelayURL(), m.RelayAuthToken(), routeID, tokenHash)
}

// DeleteWebhookRouteAt removes a public webhook route and purges its buffered ciphertexts on a specific relay URL.
func (m *Manager) DeleteWebhookRouteAt(ctx context.Context, baseURL, authToken, routeID string) error {
	routeID = strings.TrimSpace(routeID)
	status, body, err := m.doSignedRelayJSONAt(ctx, baseURL, authToken, http.MethodDelete, "/relay/webhooks/routes/"+url.PathEscape(routeID), nil, nil)
	if err != nil {
		return mapWebhookStatusErr(status, body, err)
	}
	return nil
}

// DeleteWebhookRoute removes a public webhook route and purges its buffered ciphertexts on the active relay.
func (m *Manager) DeleteWebhookRoute(ctx context.Context, routeID string) error {
	return m.DeleteWebhookRouteAt(ctx, m.EffectiveRelayURL(), m.RelayAuthToken(), routeID)
}

// ListWebhookRoutes returns all route IDs registered for this device on the relay.
func (m *Manager) ListWebhookRoutes(ctx context.Context) ([]string, error) {
	var resp struct {
		Routes []string `json:"routes"`
	}
	status, body, err := m.doSignedRelayJSON(ctx, http.MethodGet, "/relay/webhooks/routes", nil, &resp)
	if err != nil {
		return nil, mapWebhookStatusErr(status, body, err)
	}
	return resp.Routes, nil
}

// DeleteAllWebhookRoutesAt removes all routes registered for this device on a specific
// relay endpoint (used to cleanly revoke routes on an old relay when switching relay URLs).
func (m *Manager) DeleteAllWebhookRoutesAt(ctx context.Context, baseURL, authToken string) error {
	if NormalizeRelayHTTPBase(baseURL) == "" {
		return nil
	}
	var resp struct {
		Routes []string `json:"routes"`
	}
	status, body, err := m.doSignedRelayJSONAt(ctx, baseURL, authToken, http.MethodGet, "/relay/webhooks/routes", nil, &resp)
	if err != nil {
		mapped := mapWebhookStatusErr(status, body, err)
		if errors.Is(mapped, ErrWebhookUnsupported) {
			return nil
		}
		return mapped
	}
	var firstErr error
	for _, rid := range resp.Routes {
		rid = strings.TrimSpace(rid)
		if rid == "" {
			continue
		}
		dStatus, dBody, dErr := m.doSignedRelayJSONAt(ctx, baseURL, authToken, http.MethodDelete, "/relay/webhooks/routes/"+url.PathEscape(rid), nil, nil)
		if dErr != nil {
			mapped := mapWebhookStatusErr(dStatus, dBody, dErr)
			if !errors.Is(mapped, ErrWebhookUnsupported) && firstErr == nil {
				firstErr = mapped
			}
		}
	}
	return firstErr
}

// FetchWebhookInboxPage fetches a single byte-bounded page of encrypted webhook items.
func (m *Manager) FetchWebhookInboxPage(ctx context.Context, afterRoute string, afterSeq int64) (WebhookInboxPage, error) {
	reqPath := "/relay/webhooks/inbox"
	if afterRoute = strings.TrimSpace(afterRoute); afterRoute != "" {
		q := url.Values{}
		q.Set("afterRoute", afterRoute)
		if afterSeq > 0 {
			q.Set("afterSeq", strconv.FormatInt(afterSeq, 10))
		}
		reqPath += "?" + q.Encode()
	}
	var page WebhookInboxPage
	status, body, err := m.doSignedRelayJSON(ctx, http.MethodGet, reqPath, nil, &page)
	if err != nil {
		return WebhookInboxPage{}, mapWebhookStatusErr(status, body, err)
	}
	return page, nil
}

// FetchWebhookInbox fetches all pending encrypted webhook batches across byte-bounded pages
// and merges split route segments while preserving per-route overflow summaries.
func (m *Manager) FetchWebhookInbox(ctx context.Context) ([]WebhookInboxRoute, error) {
	byRoute := make(map[string]*WebhookInboxRoute)
	order := make([]string, 0)
	seenItem := make(map[string]struct{})

	afterRoute := ""
	var afterSeq int64
	for pageNum := 0; pageNum < webhookInboxMaxPages; pageNum++ {
		page, err := m.FetchWebhookInboxPage(ctx, afterRoute, afterSeq)
		if err != nil {
			return nil, err
		}
		for _, rb := range page.Routes {
			dst, exists := byRoute[rb.RouteID]
			if !exists {
				cp := WebhookInboxRoute{
					RouteID:        rb.RouteID,
					DroppedCount:   rb.DroppedCount,
					DroppedFirstAt: rb.DroppedFirstAt,
					DroppedLastAt:  rb.DroppedLastAt,
					Items:          make([]WebhookInboxItem, 0, len(rb.Items)),
				}
				byRoute[rb.RouteID] = &cp
				order = append(order, rb.RouteID)
				dst = &cp
			} else if rb.DroppedCount > dst.DroppedCount {
				dst.DroppedCount = rb.DroppedCount
				if dst.DroppedFirstAt == "" {
					dst.DroppedFirstAt = rb.DroppedFirstAt
				}
				if rb.DroppedLastAt != "" {
					dst.DroppedLastAt = rb.DroppedLastAt
				}
			}
			for _, it := range rb.Items {
				if _, dup := seenItem[it.ID]; dup {
					continue
				}
				seenItem[it.ID] = struct{}{}
				dst.Items = append(dst.Items, it)
			}
		}
		if !page.HasMore {
			break
		}
		if page.NextRoute == "" || (page.NextRoute == afterRoute && page.NextSeq <= afterSeq) {
			return nil, fmt.Errorf("webhook inbox pagination stalled at (%q, %d)", page.NextRoute, page.NextSeq)
		}
		afterRoute = page.NextRoute
		afterSeq = page.NextSeq
	}

	out := make([]WebhookInboxRoute, 0, len(order))
	for _, rid := range order {
		if rb := byRoute[rid]; rb != nil {
			out = append(out, *rb)
		}
	}
	return out, nil
}

// AckWebhookInbox deletes consumed ciphertexts and decrements acknowledged drop counters on the relay.
func (m *Manager) AckWebhookInbox(ctx context.Context, itemIDs []string, droppedAcks []WebhookDroppedAck) error {
	if len(itemIDs) == 0 && len(droppedAcks) == 0 {
		return nil
	}
	status, body, err := m.doSignedRelayJSON(ctx, http.MethodPost, "/relay/webhooks/ack", map[string]any{
		"itemIds":     itemIDs,
		"droppedAcks": droppedAcks,
	}, nil)
	if err != nil {
		return mapWebhookStatusErr(status, body, err)
	}
	return nil
}
