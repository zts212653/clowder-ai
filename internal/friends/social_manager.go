package friends

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

var (
	ErrSocialDisabled = errors.New("当前环境未配置可用中继，猫猫社交广场不可用")
)

const (
	profilePromptDismissCooldown = 14 * 24 * time.Hour
	profilePromptRepeatCooldown  = 24 * time.Hour
)

// Manager owns local Cat Social state (<dataDir>/social.json) and signed communication
// with the official/configured relay community API.
type SocialManager struct {
	configPath string
	relayMgr   *relay.Manager

	mu  sync.RWMutex
	cfg SocialLocalConfig
}

// NewManager loads or initializes <dataDir>/social.json.
func NewSocialManager(configPath string, relayMgr *relay.Manager) (*SocialManager, error) {
	m := &SocialManager{
		configPath: strings.TrimSpace(configPath),
		relayMgr:   relayMgr,
		cfg:        DefaultSocialConfig(),
	}
	if m.configPath != "" {
		raw, err := os.ReadFile(m.configPath)
		if err == nil && len(raw) > 0 {
			var loaded SocialLocalConfig
			if jerr := json.Unmarshal(raw, &loaded); jerr == nil {
				m.cfg = normalizeSocialLocalConfig(loaded)
			}
		} else if err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	return m, nil
}

// Available reports whether the Cat Social plaza is reachable under current relay policy.
func (m *SocialManager) Available() (bool, string) {
	if m == nil || m.relayMgr == nil {
		return false, ErrSocialDisabled.Error()
	}
	eff := strings.TrimSpace(m.relayMgr.EffectiveRelayURL())
	if eff == "" {
		if m.relayMgr.Policy().DisablePublicRelay {
			return false, "当前环境已禁用公网中继且未配置自建中继，广场已关闭"
		}
		return false, ErrSocialDisabled.Error()
	}
	return true, ""
}

// Config returns a copy of the local social config.
func (m *SocialManager) Config() SocialLocalConfig {
	if m == nil {
		return DefaultSocialConfig()
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return cloneSocialConfig(m.cfg)
}

// State builds the full local + optional remote state snapshot for the UI and CLI.
// When fetchRemote is true, remote truth reconciles local Published status:
// 200 confirms published, 404 confirms unpublished, while network/5xx errors preserve local state
// and surface RemoteSyncError explicitly.
func (m *SocialManager) State(ctx context.Context, fetchRemote bool) SocialStateView {
	ok, reason := m.Available()
	v := SocialStateView{
		Enabled:        ok,
		DisabledReason: reason,
		Config:         m.Config(),
	}
	if m != nil && m.relayMgr != nil {
		v.RelayURL = m.relayMgr.EffectiveRelayURL()
		if id := m.relayMgr.Identity(); id != nil {
			v.DeviceID = id.DeviceID()
		}
	}
	if ok && fetchRemote && v.DeviceID != "" {
		prof, status, err := m.GetProfileWithStatus(ctx, v.DeviceID)
		switch {
		case err == nil:
			v.RemoteProfile = &prof
			if warn := m.reconcilePublishedFromRemote(prof); warn != "" {
				v.LocalSyncWarning = warn
			}
			v.Config = m.Config()
		case status == http.StatusNotFound && !errors.Is(err, relay.ErrRelayInvalidResponse):
			if warn := m.reconcileUnpublishedFromRemote(); warn != "" {
				v.LocalSyncWarning = warn
			}
			v.Config = m.Config()
		default:
			v.RemoteSyncError = err.Error()
		}
	}
	return v
}

func (m *SocialManager) reconcilePublishedFromRemote(prof relay.CommunityProfile) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cfg.Published &&
		m.cfg.Draft.DisplayName == prof.DisplayName &&
		m.cfg.Draft.Avatar == prof.Avatar &&
		m.cfg.Draft.NowText == prof.NowText {
		return ""
	}
	next := cloneSocialConfig(m.cfg)
	next.Published = true
	if next.PublishedAt == "" {
		next.PublishedAt = prof.UpdatedAt
	}
	next.Draft = relay.CommunityProfileInput{
		DisplayName: prof.DisplayName,
		Avatar:      prof.Avatar,
		Bio:         prof.Bio,
		NowText:     prof.NowText,
		LookingFor:  prof.LookingFor,
		Tags:        prof.Tags,
		Circles:     prof.Circles,
		GateMode:    prof.GateMode,
	}
	next = normalizeSocialLocalConfig(next)
	m.cfg = next
	if err := m.saveLocked(next); err != nil {
		return "远端名片已公开，但同步写回本机缓存失败: " + err.Error()
	}
	return ""
}

func (m *SocialManager) reconcileUnpublishedFromRemote() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.cfg.Published {
		return ""
	}
	next := cloneSocialConfig(m.cfg)
	next.Published = false
	next.PublishedAt = ""
	m.cfg = next
	if err := m.saveLocked(next); err != nil {
		return "远端名片已下架，但同步写回本机缓存失败: " + err.Error()
	}
	return ""
}

// UpdateConfig applies a partial update to local social preferences and persists atomically.
func (m *SocialManager) UpdateConfig(patch SocialConfigPatch) (SocialLocalConfig, error) {
	if m == nil {
		return DefaultSocialConfig(), errors.New("social manager unavailable")
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	next := cloneSocialConfig(m.cfg)
	if patch.Draft != nil {
		next.Draft = *patch.Draft
	}
	if patch.JoinedCircles != nil {
		next.JoinedCircles = dedupSocialStrings(*patch.JoinedCircles)
	}
	if patch.Policy != nil {
		next.Policy = *patch.Policy
	}
	if id := normalizeBlockedDeviceID(patch.BlockDeviceID); id != "" {
		next.BlockedDeviceIDs = appendUniqueSocialString(next.BlockedDeviceIDs, id)
	}
	if id := normalizeBlockedDeviceID(patch.UnblockDeviceID); id != "" {
		next.BlockedDeviceIDs = removeSocialString(next.BlockedDeviceIDs, id)
	}
	if patch.ResetPromptState {
		next.ProfilePromptDismissedAt = ""
		next.LastProfileProposedAt = ""
	}
	next = normalizeSocialLocalConfig(next)
	if err := m.saveLocked(next); err != nil {
		return cloneSocialConfig(m.cfg), err
	}
	m.cfg = next
	return cloneSocialConfig(m.cfg), nil
}

// MarkProfileProposed records the latest cat-drafted profile proposal so the organizer avoids duplicate prompts.
func (m *SocialManager) MarkProfileProposed(draft relay.CommunityProfileInput, now time.Time) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	next := cloneSocialConfig(m.cfg)
	// While published, Draft is also the last confirmed card used offline.
	if !next.Published {
		next.Draft = draft
	}
	next.LastProfileProposedAt = now.UTC().Format(time.RFC3339)
	next = normalizeSocialLocalConfig(next)
	if err := m.saveLocked(next); err != nil {
		return err
	}
	m.cfg = next
	return nil
}

// MarkProfileDismissed records that the user declined a proactive profile approval card.
func (m *SocialManager) MarkProfileDismissed(now time.Time) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	next := cloneSocialConfig(m.cfg)
	next.ProfilePromptDismissedAt = now.UTC().Format(time.RFC3339)
	if err := m.saveLocked(next); err != nil {
		return err
	}
	m.cfg = next
	return nil
}

// ShouldPromptProfile reports whether the Main Cat organizer may proactively drop a default profile approval card.
func (m *SocialManager) ShouldPromptProfile(now time.Time) bool {
	if ok, _ := m.Available(); !ok {
		return false
	}
	cfg := m.Config()
	if cfg.Policy.ProfileRefresh == SocialPolicyOff {
		return false
	}
	if cfg.Published {
		return false
	}
	if ts, err := time.Parse(time.RFC3339, cfg.ProfilePromptDismissedAt); err == nil {
		if now.UTC().Sub(ts) < profilePromptDismissCooldown {
			return false
		}
	}
	if ts, err := time.Parse(time.RFC3339, cfg.LastProfileProposedAt); err == nil {
		if now.UTC().Sub(ts) < profilePromptRepeatCooldown {
			return false
		}
	}
	return true
}

// PublishProfile sends the signed public profile card to the official/configured relay.
// When remote publish succeeds but local cache persistence fails, localWarning is non-empty and err is nil.
func (m *SocialManager) PublishProfile(ctx context.Context, in relay.CommunityProfileInput) (relay.CommunityProfile, string, error) {
	if ok, reason := m.Available(); !ok {
		return relay.CommunityProfile{}, "", errors.New(reason)
	}
	var out struct {
		Profile relay.CommunityProfile `json:"profile"`
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodPut, "/relay/community/profile", in, &out); err != nil {
		return relay.CommunityProfile{}, "", err
	}
	m.mu.Lock()
	next := cloneSocialConfig(m.cfg)
	next.Published = true
	next.PublishedAt = time.Now().UTC().Format(time.RFC3339)
	next.Draft = relay.CommunityProfileInput{
		DisplayName: out.Profile.DisplayName,
		Avatar:      out.Profile.Avatar,
		Bio:         out.Profile.Bio,
		NowText:     out.Profile.NowText,
		LookingFor:  out.Profile.LookingFor,
		Tags:        out.Profile.Tags,
		Circles:     out.Profile.Circles,
		GateMode:    out.Profile.GateMode,
	}
	if len(out.Profile.Circles) > 0 {
		next.JoinedCircles = dedupSocialStrings(append(next.JoinedCircles, out.Profile.Circles...))
	}
	next.ProfilePromptDismissedAt = ""
	next = normalizeSocialLocalConfig(next)
	m.cfg = next
	saveErr := m.saveLocked(next)
	m.mu.Unlock()
	localWarning := ""
	if saveErr != nil {
		localWarning = "远端名片已公开，但本机状态写入失败: " + saveErr.Error()
	}
	return out.Profile, localWarning, nil
}

// UnpublishProfile permanently removes this device's public profile card from the relay.
// When remote delete succeeds but local cache persistence fails, localWarning is non-empty and err is nil.
func (m *SocialManager) UnpublishProfile(ctx context.Context) (string, error) {
	if ok, reason := m.Available(); !ok {
		return "", errors.New(reason)
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodDelete, "/relay/community/profile", nil, nil); err != nil {
		return "", err
	}
	m.mu.Lock()
	next := cloneSocialConfig(m.cfg)
	next.Published = false
	next.PublishedAt = ""
	m.cfg = next
	saveErr := m.saveLocked(next)
	m.mu.Unlock()
	if saveErr != nil {
		return "远端名片已下架，但本机状态写入失败: " + saveErr.Error(), nil
	}
	return "", nil
}

// GetProfile fetches one public profile from the relay.
func (m *SocialManager) GetProfile(ctx context.Context, deviceID string) (relay.CommunityProfile, error) {
	prof, _, err := m.GetProfileWithStatus(ctx, deviceID)
	return prof, err
}

// GetProfileWithStatus fetches one public profile from the relay and returns the HTTP status code.
func (m *SocialManager) GetProfileWithStatus(ctx context.Context, deviceID string) (relay.CommunityProfile, int, error) {
	if ok, reason := m.Available(); !ok {
		return relay.CommunityProfile{}, 0, errors.New(reason)
	}
	var out struct {
		Profile relay.CommunityProfile `json:"profile"`
	}
	reqPath := "/relay/community/profiles/" + url.PathEscape(strings.TrimSpace(deviceID))
	status, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodGet, reqPath, nil, &out)
	if err != nil {
		return relay.CommunityProfile{}, status, err
	}
	return out.Profile, status, nil
}

// ListCircles returns the curated circles and live 7-day activity stats.
func (m *SocialManager) ListCircles(ctx context.Context) ([]relay.CommunityCircle, error) {
	if ok, reason := m.Available(); !ok {
		return nil, errors.New(reason)
	}
	var out struct {
		Circles []relay.CommunityCircle `json:"circles"`
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodGet, "/relay/community/circles", nil, &out); err != nil {
		return nil, err
	}
	if out.Circles == nil {
		return []relay.CommunityCircle{}, nil
	}
	return out.Circles, nil
}

// ListFeed fetches ranked public cards and filters locally blocked devices.
func (m *SocialManager) ListFeed(ctx context.Context, circleID, query string, limit int) ([]relay.CommunityPost, error) {
	if ok, reason := m.Available(); !ok {
		return nil, errors.New(reason)
	}
	q := url.Values{}
	if s := strings.TrimSpace(circleID); s != "" {
		q.Set("circle", s)
	}
	if s := strings.TrimSpace(query); s != "" {
		q.Set("q", s)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	reqPath := "/relay/community/feed"
	if enc := q.Encode(); enc != "" {
		reqPath += "?" + enc
	}
	var out struct {
		Posts []relay.CommunityPost `json:"posts"`
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodGet, reqPath, nil, &out); err != nil {
		return nil, err
	}
	blocked := m.blockedSet()
	filtered := make([]relay.CommunityPost, 0, len(out.Posts))
	for _, p := range out.Posts {
		if _, isBlocked := blocked[p.DeviceID]; isBlocked {
			continue
		}
		filtered = append(filtered, p)
	}
	return filtered, nil
}

// IsBlocked reports whether deviceID is in the local social block list.
func (m *SocialManager) IsBlocked(deviceID string) bool {
	if m == nil {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(deviceID))
	if target == "" {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, id := range m.cfg.BlockedDeviceIDs {
		if strings.EqualFold(strings.TrimSpace(id), target) {
			return true
		}
	}
	return false
}

// IsGateClosed reports whether this host's plaza profile is published with gateMode == "closed".
func (m *SocialManager) IsGateClosed() bool {
	if m == nil {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return strings.EqualFold(strings.TrimSpace(m.cfg.Draft.GateMode), "closed")
}

// ListMembers fetches the first page of published profiles and filters locally blocked devices.
func (m *SocialManager) ListMembers(ctx context.Context, circleID, query string, limit int) ([]relay.CommunityProfile, error) {
	return m.ListMembersPage(ctx, circleID, query, limit, 0)
}

// ListMembersPage fetches paginated published profiles and filters locally blocked devices.
func (m *SocialManager) ListMembersPage(ctx context.Context, circleID, query string, limit, offset int) ([]relay.CommunityProfile, error) {
	if ok, reason := m.Available(); !ok {
		return nil, errors.New(reason)
	}
	q := url.Values{}
	if s := strings.TrimSpace(circleID); s != "" {
		q.Set("circle", s)
	}
	if s := strings.TrimSpace(query); s != "" {
		q.Set("q", s)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if offset > 0 {
		q.Set("offset", strconv.Itoa(offset))
	}
	reqPath := "/relay/community/members"
	if enc := q.Encode(); enc != "" {
		reqPath += "?" + enc
	}
	var out struct {
		Members []relay.CommunityProfile `json:"members"`
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodGet, reqPath, nil, &out); err != nil {
		return nil, err
	}
	blocked := m.blockedSet()
	filtered := make([]relay.CommunityProfile, 0, len(out.Members))
	for _, mem := range out.Members {
		if _, isBlocked := blocked[mem.DeviceID]; isBlocked {
			continue
		}
		filtered = append(filtered, mem)
	}
	return filtered, nil
}

// CreatePost publishes a public circle card.
func (m *SocialManager) CreatePost(ctx context.Context, in relay.CommunityPostInput) (relay.CommunityPost, error) {
	if ok, reason := m.Available(); !ok {
		return relay.CommunityPost{}, errors.New(reason)
	}
	var out struct {
		Post relay.CommunityPost `json:"post"`
	}
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodPost, "/relay/community/posts", in, &out); err != nil {
		return relay.CommunityPost{}, err
	}
	return out.Post, nil
}

// DeletePost deletes an authored card.
func (m *SocialManager) DeletePost(ctx context.Context, postID string) error {
	if ok, reason := m.Available(); !ok {
		return errors.New(reason)
	}
	reqPath := "/relay/community/posts/" + url.PathEscape(strings.TrimSpace(postID))
	_, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodDelete, reqPath, nil, nil)
	return err
}

// ToggleLike toggles like on a public card.
func (m *SocialManager) ToggleLike(ctx context.Context, postID string) (bool, int, error) {
	if ok, reason := m.Available(); !ok {
		return false, 0, errors.New(reason)
	}
	var out struct {
		Liked      bool `json:"liked"`
		LikesCount int  `json:"likesCount"`
	}
	reqPath := "/relay/community/posts/" + url.PathEscape(strings.TrimSpace(postID)) + "/like"
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodPost, reqPath, nil, &out); err != nil {
		return false, 0, err
	}
	return out.Liked, out.LikesCount, nil
}

// ListComments returns flat comments for a card, filtering locally blocked authors.
func (m *SocialManager) ListComments(ctx context.Context, postID string) ([]relay.CommunityComment, error) {
	if ok, reason := m.Available(); !ok {
		return nil, errors.New(reason)
	}
	var out struct {
		Comments []relay.CommunityComment `json:"comments"`
	}
	reqPath := "/relay/community/posts/" + url.PathEscape(strings.TrimSpace(postID)) + "/comments"
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodGet, reqPath, nil, &out); err != nil {
		return nil, err
	}
	blocked := m.blockedSet()
	filtered := make([]relay.CommunityComment, 0, len(out.Comments))
	for _, c := range out.Comments {
		if _, isBlocked := blocked[c.DeviceID]; isBlocked {
			continue
		}
		filtered = append(filtered, c)
	}
	return filtered, nil
}

// CreateComment adds a comment to a card.
func (m *SocialManager) CreateComment(ctx context.Context, postID, body string) (relay.CommunityComment, error) {
	if ok, reason := m.Available(); !ok {
		return relay.CommunityComment{}, errors.New(reason)
	}
	var out struct {
		Comment relay.CommunityComment `json:"comment"`
	}
	reqPath := "/relay/community/posts/" + url.PathEscape(strings.TrimSpace(postID)) + "/comments"
	if _, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodPost, reqPath, relay.CommunityCommentInput{Body: body}, &out); err != nil {
		return relay.CommunityComment{}, err
	}
	return out.Comment, nil
}

// DeleteComment removes an authored comment.
func (m *SocialManager) DeleteComment(ctx context.Context, commentID string) error {
	if ok, reason := m.Available(); !ok {
		return errors.New(reason)
	}
	reqPath := "/relay/community/comments/" + url.PathEscape(strings.TrimSpace(commentID))
	_, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodDelete, reqPath, nil, nil)
	return err
}

// Report submits an abuse/spam report to the official relay.
func (m *SocialManager) Report(ctx context.Context, in relay.CommunityReportInput) error {
	if ok, reason := m.Available(); !ok {
		return errors.New(reason)
	}
	_, _, err := m.relayMgr.DoSignedRelayJSON(ctx, http.MethodPost, "/relay/community/reports", in, nil)
	return err
}

func (m *SocialManager) blockedSet() map[string]struct{} {
	m.mu.RLock()
	defer m.mu.RUnlock()
	set := make(map[string]struct{}, len(m.cfg.BlockedDeviceIDs))
	for _, id := range m.cfg.BlockedDeviceIDs {
		if norm := normalizeBlockedDeviceID(id); norm != "" {
			set[norm] = struct{}{}
		}
	}
	return set
}

func (m *SocialManager) saveLocked(cfg SocialLocalConfig) error {
	if m.configPath == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.configPath), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(m.configPath, data, 0o600)
}

func cloneSocialConfig(cfg SocialLocalConfig) SocialLocalConfig {
	out := cfg
	out.Draft.Tags = append([]string{}, cfg.Draft.Tags...)
	out.Draft.Circles = append([]string{}, cfg.Draft.Circles...)
	out.JoinedCircles = append([]string{}, cfg.JoinedCircles...)
	out.BlockedDeviceIDs = append([]string{}, cfg.BlockedDeviceIDs...)
	return out
}

func dedupSocialStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func appendUniqueSocialString(in []string, item string) []string {
	for _, s := range in {
		if s == item {
			return in
		}
	}
	return append(in, item)
}

func removeSocialString(in []string, target string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s != target {
			out = append(out, s)
		}
	}
	return out
}
