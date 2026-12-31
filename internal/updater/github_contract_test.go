package updater

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

// realGitHubReleasePayload mirrors a complete, sanitized response from
// GET https://api.github.com/repos/meow-club/clowder-ai-air/releases/latest
// preserving every upstream JSON key and native JSON type (numeric id/size/
// download_count, object author/uploader, boolean draft/prerelease/immutable).
//
// Keeping the full upstream shape here ensures any future field added to
// Release or Asset with a conflicting Go type fails unit tests immediately.
const realGitHubReleasePayload = `{
  "url": "https://api.github.com/repos/meow-club/clowder-ai-air/releases/234567890123",
  "assets_url": "https://api.github.com/repos/meow-club/clowder-ai-air/releases/234567890123/assets",
  "upload_url": "https://uploads.github.com/repos/meow-club/clowder-ai-air/releases/234567890123/assets{?name,label}",
  "html_url": "https://github.com/meow-club/clowder-ai-air/releases/tag/v2.0.48",
  "id": 234567890123,
  "author": {
    "login": "release-bot",
    "id": 12345678,
    "node_id": "MDQ6VXNlcjEyMzQ1Njc4",
    "type": "User",
    "site_admin": false
  },
  "node_id": "RE_kwDORtest00001",
  "tag_name": "v2.0.48",
  "target_commitish": "main",
  "name": "Clowder AI v2.0.48",
  "draft": false,
  "immutable": false,
  "prerelease": false,
  "created_at": "2026-12-22T01:18:00Z",
  "updated_at": "2026-12-22T01:20:00Z",
  "published_at": "2026-12-22T01:19:46Z",
  "tarball_url": "https://api.github.com/repos/meow-club/clowder-ai-air/tarball/v2.0.48",
  "zipball_url": "https://api.github.com/repos/meow-club/clowder-ai-air/zipball/v2.0.48",
  "body": "### 修复\n- 修复公开自动更新解析 GitHub Release ID 的兼容问题。",
  "assets": [
    {
      "url": "https://api.github.com/repos/meow-club/clowder-ai-air/releases/assets/987654321001",
      "id": 987654321001,
      "node_id": "RA_kwDORasset0001",
      "name": "checksums.txt",
      "label": "",
      "uploader": {
        "login": "release-bot",
        "id": 12345678,
        "type": "User"
      },
      "content_type": "text/plain; charset=utf-8",
      "state": "uploaded",
      "size": 412,
      "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "download_count": 42,
      "created_at": "2026-12-22T01:19:10Z",
      "updated_at": "2026-12-22T01:19:12Z",
      "browser_download_url": "https://github.com/meow-club/clowder-ai-air/releases/download/v2.0.48/checksums.txt"
    },
    {
      "url": "https://api.github.com/repos/meow-club/clowder-ai-air/releases/assets/987654321002",
      "id": 987654321002,
      "node_id": "RA_kwDORasset0002",
      "name": "Clowder-AI_v2.0.48_darwin_arm64.dmg",
      "label": null,
      "uploader": {
        "login": "release-bot",
        "id": 12345678,
        "type": "User"
      },
      "content_type": "application/octet-stream",
      "state": "uploaded",
      "size": 31457280,
      "digest": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      "download_count": 19,
      "created_at": "2026-12-22T01:19:15Z",
      "updated_at": "2026-12-22T01:19:20Z",
      "browser_download_url": "https://github.com/meow-club/clowder-ai-air/releases/download/v2.0.48/Clowder-AI_v2.0.48_darwin_arm64.dmg"
    },
    {
      "url": "https://api.github.com/repos/meow-club/clowder-ai-air/releases/assets/987654321003",
      "id": 987654321003,
      "node_id": "RA_kwDORasset0003",
      "name": "Clowder-AI_v2.0.48_windows_amd64.zip",
      "label": "",
      "uploader": {
        "login": "release-bot",
        "id": 12345678,
        "type": "User"
      },
      "content_type": "application/zip",
      "state": "uploaded",
      "size": 43662444,
      "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "download_count": 27,
      "created_at": "2026-12-22T01:19:21Z",
      "updated_at": "2026-12-22T01:19:26Z",
      "browser_download_url": "https://github.com/meow-club/clowder-ai-air/releases/download/v2.0.48/Clowder-AI_v2.0.48_windows_amd64.zip"
    }
  ]
}`

const realGitHubNullableReleasePayload = `{
  "id": 234567890124,
  "tag_name": "v2.0.49-beta.1",
  "name": null,
  "html_url": "https://github.com/meow-club/clowder-ai-air/releases/tag/v2.0.49-beta.1",
  "body": null,
  "published_at": null,
  "draft": false,
  "prerelease": true,
  "author": null,
  "assets": [
    {
      "id": 987654321099,
      "name": "Clowder-AI_v2.0.49-beta.1_darwin_arm64.dmg",
      "label": null,
      "uploader": null,
      "size": 31457280,
      "download_count": 0,
      "browser_download_url": "https://github.com/meow-club/clowder-ai-air/releases/download/v2.0.49-beta.1/Clowder-AI_v2.0.49-beta.1_darwin_arm64.dmg"
    }
  ]
}`

// TestGitHubReleasePrimaryUpdateContract guards the default public GitHub
// auto-update chain end to end against a complete upstream API payload.
func TestGitHubReleasePrimaryUpdateContract(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/repos/zts212653/clowder-ai/releases/latest":
			_, _ = w.Write([]byte(realGitHubReleasePayload))
		case "/repos/zts212653/clowder-ai/releases":
			_, _ = w.Write([]byte("[" + realGitHubNullableReleasePayload + "," + realGitHubReleasePayload + "]"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Stable latest release fetch.
	rel, err := FetchReleaseForChannel(srv.URL, DefaultRepo, "", "v2.0.47", ChannelStable)
	if err != nil {
		t.Fatalf("primary stable FetchReleaseForChannel failed on real GitHub payload: %v", err)
	}
	if rel.ID != "234567890123" || rel.TagName != "v2.0.48" || len(rel.Assets) != 3 {
		t.Fatalf("unexpected decoded stable release: %+v", rel)
	}

	// 2. Beta channel release list fetch (includes nullable fields + numeric IDs).
	betaRel, err := FetchReleaseForChannel(srv.URL, DefaultRepo, "", "v2.0.48", ChannelBeta)
	if err != nil {
		t.Fatalf("primary beta FetchReleaseForChannel failed on real GitHub payload: %v", err)
	}
	if betaRel.ID != "234567890124" || betaRel.TagName != "v2.0.49-beta.1" || !betaRel.Prerelease {
		t.Fatalf("unexpected decoded beta release: %+v", betaRel)
	}

	// 3. Desktop release check across both primary desktop targets.
	for _, tc := range []struct {
		goos, goarch, wantAsset string
	}{
		{"darwin", "arm64", "Clowder-AI_v2.0.48_darwin_arm64.dmg"},
		{"windows", "amd64", "Clowder-AI_v2.0.48_windows_amd64.zip"},
	} {
		gotRel, asset, hasUpdate, err := CheckDesktopRelease(DesktopReleaseOptions{
			CurrentVersion: "v2.0.47",
			Channel:        ChannelStable,
			Repo:           DefaultRepo,
			APIBase:        srv.URL,
			GOOS:           tc.goos,
			GOARCH:         tc.goarch,
		})
		if err != nil {
			t.Fatalf("CheckDesktopRelease(%s/%s) failed: %v", tc.goos, tc.goarch, err)
		}
		if !hasUpdate || gotRel == nil || asset == nil || asset.Name != tc.wantAsset {
			t.Fatalf("CheckDesktopRelease(%s/%s) got hasUpdate=%v rel=%+v asset=%+v", tc.goos, tc.goarch, hasUpdate, gotRel, asset)
		}
	}

	// 4. UI release notes aggregation over /releases history.
	body, notes := ResolveUIReleaseNotesForChannel(srv.URL, DefaultRepo, "v2.0.47", rel, ChannelStable, true)
	if strings.TrimSpace(body) == "" || len(notes) == 0 || notes[0].Tag != "v2.0.48" {
		t.Fatalf("ResolveUIReleaseNotesForChannel failed: body=%q notes=%+v", body, notes)
	}
}

// TestReleaseAndAssetJSONContractGuard enforces that every JSON-mapped field on
// Release and Asset is explicitly accounted for against the real GitHub Releases
// API fixture (or listed as an intentional plugin/internal extension not present
// in GitHub payloads), and cleanly unmarshals both real GitHub payloads and
// plugin string-ID payloads.
func TestReleaseAndAssetJSONContractGuard(t *testing.T) {
	t.Parallel()
	var rawRel map[string]any
	if err := json.Unmarshal([]byte(realGitHubReleasePayload), &rawRel); err != nil {
		t.Fatalf("invalid fixture JSON: %v", err)
	}
	rawAssets, ok := rawRel["assets"].([]any)
	if !ok || len(rawAssets) == 0 {
		t.Fatalf("fixture missing assets array")
	}
	rawAsset, ok := rawAssets[0].(map[string]any)
	if !ok {
		t.Fatalf("fixture asset[0] is not an object")
	}

	// Plugin/internal-only JSON keys that do not exist in GitHub Releases API responses.
	allowedNonGitHubReleaseKeys := map[string]bool{}
	allowedNonGitHubAssetKeys := map[string]bool{
		"sha256": true,
	}

	assertStructJSONFieldsCovered := func(typ reflect.Type, upstream map[string]any, allowedExtra map[string]bool) {
		t.Helper()
		for i := 0; i < typ.NumField(); i++ {
			f := typ.Field(i)
			if !f.IsExported() {
				continue
			}
			tag := f.Tag.Get("json")
			if tag == "-" {
				continue
			}
			key := strings.Split(tag, ",")[0]
			if key == "" {
				key = f.Name
			}
			_, inGitHub := upstream[key]
			if !inGitHub && !allowedExtra[key] {
				t.Errorf("%s.%s maps json key %q which is neither in realGitHubReleasePayload nor allowedNonGitHubKeys; "+
					"verify its exact GitHub API type and add it to the real fixture (or use json:\"-\" for internal-only fields)",
					typ.Name(), f.Name, key)
			}
		}
	}

	assertStructJSONFieldsCovered(reflect.TypeOf(Release{}), rawRel, allowedNonGitHubReleaseKeys)
	assertStructJSONFieldsCovered(reflect.TypeOf(Asset{}), rawAsset, allowedNonGitHubAssetKeys)

	var decoded Release
	if err := json.Unmarshal([]byte(realGitHubReleasePayload), &decoded); err != nil {
		t.Fatalf("Release failed to unmarshal complete real GitHub payload: %v", err)
	}
	var nullable Release
	if err := json.Unmarshal([]byte(realGitHubNullableReleasePayload), &nullable); err != nil {
		t.Fatalf("Release failed to unmarshal nullable real GitHub payload: %v", err)
	}
	pluginPayload := `{"id":"plugin-rel-1","tag_name":"v2.0.48","assets":[{"id":"plugin-asset-1","name":"a.zip","browser_download_url":"https://internal.example/a.zip","sha256":"deadbeef"}]}`
	var pluginRel Release
	if err := json.Unmarshal([]byte(pluginPayload), &pluginRel); err != nil {
		t.Fatalf("Release failed to unmarshal plugin update payload: %v", err)
	}
	if pluginRel.ID != "plugin-rel-1" || len(pluginRel.Assets) != 1 || pluginRel.Assets[0].ID != "plugin-asset-1" || pluginRel.Assets[0].SHA256 != "deadbeef" {
		t.Fatalf("unexpected plugin release decode: %+v", pluginRel)
	}
}
