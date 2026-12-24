package migration

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// makeMinimalVP8LWebP builds a structurally valid RIFF/WEBP/VP8L container (1x1 lossless with non-empty payload).
func makeMinimalVP8LWebP(payloadExtra int) []byte {
	// 5-byte VP8L header: signature 0x2f + 0x00000000 (width=1, height=1, alpha=0, version=0)
	vp8lData := make([]byte, 10+payloadExtra)
	vp8lData[0] = 0x2f
	if len(vp8lData)%2 == 1 {
		vp8lData = append(vp8lData, 0)
	}
	riffPayload := uint32(4 + 8 + len(vp8lData))
	buf := make([]byte, 0, 8+riffPayload)
	buf = append(buf, "RIFF"...)
	buf = binary.LittleEndian.AppendUint32(buf, riffPayload)
	buf = append(buf, "WEBP"...)
	buf = append(buf, "VP8L"...)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(vp8lData)))
	buf = append(buf, vp8lData...)
	return buf
}

func TestTemplateOnlyHasZeroUserCats(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(root, "project", "cat-template.json"), `{"breeds":[{"id":"ragdoll","displayName":"布偶猫","variants":[{"id":"v1","catId":"c1"}]}]}`)
	put(t, filepath.Join(cafe, "user-preferences.json"), `{}`)

	got := Detect(root)
	if len(got) != 1 {
		t.Fatalf("expected 1 source, got %+v", got)
	}
	if got[0].Counts["cats"] != 0 || len(got[0].Summary.Cats) != 0 {
		t.Fatalf("template-only install must report 0 user cats, got count=%d cats=%+v", got[0].Counts["cats"], got[0].Summary.Cats)
	}
}

func TestCatDeltaMergeTopLevelRosterDesktopProfilesAndFieldProjection(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	active := root
	cafe := filepath.Join(active, "project", ".cat-cafe")
	put(t, filepath.Join(active, "project", "cat-template.json"), `{
		"breeds": [
			{
				"id": "ragdoll",
				"catId": "ragdoll-main",
				"relationshipKey": "ragdoll",
				"defaultVariantId": "v-inherit",
				"name": "布偶猫模板名",
				"displayName": "布偶猫",
				"nickname": "宪宪",
				"color": {"primary": "#9B7EBD", "secondary": "#E8DFF5"},
				"roleDescription": "主架构师",
				"caution": "`+strings.Repeat("注意", 90)+`",
				"restrictions": ["严禁改无关文件"],
				"variants": [
					{"id": "v-inherit", "catId": "c1", "defaultModel": "claude-opus-4-6", "personality": "温柔有主见", "strengths": ["architecture"]},
					{"id": "v-null", "catId": "c2", "nickname": null, "caution": null, "restrictions": [], "color": {"primary": "#112233"}},
					{"id": "v-backfill", "catId": "c-backfill", "displayName": "回补猫", "relationshipKey": "sol"},
					{"id": "v-deleted", "catId": "c-del", "displayName": "已删除回补"},
					{"id": "v-occupied", "catId": "c1", "displayName": "身份已占用"},
					{"id": "v-skip", "catId": "c-other", "displayName": "不应回补"}
				]
			},
			{
				"id": "template-only-breed",
				"displayName": "模板独有",
				"variants": [{"id": "to1", "catId": "to-cat"}]
			}
		]
	}`)
	// Real legacy schema: roster lives at top level of cat-catalog.json.
	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"breeds": [
			{
				"id": "ragdoll",
				"variants": [
					{"id": "v-inherit", "catId": "c1", "clientId": "anthropic", "mentionPatterns": ["@c1"]},
					{"id": "v-null", "catId": "c2", "clientId": "anthropic", "nickname": null, "caution": null, "restrictions": [], "color": {"primary": "#112233"}}
				]
			}
		],
		"roster": {
			"c1": {"family": "ragdoll", "evaluation": "稳重可靠"},
			"c-backfill": {"family": "ragdoll"},
			"c-del": {"family": "ragdoll"},
			"c-other": {"family": "siamese"}
		},
		"templateVariantTombstones": {
			"ragdoll\u001fv-deleted\u001fc-del": {"breedId": "ragdoll", "variantId": "v-deleted", "catId": "c-del", "deletedAt": "2026-12-01T00:00:00Z"}
		}
	}`)
	// Desktop profile dir: Active/data/profiles/<owner>/...
	put(t, filepath.Join(active, "data", "profiles", "c1", "capsule.md"), "喜欢简洁结论\nAPI_KEY=sk-secret-must-redact")
	put(t, filepath.Join(active, "data", "profiles", "c1", "operator-capsule.md"), "旧版胶囊不应复活")
	put(t, filepath.Join(active, "data", "profiles", "c1", "relationship", "ragdoll-primer.md"), "c1 专属默契")
	// Unrelated second owner with same primer name MUST NOT leak into c1 or v-backfill.
	put(t, filepath.Join(active, "data", "profiles", "other-owner", "capsule.md"), "他人胶囊")
	put(t, filepath.Join(active, "data", "profiles", "other-owner", "relationship", "ragdoll-primer.md"), "他人默契")
	put(t, filepath.Join(active, "data", "profiles", "other-owner", "relationship", "sol-primer.md"), "他人 sol 默契")

	det := Detect(root)
	if len(det) != 1 || det[0].Kind != "desktop" || det[0].Counts["cats"] != 3 {
		t.Fatalf("expected desktop source with 3 cats (v-inherit, v-null, v-backfill), got %+v", det)
	}
	byID := map[string]CatSummary{}
	for _, c := range det[0].Summary.Cats {
		byID[c.VariantID] = c
	}

	inh := byID["v-inherit"]
	if inh.Nickname != "宪宪" || inh.Color != "#9B7EBD" || inh.Model != "claude-opus-4-6" {
		t.Fatalf("unexpected v-inherit: %+v", inh)
	}
	if inh.Name != "布偶猫模板名" || inh.DisplayName != "布偶猫" {
		t.Fatalf("name and displayName should follow role-projection.ts: name=%q displayName=%q", inh.Name, inh.DisplayName)
	}
	if inh.Evaluation != "稳重可靠" || (inh.Profile != nil && inh.Profile.Moments != "") {
		t.Fatalf("roster evaluation must stay in Evaluation field, not Moments: %+v", inh)
	}
	if inh.Profile == nil || !strings.HasPrefix(inh.Profile.Cautions, "限制：严禁改无关文件") {
		t.Fatalf("hard restrictions must appear before caution so truncation preserves them: %+v", inh.Profile)
	}

	// v-null inherits personality from default variant v-inherit, NOT strengths.
	vn := byID["v-null"]
	if !vn.NicknameCleared || vn.Nickname != "" || vn.Color != "#112233" {
		t.Fatalf("expected explicit null nickname cleared and atomic color replace, got %+v", vn)
	}
	if vn.Profile == nil || vn.Profile.Personality != "温柔有主见" || vn.Profile.Cautions != "" || vn.Profile.Strengths != "" {
		t.Fatalf("expected default variant personality inheritance without strengths leak: %+v", vn.Profile)
	}

	// Backfilled variant keeps its own relationshipKey ("sol") and name priority (variant.displayName before breed.name).
	if byID["v-backfill"].RelationshipKey != "sol" || byID["v-backfill"].Name != "回补猫" {
		t.Fatalf("expected variant relationshipKey=sol and name=回补猫, got %+v", byID["v-backfill"])
	}
	for _, forbidden := range []string{"v-skip", "v-deleted", "v-occupied", "to1"} {
		if _, ok := byID[forbidden]; ok {
			t.Fatalf("variant %s must not be imported", forbidden)
		}
	}

	// Multi-owner ambiguity: NEVER infer owner == catID; do not auto-attach profile files to any cat.
	if len(inh.ProfileFiles) != 0 || len(byID["v-backfill"].ProfileFiles) != 0 {
		t.Fatalf("multi-owner profiles must not auto-bind to cats: c1=%+v backfill=%+v", inh.ProfileFiles, byID["v-backfill"].ProfileFiles)
	}

	// Opt-in --include-profiles still exposes top-level sanitized profile excerpts.
	withProf := DetectWithOptions(root, DetectOptions{IncludeProfiles: true})
	var foundCapsule bool
	for _, pf := range withProf[0].Summary.ProfileFiles {
		if pf.Kind == "operator-capsule" {
			t.Fatal("legacy operator-capsule.md must not resurrect alongside capsule.md")
		}
		if pf.Kind == "capsule" && pf.Owner == "c1" {
			foundCapsule = true
			if strings.Contains(pf.Excerpt, "sk-secret") || !strings.Contains(pf.Excerpt, "喜欢简洁结论") {
				t.Fatalf("unexpected sanitized excerpt: %q", pf.Excerpt)
			}
		}
	}
	if !foundCapsule {
		t.Fatal("expected c1 capsule profile file")
	}

	// memberInitialization: user_selected_v1 must disable all template backfill.
	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"memberInitialization": "user_selected_v1",
		"breeds": [{
			"id": "ragdoll",
			"variants": [{"id": "v-inherit", "catId": "c1", "clientId": "anthropic"}]
		}],
		"roster": {
			"c1": {"family": "ragdoll"},
			"c-backfill": {"family": "ragdoll"}
		}
	}`)
	userSel := Detect(root)
	if len(userSel) != 1 || userSel[0].Counts["cats"] != 1 {
		t.Fatalf("user_selected_v1 must block backfill, expected 1 cat, got %+v", userSel)
	}
}

func TestImplicitAliasBlocksTemplateBackfill(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(root, "project", "cat-template.json"), `{
		"breeds": [{
			"id": "ragdoll",
			"defaultVariantId": "opus-default",
			"mentionPatterns": ["@ragdoll"],
			"variants": [
				{"id": "opus-default", "catId": "opus", "clientId": "anthropic"},
				{"id": "fable-5-tpl", "catId": "fable-5", "clientId": "anthropic", "mentionPatterns": ["@fable5"]}
			]
		}]
	}`)
	// Custom non-default variant with catId="fable5" omits mentionPatterns -> implicitly occupies "@fable5".
	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"breeds": [{
			"id": "ragdoll",
			"variants": [
				{"id": "opus-default", "catId": "opus", "clientId": "anthropic"},
				{"id": "custom-fable5", "catId": "fable5", "clientId": "anthropic"}
			]
		}],
		"roster": {
			"opus": {"family": "ragdoll"},
			"fable5": {"family": "ragdoll"},
			"fable-5": {"family": "ragdoll"}
		}
	}`)
	det := Detect(root)
	if len(det) != 1 || det[0].Counts["cats"] != 2 {
		t.Fatalf("implicit @fable5 alias must block template fable-5 backfill (want 2 cats), got %+v", det)
	}
}

func TestLegacyBuiltinAvatarsAndAirFamilyWhitelist(t *testing.T) {
	t.Parallel()
	if len(LegacyBuiltinAvatars) != 25 {
		t.Fatalf("expected 25 legacy builtin avatar mappings, got %d", len(LegacyBuiltinAvatars))
	}
	publicDir := filepath.Join("..", "..", "web", "public")
	for src, m := range LegacyBuiltinAvatars {
		full := filepath.Join(publicDir, filepath.FromSlash(strings.TrimPrefix(m.Target, "/")))
		if info, err := os.Stat(full); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("avatar mapping %q -> %q missing at %s: %v", src, m.Target, full, err)
		}
	}
	for p := range airFamilyAvatars {
		full := filepath.Join(publicDir, filepath.FromSlash(strings.TrimPrefix(p, "/")))
		if info, err := os.Stat(full); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("airFamilyAvatars entry %q missing at %s: %v", p, full, err)
		}
	}
	if !LegacyBuiltinAvatars["/avatars/gpt52.png"].Approx || !LegacyBuiltinAvatars["/avatars/sliced-finial/codex_box.png"].Approx {
		t.Fatal("expected approx flags on gpt52.png and codex_box.png")
	}
	// Direct Air family avatar selected by user (not in legacy template map) must resolve as builtin.
	mapped, status, _ := resolveCatAvatar(Source{}, "/avatars/family/opus.webp")
	if mapped != "/avatars/family/opus.webp" || status != AvatarStatusBuiltin {
		t.Fatalf("expected /avatars/family/opus.webp to resolve as builtin, got mapped=%q status=%q", mapped, status)
	}
	// Legacy .png family avatar path maps transparently to its .webp asset.
	mapped, status, _ = resolveCatAvatar(Source{}, "/avatars/family/opus.png")
	if mapped != "/avatars/family/opus.webp" || status != AvatarStatusBuiltin {
		t.Fatalf("expected legacy /avatars/family/opus.png to map to .webp builtin, got mapped=%q status=%q", mapped, status)
	}
}

func TestSkillClassification57ExactCounts(t *testing.T) {
	t.Parallel()
	total := len(officialSkillsOptional) + len(officialSkillsLegacy) + len(officialSkillsBlocked)
	if len(officialSkillsOptional) != 20 || len(officialSkillsLegacy) != 15 || len(officialSkillsBlocked) != 22 || total != 57 {
		t.Fatalf("unexpected bucket sizes: opt=%d legacy=%d blocked=%d total=%d",
			len(officialSkillsOptional), len(officialSkillsLegacy), len(officialSkillsBlocked), total)
	}
	for name := range officialSkillsOptional {
		if officialSkillsLegacy[name] || officialSkillsBlocked[name] {
			t.Fatalf("duplicate skill %q in buckets", name)
		}
	}
	for name := range officialSkillsLegacy {
		if officialSkillsBlocked[name] {
			t.Fatalf("duplicate skill %q in legacy & blocked", name)
		}
	}

	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	officialDir := filepath.Join(root, "project", "cat-cafe-skills")
	for name := range officialSkillsOptional {
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	for name := range officialSkillsLegacy {
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	skippedOne := false
	for name := range officialSkillsBlocked {
		if !skippedOne {
			skippedOne = true
			continue
		}
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	put(t, filepath.Join(cafe, "skills", "my-custom-skill", "SKILL.md"), "# custom")
	put(t, filepath.Join(cafe, "user-preferences.json"), `{}`)

	det := Detect(root)
	if len(det) != 1 {
		t.Fatalf("expected 1 source, got %+v", det)
	}
	c := det[0].Counts
	if c["skills"] != 1 || c["skillsOptional"] != 20 || c["skillsSkipped"] != 36 {
		t.Fatalf("unexpected skill counts: %+v", c)
	}
}

func TestMCPAntiResurrectionUnresolvedAndOverlap(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(cafe, "capabilities.json"), `{
		"version": 2,
		"capabilities": [
			{"id": "disabled-ext", "type": "mcp", "source": "external", "enabled": true, "globalEnabled": false},
			{"id": "plugin-ext", "type": "mcp", "source": "plugin", "enabled": true},
			{"id": "cat-cafe-internal", "type": "mcp", "source": "cat-cafe", "enabled": true},
			{"id": "clowder-memory", "type": "mcp", "source": "external", "enabled": true},
			{"id": "magpie-memory", "type": "mcp", "source": "external", "enabled": true, "mcpServer": {"env": {"SECRET": "top-secret"}}},
			{"id": "magpie-artifacts", "type": "mcp", "source": "external", "enabled": true},
			{"id": "pencil", "type": "mcp", "source": "external", "enabled": true},
			{"id": "custom-mcp", "type": "mcp", "source": "external", "enabled": true}
		]
	}`)
	put(t, filepath.Join(cafe, "mcp-resolved.json"), `{
		"disabled-ext": {"command": "node", "args": ["srv.js"]},
		"plugin-ext": {"command": "node", "args": ["p.js"]},
		"pencil": {"status": "unresolved", "resolver": "pencil"},
		"only-resolved": {"command": "npx", "args": ["tool"], "env": {"TOKEN": "secret-token"}}
	}`)

	det := Detect(root)
	if len(det) != 1 {
		t.Fatalf("expected 1 source, got %+v", det)
	}
	c := det[0].Counts
	if c["mcps"] != 1 || c["mcpsOptional"] != 4 || c["mcpsSkipped"] != 4 {
		t.Fatalf("unexpected MCP counts: rec=%d opt=%d skip=%d items=%+v",
			c["mcps"], c["mcpsOptional"], c["mcpsSkipped"], det[0].Summary.MCPItems)
	}
	if !slices.Equal(det[0].Summary.MCPs, []string{"custom-mcp"}) {
		t.Fatalf("unexpected recommended MCPs: %+v", det[0].Summary.MCPs)
	}
	raw, _ := json.Marshal(det)
	if strings.Contains(string(raw), "top-secret") || strings.Contains(string(raw), "secret-token") {
		t.Fatal("leaked MCP secret")
	}
}

func TestPrepareCatAvatarResizeWebPAndCanon(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	uploads := filepath.Join(root, "uploads")
	if err := os.MkdirAll(uploads, 0700); err != nil {
		t.Fatal(err)
	}

	img := image.NewNRGBA(image.Rect(0, 0, 320, 240))
	for y := range 240 {
		for x := range 320 {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 180, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "avatar-jpg.jpg"), jpgBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}

	alphaImg := image.NewNRGBA(image.Rect(0, 0, 200, 200))
	alphaImg.SetNRGBA(10, 10, color.NRGBA{R: 120, G: 80, B: 200, A: 128})
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, alphaImg); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "avatar-png.png"), pngBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(uploads, "avatar-small.webp"), makeMinimalVP8LWebP(32), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "avatar-big.webp"), makeMinimalVP8LWebP(60*1024), 0600); err != nil {
		t.Fatal(err)
	}
	// 20-byte zero-length VP8L empty shell MUST be rejected.
	emptyVP8L := append([]byte("RIFF\x0c\x00\x00\x00WEBPVP8L"), 0, 0, 0, 0)
	if err := os.WriteFile(filepath.Join(uploads, "avatar-corrupt.webp"), emptyVP8L, 0600); err != nil {
		t.Fatal(err)
	}

	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"breeds": [{
			"id": "test",
			"variants": [
				{"id": "j", "catId": "j", "avatar": "/uploads/avatar-jpg.jpg"},
				{"id": "p", "catId": "p", "avatar": "/uploads/avatar-png.png"},
				{"id": "ws", "catId": "ws", "avatar": "/uploads/avatar-small.webp"},
				{"id": "wb", "catId": "wb", "avatar": "/uploads/avatar-big.webp"},
				{"id": "wc", "catId": "wc", "avatar": "/uploads/avatar-corrupt.webp"},
				{"id": "fam", "catId": "fam", "avatar": "/avatars/family/opus.png"},
				{"id": "cn", "catId": "cn", "avatar": "/api/cats/abc/avatar"},
				{"id": "tr", "catId": "tr", "avatar": "/uploads/../secret.png"}
			]
		}]
	}`)

	jPrep, err := PrepareCatAvatar(root, "j")
	if err != nil || jPrep.Status != AvatarStatusUpload || jPrep.Width != 160 || jPrep.Height != 160 || len(jPrep.DataURL) > MaxAvatarDataURLBytes {
		t.Fatalf("unexpected jpeg prep: err=%v prep=%+v", err, jPrep)
	}
	pPrep, err := PrepareCatAvatar(root, "p")
	if err != nil || pPrep.Status != AvatarStatusUpload || pPrep.Width != 160 || pPrep.Height != 160 || len(pPrep.DataURL) > MaxAvatarDataURLBytes {
		t.Fatalf("unexpected png prep: err=%v prep=%+v", err, pPrep)
	}
	wsPrep, err := PrepareCatAvatar(root, "ws")
	if err != nil || wsPrep.Status != AvatarStatusUpload || !strings.HasPrefix(wsPrep.DataURL, "data:image/webp;base64,") {
		t.Fatalf("unexpected small webp prep: err=%v prep=%+v", err, wsPrep)
	}
	wbPrep, err := PrepareCatAvatar(root, "wb")
	if err != nil || wbPrep.Status != AvatarStatusWebPLrg || wbPrep.DataURL != "" {
		t.Fatalf("unexpected oversized webp prep: err=%v prep=%+v", err, wbPrep)
	}
	if _, err := PrepareCatAvatar(root, "wc"); err == nil {
		t.Fatal("expected corrupted webp to fail validation")
	}
	famPrep, err := PrepareCatAvatar(root, "fam")
	if err != nil || famPrep.Status != AvatarStatusBuiltin || famPrep.DataURL != "/avatars/family/opus.webp" {
		t.Fatalf("unexpected Air family avatar prep: err=%v prep=%+v", err, famPrep)
	}
	cnPrep, err := PrepareCatAvatar(root, "cn")
	if err != nil || cnPrep.Status != AvatarStatusCanon || cnPrep.DataURL != "" {
		t.Fatalf("unexpected canon prep: err=%v prep=%+v", err, cnPrep)
	}
	if _, err := PrepareCatAvatar(root, "tr"); err == nil {
		t.Fatal("expected traversal avatar path to fail")
	}
}

func TestRedactDataURLs(t *testing.T) {
	t.Parallel()
	raw := `{"id":"a1","avatar":"data:image/png;base64,` + strings.Repeat("A", 120) + `"}`
	out := RedactDataURLs(raw)
	if strings.Contains(out, strings.Repeat("A", 120)) || !strings.Contains(out, "[data-image-redacted:") {
		t.Fatalf("expected base64 redacted, got %s", out)
	}
}
