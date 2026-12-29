package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

func signedCommunityReq(t *testing.T, id *IdentityKey, method, fullURL string, bodyObj any) *http.Request {
	t.Helper()
	var raw []byte
	var bodyHash string
	if bodyObj != nil {
		b, err := json.Marshal(bodyObj)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		raw = b
		sum := sha256.Sum256(raw)
		bodyHash = hex.EncodeToString(sum[:])
	}
	var reader *bytes.Reader
	if len(raw) > 0 {
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, fullURL, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if len(raw) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if err := SignRoomRequest(req, id, bodyHash); err != nil {
		t.Fatalf("sign request: %v", err)
	}
	return req
}

func TestCommunityStoreAndHTTPFlow(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	if err := hub.EnableCommunity(t.TempDir()); err != nil {
		t.Fatalf("enable community: %v", err)
	}
	defer hub.Close()

	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	alice, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen alice: %v", err)
	}
	bob, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen bob: %v", err)
	}

	// 1. Verify the 3 curated seed circles exist immediately.
	resp, err := http.Get(ts.URL + "/relay/community/circles")
	if err != nil {
		t.Fatalf("get circles: %v", err)
	}
	var cResp struct {
		Circles []CommunityCircle `json:"circles"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&cResp); err != nil {
		t.Fatalf("decode circles: %v", err)
	}
	_ = resp.Body.Close()
	if len(cResp.Circles) != 3 {
		t.Fatalf("want 3 seed circles, got %d", len(cResp.Circles))
	}

	// 2. Unsigned write must fail with 401.
	badResp, err := http.Post(ts.URL+"/relay/community/posts", "application/json", bytes.NewBufferString(`{"circleId":"rsi","title":"hi"}`))
	if err != nil {
		t.Fatalf("unsigned post: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unsigned post status=%d, want 401", badResp.StatusCode)
	}

	// 3. Alice publishes her public cat profile card.
	profReq := signedCommunityReq(t, alice, http.MethodPut, ts.URL+"/relay/community/profile", CommunityProfileInput{
		DisplayName: "林牧",
		Bio:         "持续学习探索者",
		NowText:     "在测自然衰减门控",
		LookingFor:  "找做无回放持续学习的同行",
		Tags:        []string{"RSI", "流式学习", "RSI"},
		Circles:     []string{"rsi", "unknown-circle"},
		GateMode:    "cat_screen",
	})
	profResp, err := http.DefaultClient.Do(profReq)
	if err != nil {
		t.Fatalf("put profile: %v", err)
	}
	var pOut struct {
		Profile CommunityProfile `json:"profile"`
	}
	if err := json.NewDecoder(profResp.Body).Decode(&pOut); err != nil {
		t.Fatalf("decode profile: %v", err)
	}
	_ = profResp.Body.Close()
	if profResp.StatusCode != http.StatusOK {
		t.Fatalf("put profile status=%d", profResp.StatusCode)
	}
	if len(pOut.Profile.Tags) != 2 || len(pOut.Profile.Circles) != 1 || pOut.Profile.Circles[0] != "rsi" {
		t.Fatalf("unexpected normalized profile: %+v", pOut.Profile)
	}
	// Peer directory should be warmed by profile publish so offline knocks work.
	if entry, err := hub.mailbox.GetPeerKey(context.Background(), alice.DeviceID()); err != nil || entry.SignPub != pOut.Profile.SignPub {
		t.Fatalf("expected peer key directory warmed, got entry=%+v err=%v", entry, err)
	}

	// 4. Replay of the exact same signed request must be rejected.
	replayReq := profReq.Clone(context.Background())
	replayBytes, _ := json.Marshal(CommunityProfileInput{
		DisplayName: "林牧",
		Bio:         "持续学习探索者",
		NowText:     "在测自然衰减门控",
		LookingFor:  "找做无回放持续学习的同行",
		Tags:        []string{"RSI", "流式学习", "RSI"},
		Circles:     []string{"rsi", "unknown-circle"},
		GateMode:    "cat_screen",
	})
	replayReq.Body = http.NoBody
	_ = replayBytes
	// Build identical headers with identical body to test replay rejection.
	replayHTTP, _ := http.NewRequest(http.MethodPut, ts.URL+"/relay/community/profile", bytes.NewReader(replayBytes))
	replayHTTP.Header = profReq.Header.Clone()
	replayResp, err := http.DefaultClient.Do(replayHTTP)
	if err != nil {
		t.Fatalf("replay req: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed request status=%d, want 401", replayResp.StatusCode)
	}

	// 5. Alice posts in RSI; Bob likes and comments; Bob cannot delete Alice's post.
	postResp, err := http.DefaultClient.Do(signedCommunityReq(t, alice, http.MethodPost, ts.URL+"/relay/community/posts", CommunityPostInput{
		CircleID: "rsi",
		Kind:     "finding",
		Title:    "红蓝军 40 轮反例实验",
		Body:     "只看总分会导致钻考卷空子。",
	}))
	if err != nil {
		t.Fatalf("create post: %v", err)
	}
	var postOut struct {
		Post CommunityPost `json:"post"`
	}
	_ = json.NewDecoder(postResp.Body).Decode(&postOut)
	_ = postResp.Body.Close()
	if postResp.StatusCode != http.StatusCreated || postOut.Post.ID == "" {
		t.Fatalf("create post failed: status=%d post=%+v", postResp.StatusCode, postOut.Post)
	}

	likeResp, err := http.DefaultClient.Do(signedCommunityReq(t, bob, http.MethodPost, ts.URL+"/relay/community/posts/"+postOut.Post.ID+"/like", nil))
	if err != nil {
		t.Fatalf("like post: %v", err)
	}
	var likeOut struct {
		Liked      bool `json:"liked"`
		LikesCount int  `json:"likesCount"`
	}
	_ = json.NewDecoder(likeResp.Body).Decode(&likeOut)
	_ = likeResp.Body.Close()
	if !likeOut.Liked || likeOut.LikesCount != 1 {
		t.Fatalf("unexpected like result: %+v", likeOut)
	}

	cmtResp, err := http.DefaultClient.Do(signedCommunityReq(t, bob, http.MethodPost, ts.URL+"/relay/community/posts/"+postOut.Post.ID+"/comments", CommunityCommentInput{
		Body: "非常有启发！",
	}))
	if err != nil {
		t.Fatalf("comment post: %v", err)
	}
	_ = cmtResp.Body.Close()
	if cmtResp.StatusCode != http.StatusCreated {
		t.Fatalf("comment status=%d", cmtResp.StatusCode)
	}

	delByBob, err := http.DefaultClient.Do(signedCommunityReq(t, bob, http.MethodDelete, ts.URL+"/relay/community/posts/"+postOut.Post.ID, nil))
	if err != nil {
		t.Fatalf("delete by bob: %v", err)
	}
	_ = delByBob.Body.Close()
	if delByBob.StatusCode != http.StatusForbidden {
		t.Fatalf("bob delete status=%d, want 403", delByBob.StatusCode)
	}

	// 6. Feed queried by Bob shows likedByMe=true and commentsCount=1.
	feedResp, err := http.DefaultClient.Do(signedCommunityReq(t, bob, http.MethodGet, ts.URL+"/relay/community/feed?circle=rsi", nil))
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	var feedOut struct {
		Posts []CommunityPost `json:"posts"`
	}
	_ = json.NewDecoder(feedResp.Body).Decode(&feedOut)
	_ = feedResp.Body.Close()
	if len(feedOut.Posts) != 1 || !feedOut.Posts[0].LikedByMe || feedOut.Posts[0].CommentsCount != 1 || feedOut.Posts[0].LikesCount != 1 {
		t.Fatalf("unexpected feed: %+v", feedOut.Posts)
	}

	// 7. Active7d reflects both Alice and Bob in RSI.
	circles2, err := hub.community.ListCircles(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("list circles: %v", err)
	}
	if circles2[0].Active7d != 2 || circles2[0].Cards7d != 1 || circles2[0].Members != 1 {
		t.Fatalf("unexpected circle metrics: %+v", circles2[0])
	}

	// 8. Unpublishing profile hard-deletes it from public members list.
	unpubResp, err := http.DefaultClient.Do(signedCommunityReq(t, alice, http.MethodDelete, ts.URL+"/relay/community/profile", nil))
	if err != nil {
		t.Fatalf("delete profile: %v", err)
	}
	_ = unpubResp.Body.Close()
	if unpubResp.StatusCode != http.StatusOK {
		t.Fatalf("unpublish status=%d", unpubResp.StatusCode)
	}
	members, err := hub.community.ListMembers(context.Background(), "rsi", "", 20, time.Now().UTC())
	if err != nil {
		t.Fatalf("list members: %v", err)
	}
	if len(members) != 0 {
		t.Fatalf("expected 0 members after unpublish, got %d", len(members))
	}
}

func TestCommunityDisabledReturns501(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test")
	defer hub.Close()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/relay/community/circles")
	if err != nil {
		t.Fatalf("get circles: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotImplemented {
		t.Fatalf("disabled status=%d, want 501", resp.StatusCode)
	}
}

func TestCommunityProfileAvatarSanitizationPropagationAndMigration(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	// Simulate an existing pre-avatar community.db lacking the avatar column.
	dbPath := filepath.Join(dir, "community.db")
	legacyDB, err := sqliteutil.OpenWAL("file:"+filepath.ToSlash(dbPath), "_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	if _, err := legacyDB.Exec(`
		CREATE TABLE community_profiles (
			device_id TEXT PRIMARY KEY,
			sign_pub TEXT NOT NULL,
			display_name TEXT NOT NULL,
			bio TEXT NOT NULL DEFAULT '',
			now_text TEXT NOT NULL DEFAULT '',
			now_updated_at TEXT NOT NULL,
			looking_for TEXT NOT NULL DEFAULT '',
			tags_json TEXT NOT NULL DEFAULT '[]',
			circles_json TEXT NOT NULL DEFAULT '[]',
			gate_mode TEXT NOT NULL DEFAULT 'cat_screen',
			updated_at TEXT NOT NULL,
			banned INTEGER NOT NULL DEFAULT 0
		);
		INSERT INTO community_profiles (device_id, sign_pub, display_name, now_updated_at, updated_at)
		VALUES ('legacy-dev', 'pub0', '老用户', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
	`); err != nil {
		t.Fatalf("seed legacy schema: %v", err)
	}
	_ = legacyDB.Close()

	cs, err := OpenCommunityStore(dir)
	if err != nil {
		t.Fatalf("open migrated community store: %v", err)
	}
	defer cs.Close()

	now := time.Now().UTC()
	legacyProf, err := cs.GetProfile(context.Background(), "legacy-dev", now)
	if err != nil || legacyProf.DisplayName != "老用户" || legacyProf.Avatar != "" {
		t.Fatalf("legacy profile after migration = %+v, err=%v", legacyProf, err)
	}

	// Unsafe SVG/external avatar must be stripped; safe emoji/mono avatar propagates to posts & comments.
	badProf, err := cs.UpsertProfile(context.Background(), "dev-bad", "pub-bad", CommunityProfileInput{
		DisplayName: "Bad",
		Avatar:      "data:image/svg+xml;base64,PHN2Zy8+",
		Circles:     []string{"rsi"},
	}, now)
	if err != nil || badProf.Avatar != "" {
		t.Fatalf("expected unsafe svg avatar stripped, got %+v err=%v", badProf, err)
	}

	okProf, err := cs.UpsertProfile(context.Background(), "dev-ok", "pub-ok", CommunityProfileInput{
		DisplayName: "无限",
		Avatar:      "emoji:🐾",
		Circles:     []string{"rsi"},
	}, now)
	if err != nil || okProf.Avatar != "emoji:🐾" {
		t.Fatalf("expected avatar preserved on profile, got %+v err=%v", okProf, err)
	}

	post, err := cs.CreatePost(context.Background(), "dev-ok", CommunityPostInput{
		CircleID: "rsi",
		Kind:     "finding",
		Title:    "头像透传验证",
		Body:     "正文",
	}, now)
	if err != nil || post.AuthorAvatar != "emoji:🐾" {
		t.Fatalf("expected authorAvatar on created post, got %+v err=%v", post, err)
	}

	feed, err := cs.ListFeed(context.Background(), "dev-ok", "rsi", "", 10, now)
	if err != nil || len(feed) != 1 || feed[0].AuthorAvatar != "emoji:🐾" {
		t.Fatalf("expected authorAvatar on feed, got %+v err=%v", feed, err)
	}

	cm, err := cs.CreateComment(context.Background(), "dev-ok", post.ID, "回复一条", now)
	if err != nil || cm.AuthorAvatar != "emoji:🐾" {
		t.Fatalf("expected authorAvatar on created comment, got %+v err=%v", cm, err)
	}
	cmts, err := cs.ListComments(context.Background(), post.ID, 10)
	if err != nil || len(cmts) != 1 || cmts[0].AuthorAvatar != "emoji:🐾" {
		t.Fatalf("expected authorAvatar on listed comments, got %+v err=%v", cmts, err)
	}
}
