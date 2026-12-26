package relay

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed telemetry_dashboard.html
var telemetryDashboardHTML []byte

const (
	telemetryRateWindow       = time.Minute
	telemetryRateMaxPerIP     = 20
	telemetryAuthRateWindow   = time.Minute
	telemetryAuthRateMaxPerIP = 10
	telemetryCookieName       = "clowder_telemetry_session"
	telemetryCookieTTL        = 30 * 24 * time.Hour
	telemetryDefaultLimit     = 200
)

// EnableTelemetry opens and attaches the anonymous usage telemetry store onto this hub.
func (h *Hub) EnableTelemetry(dir string) error {
	ts, err := OpenTelemetryStore(dir)
	if err != nil {
		return err
	}
	h.mu.Lock()
	old := h.telemetry
	h.telemetry = ts
	h.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	return nil
}

// SetTelemetryAdminToken configures the optional admin token that enables the
// /relay/telemetry web dashboard and read-only aggregation endpoints.
// When unset (empty), all dashboard routes return 404.
func (h *Hub) SetTelemetryAdminToken(token string) {
	h.mu.Lock()
	h.telemetryAdminToken = strings.TrimSpace(token)
	h.mu.Unlock()
}

func (h *Hub) closeTelemetry() {
	h.mu.Lock()
	ts := h.telemetry
	h.telemetry = nil
	h.mu.Unlock()
	if ts != nil {
		_ = ts.Close()
	}
}

func (h *Hub) registerTelemetryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /relay/telemetry", h.handleTelemetryIngest)
	mux.HandleFunc("GET /relay/telemetry", h.handleTelemetryDashboardPage)
	mux.HandleFunc("GET /relay/telemetry/", h.handleTelemetryDashboardPage)
	mux.HandleFunc("POST /relay/telemetry/api/auth", h.handleTelemetryAuth)
	mux.HandleFunc("POST /relay/telemetry/api/logout", h.handleTelemetryLogout)
	mux.HandleFunc("GET /relay/telemetry/api/summary", h.handleTelemetrySummary)
	mux.HandleFunc("POST /relay/telemetry/api/prune-test", h.handleTelemetryPruneTest)
}

func (h *Hub) telemetryDashboardDeps() (*TelemetryStore, string) {
	h.mu.RLock()
	ts := h.telemetry
	tok := h.telemetryAdminToken
	h.mu.RUnlock()
	return ts, tok
}

func setTelemetrySecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func telemetryTokenEqual(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ha := sha256.Sum256([]byte(a))
	hb := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ha[:], hb[:]) == 1
}

func telemetryCookieMAC(adminToken, expStr string) string {
	key := sha256.Sum256([]byte("clowder-telemetry-cookie:" + adminToken))
	mac := hmac.New(sha256.New, key[:])
	_, _ = mac.Write([]byte(expStr))
	return hex.EncodeToString(mac.Sum(nil))
}

func makeTelemetrySessionCookieValue(adminToken string, now time.Time) string {
	expStr := strconv.FormatInt(now.Add(telemetryCookieTTL).Unix(), 10)
	return expStr + "." + telemetryCookieMAC(adminToken, expStr)
}

func verifyTelemetrySessionCookie(adminToken, raw string, now time.Time) bool {
	if adminToken == "" || raw == "" {
		return false
	}
	expStr, gotMAC, ok := strings.Cut(strings.TrimSpace(raw), ".")
	if !ok || expStr == "" || gotMAC == "" {
		return false
	}
	expUnix, err := strconv.ParseInt(expStr, 10, 64)
	if err != nil || expUnix <= now.Unix() {
		return false
	}
	wantMAC := telemetryCookieMAC(adminToken, expStr)
	return subtle.ConstantTimeCompare([]byte(gotMAC), []byte(wantMAC)) == 1
}

func isRequestHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https")
}

func (h *Hub) isTelemetryAdminAuthorized(r *http.Request, adminToken string, now time.Time) bool {
	if adminToken == "" {
		return false
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ") {
		if telemetryTokenEqual(strings.TrimSpace(auth[7:]), adminToken) {
			return true
		}
	}
	if c, err := r.Cookie(telemetryCookieName); err == nil && verifyTelemetrySessionCookie(adminToken, c.Value, now) {
		return true
	}
	return false
}

func (h *Hub) handleTelemetryDashboardPage(w http.ResponseWriter, r *http.Request) {
	ts, tok := h.telemetryDashboardDeps()
	if ts == nil || tok == "" {
		http.NotFound(w, r)
		return
	}
	setTelemetrySecurityHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(telemetryDashboardHTML)
}

func (h *Hub) handleTelemetryAuth(w http.ResponseWriter, r *http.Request) {
	ts, tok := h.telemetryDashboardDeps()
	if ts == nil || tok == "" {
		http.NotFound(w, r)
		return
	}
	setTelemetrySecurityHeaders(w)
	if h.telemetryAuthLimit != nil && !h.telemetryAuthLimit.allow(extractClientIP(r), time.Now()) {
		http.Error(w, "too many attempts, please retry later", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !telemetryTokenEqual(strings.TrimSpace(req.Token), tok) {
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return
	}
	now := time.Now().UTC()
	http.SetCookie(w, &http.Cookie{
		Name:     telemetryCookieName,
		Value:    makeTelemetrySessionCookieValue(tok, now),
		Path:     "/relay/telemetry",
		MaxAge:   int(telemetryCookieTTL.Seconds()),
		HttpOnly: true,
		Secure:   isRequestHTTPS(r),
		SameSite: http.SameSiteStrictMode,
	})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}

func (h *Hub) handleTelemetryLogout(w http.ResponseWriter, r *http.Request) {
	ts, tok := h.telemetryDashboardDeps()
	if ts == nil || tok == "" {
		http.NotFound(w, r)
		return
	}
	setTelemetrySecurityHeaders(w)
	http.SetCookie(w, &http.Cookie{
		Name:     telemetryCookieName,
		Value:    "",
		Path:     "/relay/telemetry",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   isRequestHTTPS(r),
		SameSite: http.SameSiteStrictMode,
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *Hub) handleTelemetrySummary(w http.ResponseWriter, r *http.Request) {
	ts, tok := h.telemetryDashboardDeps()
	if ts == nil || tok == "" {
		http.NotFound(w, r)
		return
	}
	setTelemetrySecurityHeaders(w)
	if !h.isTelemetryAdminAuthorized(r, tok, time.Now().UTC()) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	q := r.URL.Query()
	days := 14
	if raw := strings.TrimSpace(q.Get("days")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			if n > 90 {
				n = 90
			}
			days = n
		}
	}
	limit := telemetryDefaultLimit
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
			if n > 500 {
				n = 500
			}
			limit = n
		}
	}
	incRaw := strings.ToLower(strings.TrimSpace(q.Get("includeTest")))
	includeTest := incRaw == "1" || incRaw == "true"

	summary, err := ts.QuerySummary(r.Context(), TelemetryQueryOptions{
		Days:        days,
		IncludeTest: includeTest,
		Version:     strings.TrimSpace(q.Get("version")),
		Platform:    strings.TrimSpace(q.Get("platform")),
		Mode:        strings.TrimSpace(q.Get("mode")),
		CLI:         strings.TrimSpace(q.Get("cli")),
		Limit:       limit,
	})
	if err != nil {
		http.Error(w, "query telemetry failed", http.StatusInternalServerError)
		return
	}
	// Do not expose server filesystem paths to browser clients.
	summary.DBPath = ""

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"health":  h.healthSnapshot(),
		"summary": summary,
	})
}

func (h *Hub) handleTelemetryPruneTest(w http.ResponseWriter, r *http.Request) {
	ts, tok := h.telemetryDashboardDeps()
	if ts == nil || tok == "" {
		http.NotFound(w, r)
		return
	}
	setTelemetrySecurityHeaders(w)
	if !h.isTelemetryAdminAuthorized(r, tok, time.Now().UTC()) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if strings.TrimSpace(r.Header.Get("X-Requested-With")) == "" && !strings.Contains(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		http.Error(w, "missing json content-type", http.StatusBadRequest)
		return
	}
	res, err := ts.PruneTestVersions(r.Context())
	if err != nil {
		http.Error(w, "prune test versions failed", http.StatusInternalServerError)
		return
	}
	res.DBPath = ""
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(res)
}

func (h *Hub) handleTelemetryIngest(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	ts := h.telemetry
	lim := h.telemetryLimit
	h.mu.RUnlock()

	if ts == nil {
		http.Error(w, "telemetry disabled", http.StatusNotFound)
		return
	}
	if lim != nil && !lim.allow(extractClientIP(r), time.Now()) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, TelemetryMaxPayloadBytes+1))
	if err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if len(rawBody) == 0 || len(rawBody) > TelemetryMaxPayloadBytes {
		http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		return
	}

	var payload TelemetryPayload
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := ts.Record(r.Context(), payload, time.Now().UTC()); err != nil {
		http.Error(w, "invalid telemetry payload", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
