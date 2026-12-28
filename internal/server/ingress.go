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

// validateReplyCommand guards the optional reply-forward argv: bounded length, no empty
// tokens, and an empty list is allowed (disables forwarding).
func validateReplyCommand(raw []string) error {
	if len(raw) == 0 {
		return nil
	}
	if len(raw) > store.MaxReplyCommandArgs {
		return fmt.Errorf("replyCommand accepts at most %d arguments", store.MaxReplyCommandArgs)
	}
	seen := 0
	for _, tok := range raw {
		if strings.TrimSpace(tok) == "" {
			continue
		}
		seen++
		if err := store.CheckMaxRunes("replyCommand", tok, store.MaxPromptRunes); err != nil {
			return err
		}
	}
	if seen == 1 {
		return errors.New("replyCommand needs an executable plus at least one argument (reply JSON goes to stdin)")
	}
	return nil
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

func verifyHMACSignature(r *http.Request, secret string, body []byte) bool {
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return false
	}
	sigHeader := strings.TrimSpace(r.Header.Get("X-Clowder-Signature"))
	if sigHeader == "" {
		sigHeader = strings.TrimSpace(r.Header.Get("X-Hub-Signature-256"))
	}
	if sigHeader == "" {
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

	res, err := s.engine.IngestEvent(r.Context(), engine.EventInput{
		SourceID:         src.ID,
		SourceName:       src.Name,
		Local:            false,
		IdempotencyKey:   resolveIdempotencyKey(r, p),
		EventType:        p.EventType,
		Title:            p.Title,
		Body:             p.Body,
		URL:              p.URL,
		TopicID:          p.TopicID,
		TopicKey:         p.TopicKey,
		ProjectID:        p.ProjectID,
		ProjectPath:      p.ProjectPath,
		Targets:          p.Targets,
		Mode:             mode,
		MaxWakesPerHour:  src.MaxWakesPerHour,
		DefaultProjectID: src.DefaultProjectID,
		DefaultTopicID:   src.DefaultTopicID,
		DefaultTargets:   src.DefaultTargets,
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
	sources, err := s.store.ListIngressSources(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	clipIngressSourcesForRead(sources)
	writeJSON(w, http.StatusOK, map[string]any{"sources": sources})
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
		if _, err := s.store.GetTopic(ctx, tid); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return http.StatusNotFound, fmt.Errorf("default topic %q not found", tid)
			}
			return http.StatusInternalServerError, err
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

func (s *Server) handleCreateIngressSource(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID               string          `json:"id"`
		Name             string          `json:"name"`
		HMACSecret       string          `json:"hmacSecret"`
		DefaultProjectID string          `json:"defaultProjectId"`
		DefaultTopicID   string          `json:"defaultTopicId"`
		DefaultTargets   []string        `json:"defaultTargets"`
		DefaultMode      store.EventMode `json:"defaultMode"`
		MaxWakesPerHour  int             `json:"maxWakesPerHour"`
		ReplyCommand     []string        `json:"replyCommand"`
		Enabled          *bool           `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if _, err := store.NormalizeIngressSourceID(body.ID); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if _, err := store.NormalizeEventMode(body.DefaultMode); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := store.CheckMaxRunes("name", strings.TrimSpace(body.Name), store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if status, err := s.validateIngressSourceDefaults(r.Context(), body.DefaultProjectID, body.DefaultTopicID, body.DefaultTargets); err != nil {
		writeErr(w, status, err)
		return
	}
	if len(body.ReplyCommand) > 0 && !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("replyCommand requires a direct loopback request"))
		return
	}
	if err := validateReplyCommand(body.ReplyCommand); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	token, prefix, hash, err := generateIngressToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	created, err := s.store.CreateIngressSource(r.Context(), store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID:               body.ID,
			Name:             body.Name,
			TokenPrefix:      prefix,
			DefaultProjectID: body.DefaultProjectID,
			DefaultTopicID:   body.DefaultTopicID,
			DefaultTargets:   body.DefaultTargets,
			DefaultMode:      body.DefaultMode,
			MaxWakesPerHour:  body.MaxWakesPerHour,
			ReplyCommand:     body.ReplyCommand,
			Enabled:          enabled,
		},
		TokenHash:  hash,
		HMACSecret: strings.TrimSpace(body.HMACSecret),
	})
	if err != nil {
		if errors.Is(err, store.ErrAlreadyExists) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"source": created,
		"token":  token,
	})
}

func (s *Server) handleUpdateIngressSource(w http.ResponseWriter, r *http.Request) {
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	existing, err := s.store.GetIngressSource(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	var body struct {
		Name             *string          `json:"name"`
		HMACSecret       *string          `json:"hmacSecret"`
		DefaultProjectID *string          `json:"defaultProjectId"`
		DefaultTopicID   *string          `json:"defaultTopicId"`
		DefaultTargets   *[]string        `json:"defaultTargets"`
		DefaultMode      *store.EventMode `json:"defaultMode"`
		MaxWakesPerHour  *int             `json:"maxWakesPerHour"`
		ReplyCommand     *[]string        `json:"replyCommand"`
		Enabled          *bool            `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	next := existing
	if body.Name != nil {
		next.Name = *body.Name
	}
	updateHMAC := false
	if body.HMACSecret != nil {
		next.HMACSecret = strings.TrimSpace(*body.HMACSecret)
		updateHMAC = true
	}
	if body.DefaultProjectID != nil {
		next.DefaultProjectID = *body.DefaultProjectID
	}
	if body.DefaultTopicID != nil {
		next.DefaultTopicID = *body.DefaultTopicID
	}
	if body.DefaultTargets != nil {
		next.DefaultTargets = *body.DefaultTargets
	}
	if body.DefaultMode != nil {
		next.DefaultMode = *body.DefaultMode
	}
	if body.MaxWakesPerHour != nil {
		next.MaxWakesPerHour = *body.MaxWakesPerHour
	}
	if body.Enabled != nil {
		next.Enabled = *body.Enabled
	}
	if body.ReplyCommand != nil {
		if !isLoopbackRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("replyCommand requires a direct loopback request"))
			return
		}
		next.ReplyCommand = *body.ReplyCommand
	}

	if _, err := store.NormalizeEventMode(next.DefaultMode); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := store.CheckMaxRunes("name", strings.TrimSpace(next.Name), store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if status, err := s.validateIngressSourceDefaults(r.Context(), next.DefaultProjectID, next.DefaultTopicID, next.DefaultTargets); err != nil {
		writeErr(w, status, err)
		return
	}
	if err := validateReplyCommand(next.ReplyCommand); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	updated, err := s.store.UpdateIngressSource(r.Context(), next, false, updateHMAC)
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"source": updated})
}

func (s *Server) handleRotateIngressSourceToken(w http.ResponseWriter, r *http.Request) {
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
	writeJSON(w, http.StatusOK, map[string]any{
		"source": updated,
		"token":  token,
	})
}

func (s *Server) handleDeleteIngressSource(w http.ResponseWriter, r *http.Request) {
	id := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	if err := s.store.DeleteIngressSource(r.Context(), id); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	s.ingestLimiter.Delete(id)
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}
