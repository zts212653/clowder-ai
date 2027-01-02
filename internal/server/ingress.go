package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const maxIngressBodyBytes = 256 * 1024

func eventModePrivilege(m store.EventMode) int {
	switch m {
	case store.EventModeRecord:
		return 1
	case store.EventModeNotify:
		return 2
	case store.EventModeWake:
		return 3
	default:
		return 0
	}
}

func generateIngressToken() (token, prefix, hash string, err error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", "", "", err
	}
	token = "clw_ing_" + hex.EncodeToString(raw[:])
	prefix = token[:14] + "..."
	hash = hashIngressToken(token)
	return token, prefix, hash, nil
}

func hashIngressToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

func verifyBearerOrHeaderToken(r *http.Request, expectedHash string) bool {
	if strings.TrimSpace(expectedHash) == "" {
		return false
	}
	candidate := strings.TrimSpace(r.Header.Get("X-Clowder-Token"))
	if candidate == "" {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			candidate = strings.TrimSpace(auth[7:])
		}
	}
	if candidate == "" {
		return false
	}
	actualHash := hashIngressToken(candidate)
	return subtle.ConstantTimeCompare([]byte(actualHash), []byte(expectedHash)) == 1
}

func verifyHMACSHA256(sigHeader, secret string, body []byte) bool {
	secret = strings.TrimSpace(secret)
	sigHeader = strings.TrimSpace(sigHeader)
	if secret == "" || sigHeader == "" {
		return false
	}
	sigHex := strings.TrimSpace(strings.TrimPrefix(strings.ToLower(sigHeader), "sha256="))
	if sigHex == "" {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	expectedHex := hex.EncodeToString(mac.Sum(nil))
	return subtle.ConstantTimeCompare([]byte(sigHex), []byte(expectedHex)) == 1
}

func verifyHMACSignature(r *http.Request, secret string, body []byte) bool {
	sigHeader := strings.TrimSpace(r.Header.Get("X-Clowder-Signature"))
	if sigHeader == "" {
		sigHeader = strings.TrimSpace(r.Header.Get("X-Hub-Signature-256"))
	}
	return verifyHMACSHA256(sigHeader, secret, body)
}

func isLoopbackRequest(r *http.Request) bool {
	if relay.IsRemoteTunnel(r.Context()) {
		return false
	}
	if strings.TrimSpace(r.Header.Get("X-Forwarded-For")) != "" ||
		strings.TrimSpace(r.Header.Get("Forwarded")) != "" ||
		strings.TrimSpace(r.Header.Get("X-Real-IP")) != "" {
		return false
	}
	host := strings.TrimSpace(r.RemoteAddr)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

type ingestPayload struct {
	Source         string          `json:"source,omitempty"`
	SourceName     string          `json:"sourceName,omitempty"`
	TopicID        string          `json:"topicId,omitempty"`
	TopicKey       string          `json:"topicKey,omitempty"`
	ProjectID      string          `json:"projectId,omitempty"`
	ProjectPath    string          `json:"projectPath,omitempty"`
	EventType      string          `json:"eventType,omitempty"`
	Title          string          `json:"title,omitempty"`
	Body           string          `json:"body,omitempty"`
	URL            string          `json:"url,omitempty"`
	IdempotencyKey string          `json:"idempotencyKey,omitempty"`
	ExternalID     string          `json:"externalId,omitempty"`
	Targets        []string        `json:"targets,omitempty"`
	Mode           store.EventMode `json:"mode,omitempty"`
}

func readLimitedBody(r *http.Request, limit int64) ([]byte, bool, error) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(raw)) > limit {
		return nil, true, nil
	}
	return raw, false, nil
}

func resolveIdempotencyKey(r *http.Request, p ingestPayload) string {
	for _, h := range []string{"Idempotency-Key", "X-Idempotency-Key"} {
		if v := strings.TrimSpace(r.Header.Get(h)); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(p.IdempotencyKey); v != "" {
		return v
	}
	return strings.TrimSpace(p.ExternalID)
}

func (s *Server) handleIngestEvent(w http.ResponseWriter, r *http.Request) {
	sourceID := strings.ToLower(strings.TrimSpace(r.PathValue("sourceId")))
	src, err := s.store.GetIngressSource(r.Context(), sourceID)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, fmt.Sprintf("ingress source %q not found", sourceID))
		return
	}
	if !src.Enabled {
		writeErr(w, http.StatusForbidden, fmt.Errorf("ingress source %q is disabled", src.ID))
		return
	}

	rawBody, tooLarge, err := readLimitedBody(r, maxIngressBodyBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("read body: %w", err))
		return
	}
	if tooLarge {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("payload exceeds %d bytes", maxIngressBodyBytes))
		return
	}

	authed := verifyBearerOrHeaderToken(r, src.TokenHash) || verifyHMACSignature(r, src.HMACSecret, rawBody)
	if !authed {
		writeErr(w, http.StatusUnauthorized, errors.New("invalid or missing ingress credentials"))
		return
	}

	if allowed, retryAfter := s.ingestLimiter.Allow(src.ID); !allowed {
		secs := retryAfterSeconds(retryAfter)
		w.Header().Set("Retry-After", strconv.Itoa(secs))
		writeErr(w, http.StatusTooManyRequests, fmt.Errorf("rate limit exceeded for ingress source %q; retry after %ds", src.ID, secs))
		return
	}

	var p ingestPayload
	if err := json.Unmarshal(rawBody, &p); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid JSON payload: %w", err))
		return
	}

	defaultMode, err := store.NormalizeEventMode(src.DefaultMode)
	if err != nil {
		defaultMode = store.EventModeWake
	}
	mode := defaultMode
	if strings.TrimSpace(string(p.Mode)) != "" {
		reqMode, mErr := store.NormalizeEventMode(p.Mode)
		if mErr != nil {
			writeErr(w, http.StatusBadRequest, mErr)
			return
		}
		if eventModePrivilege(reqMode) > eventModePrivilege(defaultMode) {
			writeErr(w, http.StatusForbidden, fmt.Errorf("requested event mode %q exceeds source allowed mode %q", reqMode, defaultMode))
			return
		}
		mode = reqMode
	}

	topicKey := ""
	if strings.TrimSpace(src.DefaultTopicID) == "" {
		topicKey = p.TopicKey
	}
	res, err := s.engine.IngestEvent(r.Context(), engine.EventInput{
		SourceID:            src.ID,
		SourceName:          src.Name,
		Local:               false,
		IdempotencyKey:      resolveIdempotencyKey(r, p),
		EventType:           p.EventType,
		Title:               p.Title,
		Body:                p.Body,
		URL:                 p.URL,
		TopicKey:            topicKey,
		Mode:                mode,
		MaxWakesPerHour:     src.MaxWakesPerHour,
		DefaultProjectID:    src.DefaultProjectID,
		DefaultTopicID:      src.DefaultTopicID,
		DefaultTargets:      src.DefaultTargets,
		WakePattern:         src.WakePattern,
		WakeCooldownSec:     src.WakeCooldownSec,
		WakeCheckCmd:        src.WakeCheckCmd,
		WakeCheckTimeoutSec: src.WakeCheckTimeoutSec,
		WakeFallbackMode:    src.WakeFallbackMode,
		RawBody:             rawBody,
	})
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}

	_ = s.store.TouchIngressSourceLastEvent(r.Context(), src.ID, time.Now().UTC())
	status := http.StatusAccepted
	if res.Deduplicated {
		status = http.StatusOK
	}
	writeJSON(w, status, res)
}

func (s *Server) handleLocalEvent(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local event endpoint only accepts direct loopback requests"))
		return
	}

	rawBody, tooLarge, err := readLimitedBody(r, maxIngressBodyBytes)
	if err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("read body: %w", err))
		return
	}
	if tooLarge {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("payload exceeds %d bytes", maxIngressBodyBytes))
		return
	}

	var p ingestPayload
	if err := json.Unmarshal(rawBody, &p); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid JSON payload: %w", err))
		return
	}

	sourceID := strings.TrimSpace(p.Source)
	if sourceID == "" {
		sourceID = "local"
	}
	sourceID, err = store.NormalizeIngressSourceID(sourceID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	in := engine.EventInput{
		SourceID:       sourceID,
		SourceName:     strings.TrimSpace(p.SourceName),
		Local:          true,
		IdempotencyKey: resolveIdempotencyKey(r, p),
		EventType:      p.EventType,
		Title:          p.Title,
		Body:           p.Body,
		URL:            p.URL,
		TopicID:        p.TopicID,
		TopicKey:       p.TopicKey,
		ProjectID:      p.ProjectID,
		ProjectPath:    p.ProjectPath,
		Targets:        p.Targets,
		Mode:           p.Mode,
	}

	// If a matching configured source exists, inherit any unspecified defaults seamlessly.
	var matchedSourceID string
	if src, gErr := s.store.GetIngressSource(r.Context(), sourceID); gErr == nil {
		matchedSourceID = src.ID
		if in.SourceName == "" {
			in.SourceName = src.Name
		}
		if strings.TrimSpace(string(in.Mode)) == "" {
			in.Mode = src.DefaultMode
		}
		in.MaxWakesPerHour = src.MaxWakesPerHour
		in.DefaultProjectID = src.DefaultProjectID
		in.DefaultTopicID = src.DefaultTopicID
		in.DefaultTargets = src.DefaultTargets
		in.WakePattern = src.WakePattern
		in.WakeCooldownSec = src.WakeCooldownSec
		in.WakeCheckCmd = src.WakeCheckCmd
		in.WakeCheckTimeoutSec = src.WakeCheckTimeoutSec
		in.WakeFallbackMode = src.WakeFallbackMode
		in.RawBody = rawBody
	}

	res, err := s.engine.IngestEvent(r.Context(), in)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	if matchedSourceID != "" {
		_ = s.store.TouchIngressSourceLastEvent(r.Context(), matchedSourceID, time.Now().UTC())
	}
	status := http.StatusAccepted
	if res.Deduplicated {
		status = http.StatusOK
	}
	writeJSON(w, status, res)
}

func (s *Server) handleListIngressSources(w http.ResponseWriter, r *http.Request) {
	secs, err := s.store.ListIngressSourceSecrets(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	sources := make([]store.IngressSource, 0, len(secs))
	for _, sec := range secs {
		sources = append(sources, s.decorateIngressSource(sec))
	}
	clipIngressSourcesForRead(sources)
	relayBase := s.effectiveRelayBaseURL()
	relayConnected := false
	if s.remoteState.relay != nil {
		relayConnected = s.remoteState.relay.Status().Connected
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sources":        sources,
		"relayAvailable": relayBase != "",
		"relayConnected": relayConnected,
		"relayBaseUrl":   relayBase,
	})
}

func (s *Server) validateIngressSourceDefaults(ctx context.Context, projectID, topicID string, defaultTargets []string) (int, error) {
	if pid := strings.TrimSpace(projectID); pid != "" {
		projects, err := s.store.ListProjects(ctx)
		if err != nil {
			return http.StatusInternalServerError, err
		}
		found := false
		for _, p := range projects {
			if p.ID == pid {
				found = true
				break
			}
		}
		if !found {
			return http.StatusNotFound, fmt.Errorf("default project %q not found", pid)
		}
	}
	if tid := strings.TrimSpace(topicID); tid != "" {
		tp, err := s.store.GetTopic(ctx, tid)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return http.StatusNotFound, fmt.Errorf("default topic %q not found", tid)
			}
			return http.StatusInternalServerError, err
		}
		if store.IsProtectedIngressTopicKey(tp.ExternalKey) {
			return http.StatusBadRequest, fmt.Errorf("default topic %q is a protected internal topic and cannot be used for external events", tid)
		}
	}
	if len(defaultTargets) > 0 && s.engine != nil {
		if err := s.engine.ValidateNamedTargets(ctx, defaultTargets); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return http.StatusInternalServerError, err
			}
			return http.StatusBadRequest, err
		}
	}
	return 0, nil
}

func (s *Server) validateIngressSourceConfig(ctx context.Context, src store.IngressSource) (int, error) {
	if _, err := store.NormalizeEventMode(src.DefaultMode); err != nil {
		return http.StatusBadRequest, err
	}
	if err := store.CheckMaxRunes("name", strings.TrimSpace(src.Name), store.MaxTitleRunes); err != nil {
		return http.StatusBadRequest, err
	}
	if err := store.ValidateWakePattern(src.WakePattern); err != nil {
		return http.StatusBadRequest, err
	}
	if _, err := store.NormalizeWakeCooldownSec(src.WakeCooldownSec); err != nil {
		return http.StatusBadRequest, err
	}
	if err := store.CheckMaxBytes("wakeCheckCmd", strings.TrimSpace(src.WakeCheckCmd), store.MaxCheckCmdBytes); err != nil {
		return http.StatusBadRequest, err
	}
	if _, err := store.NormalizeWakeFallbackMode(src.WakeFallbackMode); err != nil {
		return http.StatusBadRequest, err
	}
	return s.validateIngressSourceDefaults(ctx, src.DefaultProjectID, src.DefaultTopicID, src.DefaultTargets)
}

type ingressSourcePatch struct {
	Name                *string          `json:"name,omitempty"`
	HMACSecret          *string          `json:"hmacSecret,omitempty"`
	DefaultProjectID    *string          `json:"defaultProjectId,omitempty"`
	DefaultTopicID      *string          `json:"defaultTopicId,omitempty"`
	DefaultTargets      *[]string        `json:"defaultTargets,omitempty"`
	DefaultMode         *store.EventMode `json:"defaultMode,omitempty"`
	MaxWakesPerHour     *int             `json:"maxWakesPerHour,omitempty"`
	Enabled             *bool            `json:"enabled,omitempty"`
	RelayEnabled        *bool            `json:"relayEnabled,omitempty"`
	WakePattern         *string          `json:"wakePattern,omitempty"`
	WakeCooldownSec     *int             `json:"wakeCooldownSec,omitempty"`
	WakeCheckCmd        *string          `json:"wakeCheckCmd,omitempty"`
	WakeCheckTimeoutSec *int             `json:"wakeCheckTimeoutSec,omitempty"`
	WakeFallbackMode    *store.EventMode `json:"wakeFallbackMode,omitempty"`
}

func (s *Server) applyIngressSourcePatch(ctx context.Context, cur store.IngressSourceSecret, p ingressSourcePatch) (store.IngressSourceSecret, bool, int, error) {
	next := cur
	if p.Name != nil {
		if trimmed := strings.TrimSpace(*p.Name); trimmed != "" {
			next.Name = trimmed
		}
	}
	updateHMAC := false
	if p.HMACSecret != nil {
		next.HMACSecret = strings.TrimSpace(*p.HMACSecret)
		updateHMAC = true
	}
	if p.DefaultProjectID != nil {
		next.DefaultProjectID = strings.TrimSpace(*p.DefaultProjectID)
	}
	if p.DefaultTopicID != nil {
		next.DefaultTopicID = strings.TrimSpace(*p.DefaultTopicID)
	}
	if p.DefaultTargets != nil {
		next.DefaultTargets = *p.DefaultTargets
	}
	if p.DefaultMode != nil {
		m, err := store.NormalizeEventMode(*p.DefaultMode)
		if err != nil {
			return store.IngressSourceSecret{}, false, http.StatusBadRequest, err
		}
		next.DefaultMode = m
	}
	if p.MaxWakesPerHour != nil {
		next.MaxWakesPerHour = *p.MaxWakesPerHour
	}
	if p.Enabled != nil {
		next.Enabled = *p.Enabled
	}
	if p.RelayEnabled != nil {
		next.RelayEnabled = *p.RelayEnabled
	}
	if p.WakePattern != nil {
		next.WakePattern = strings.TrimSpace(*p.WakePattern)
	}
	if p.WakeCooldownSec != nil {
		next.WakeCooldownSec = *p.WakeCooldownSec
	}
	if p.WakeCheckCmd != nil {
		next.WakeCheckCmd = strings.TrimSpace(*p.WakeCheckCmd)
	}
	if p.WakeCheckTimeoutSec != nil {
		next.WakeCheckTimeoutSec = store.NormalizeWakeCheckTimeoutSec(*p.WakeCheckTimeoutSec)
	}
	if p.WakeFallbackMode != nil {
		fb, err := store.NormalizeWakeFallbackMode(*p.WakeFallbackMode)
		if err != nil {
			return store.IngressSourceSecret{}, false, http.StatusBadRequest, err
		}
		next.WakeFallbackMode = fb
	}
	if status, err := s.validateIngressSourceConfig(ctx, next.IngressSource); err != nil {
		return store.IngressSourceSecret{}, false, status, err
	}
	return next, updateHMAC, 0, nil
}

func (s *Server) createIngressSourceWithRelay(ctx context.Context, candidate store.IngressSourceSecret) (store.IngressSource, string, int, error) {
	if status, err := s.validateIngressSourceConfig(ctx, candidate.IngressSource); err != nil {
		return store.IngressSource{}, "", status, err
	}
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	if _, gErr := s.store.GetIngressSource(ctx, candidate.ID); gErr == nil {
		return store.IngressSource{}, "", http.StatusConflict, store.ErrAlreadyExists
	}
	token, prefix, hash, err := generateIngressToken()
	if err != nil {
		return store.IngressSource{}, "", http.StatusInternalServerError, err
	}
	candidate.TokenPrefix = prefix
	candidate.TokenHash = hash
	registeredRelay := false
	if candidate.RelayEnabled {
		relayToken, tErr := relay.GenerateWebhookToken()
		if tErr != nil {
			return store.IngressSource{}, "", http.StatusInternalServerError, tErr
		}
		candidate.RelayToken = relayToken
		if candidate.Enabled {
			if err := s.syncSingleWebhookRoute(ctx, candidate); err != nil {
				st, wrapped := webhookRelaySyncStatusAndErr(err)
				return store.IngressSource{}, "", st, wrapped
			}
			registeredRelay = true
		}
	}
	created, err := s.store.CreateIngressSource(ctx, candidate)
	if err != nil {
		if registeredRelay {
			s.deleteSingleWebhookRoute(ctx, candidate.ID)
		}
		if errors.Is(err, store.ErrAlreadyExists) {
			return store.IngressSource{}, "", http.StatusConflict, err
		}
		return store.IngressSource{}, "", http.StatusInternalServerError, err
	}
	if sec, gErr := s.store.GetIngressSource(ctx, created.ID); gErr == nil {
		created = s.decorateIngressSource(sec)
	}
	s.publishIngressSourcesChanged()
	return created, token, http.StatusCreated, nil
}

func (s *Server) updateIngressSourceWithRelay(
	ctx context.Context,
	cur, next store.IngressSourceSecret,
	updateHMAC, rotateRelayToken bool,
) (store.IngressSource, int, error) {
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	if rotateRelayToken || (next.RelayEnabled && strings.TrimSpace(next.RelayToken) == "") {
		tok, tErr := relay.GenerateWebhookToken()
		if tErr != nil {
			return store.IngressSource{}, http.StatusInternalServerError, tErr
		}
		next.RelayToken = tok
		if rotateRelayToken {
			next.RelayEnabled = true
		}
	}
	wasRelayActive := cur.Enabled && cur.RelayEnabled && strings.TrimSpace(cur.RelayToken) != ""
	wantRelayActive := next.Enabled && next.RelayEnabled && strings.TrimSpace(next.RelayToken) != ""
	syncedBeforeDB := false
	if wantRelayActive && (!wasRelayActive || rotateRelayToken) {
		if err := s.syncSingleWebhookRoute(ctx, next); err != nil {
			st, wrapped := webhookRelaySyncStatusAndErr(err)
			return store.IngressSource{}, st, wrapped
		}
		syncedBeforeDB = true
	}
	rollbackRelay := func() {
		if !syncedBeforeDB {
			return
		}
		if wasRelayActive {
			_ = s.syncSingleWebhookRoute(ctx, cur)
		} else {
			s.deleteSingleWebhookRoute(ctx, next.ID)
		}
	}
	updated, err := s.store.UpdateIngressSource(ctx, next, false, updateHMAC)
	if err != nil {
		rollbackRelay()
		return store.IngressSource{}, http.StatusInternalServerError, err
	}
	if rotateRelayToken {
		if _, rErr := s.store.SetIngressRelayToken(ctx, updated.ID, next.RelayToken); rErr != nil {
			rollbackRelay()
			return store.IngressSource{}, http.StatusInternalServerError, rErr
		}
	}
	if sec, gErr := s.store.GetIngressSource(ctx, updated.ID); gErr == nil {
		if wasRelayActive && !wantRelayActive {
			_ = s.syncSingleWebhookRoute(ctx, sec)
		}
		updated = s.decorateIngressSource(sec)
	}
	s.publishIngressSourcesChanged()
	return updated, http.StatusOK, nil
}

func (s *Server) deleteIngressSourceWithRelay(ctx context.Context, id string) error {
	s.remoteState.webhookRouteMu.Lock()
	defer s.remoteState.webhookRouteMu.Unlock()

	existing, err := s.store.GetIngressSource(ctx, id)
	if err != nil {
		return err
	}
	if err := s.store.DeleteIngressSource(ctx, id); err != nil {
		return err
	}
	s.ingestLimiter.Delete(id)
	if existing.RelayEnabled || strings.TrimSpace(existing.RelayToken) != "" {
		s.deleteSingleWebhookRoute(ctx, id)
	}
	s.publishIngressSourcesChanged()
	return nil
}

func (s *Server) handleCreateIngressSource(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "事件源配置仅限人类操作，Agent 请提交审批提案（clowder ingress propose）") {
		return
	}
	var body struct {
		ID                  string          `json:"id"`
		Name                string          `json:"name"`
		HMACSecret          string          `json:"hmacSecret"`
		DefaultProjectID    string          `json:"defaultProjectId"`
		DefaultTopicID      string          `json:"defaultTopicId"`
		DefaultTargets      []string        `json:"defaultTargets"`
		DefaultMode         store.EventMode `json:"defaultMode"`
		MaxWakesPerHour     int             `json:"maxWakesPerHour"`
		Enabled             *bool           `json:"enabled"`
		RelayEnabled        bool            `json:"relayEnabled"`
		WakePattern         string          `json:"wakePattern"`
		WakeCooldownSec     int             `json:"wakeCooldownSec"`
		WakeCheckCmd        string          `json:"wakeCheckCmd"`
		WakeCheckTimeoutSec int             `json:"wakeCheckTimeoutSec"`
		WakeFallbackMode    store.EventMode `json:"wakeFallbackMode"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.WakeCheckCmd) != "" && (relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r)) {
		writePermissionDenied(w, "配置本机检查脚本仅限本机桌面端操作")
		return
	}
	id, err := store.NormalizeIngressSourceID(body.ID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var ok bool
	if body.DefaultTopicID, ok = s.resolveOptionalTopicID(r.Context(), w, body.DefaultTopicID); !ok {
		return
	}
	candidate := store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID: id, Name: body.Name, DefaultProjectID: body.DefaultProjectID, DefaultTopicID: body.DefaultTopicID,
			DefaultTargets: body.DefaultTargets, DefaultMode: body.DefaultMode, MaxWakesPerHour: body.MaxWakesPerHour,
			Enabled: body.Enabled == nil || *body.Enabled, RelayEnabled: body.RelayEnabled,
			WakePattern: strings.TrimSpace(body.WakePattern), WakeCooldownSec: body.WakeCooldownSec,
			WakeCheckCmd: strings.TrimSpace(body.WakeCheckCmd), WakeCheckTimeoutSec: store.NormalizeWakeCheckTimeoutSec(body.WakeCheckTimeoutSec),
			WakeFallbackMode: body.WakeFallbackMode,
		},
		HMACSecret: strings.TrimSpace(body.HMACSecret),
	}
	created, token, status, err := s.createIngressSourceWithRelay(r.Context(), candidate)
	if err != nil {
		writeIngressMutationErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"source": created, "token": token})
}

func (s *Server) handleUpdateIngressSource(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "事件源配置仅限人类操作，Agent 请提交审批提案（clowder ingress propose）") {
		return
	}
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	existing, err := s.store.GetIngressSource(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	var body ingressSourcePatch
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.WakeCheckCmd != nil && strings.TrimSpace(*body.WakeCheckCmd) != strings.TrimSpace(existing.WakeCheckCmd) && strings.TrimSpace(*body.WakeCheckCmd) != "" {
		if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) {
			writePermissionDenied(w, "新增或修改本机检查脚本仅限本机桌面端操作")
			return
		}
	}
	if body.DefaultTopicID != nil {
		resolved, ok := s.resolveOptionalTopicID(r.Context(), w, *body.DefaultTopicID)
		if !ok {
			return
		}
		body.DefaultTopicID = &resolved
	}
	next, updateHMAC, status, err := s.applyIngressSourcePatch(r.Context(), existing, body)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	updated, status, err := s.updateIngressSourceWithRelay(r.Context(), existing, next, updateHMAC, false)
	if err != nil {
		writeIngressMutationErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"source": updated})
}

func (s *Server) handleRotateIngressSourceToken(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "轮换事件源凭证仅限人类操作") {
		return
	}
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	existing, err := s.store.GetIngressSource(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	token, prefix, hash, err := generateIngressToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	existing.TokenPrefix = prefix
	existing.TokenHash = hash
	updated, err := s.store.UpdateIngressSource(r.Context(), existing, true, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if sec, gErr := s.store.GetIngressSource(r.Context(), updated.ID); gErr == nil {
		updated = s.decorateIngressSource(sec)
	}
	s.publishIngressSourcesChanged()
	writeJSON(w, http.StatusOK, map[string]any{"source": updated, "token": token})
}

func (s *Server) handleRotateIngressRelayToken(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "重置公网 Webhook 地址仅限人类操作，Agent 请提交审批提案") {
		return
	}
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	existing, err := s.store.GetIngressSource(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	updated, status, err := s.updateIngressSourceWithRelay(r.Context(), existing, existing, false, true)
	if err != nil {
		writeIngressMutationErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"source": updated})
}

func (s *Server) handleDeleteIngressSource(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "删除事件源仅限人类操作，Agent 请提交审批提案（clowder ingress propose --delete）") {
		return
	}
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	if err := s.deleteIngressSourceWithRelay(r.Context(), id); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}
