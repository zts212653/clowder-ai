package friends

import (
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	// GroupEventType identifies synced group dialogue messages inside the unified messages timeline.
	GroupEventType = "group_message"
	// GroupAttachmentURLPrefix marks lazy-download encrypted group files in store.Attachment.URL.
	GroupAttachmentURLPrefix = "clowder-group-file://"
)

// GroupMention identifies a specific cat targeted by @owner/cat in a group message.
type GroupMention struct {
	DeviceID  string `json:"deviceId"`
	OwnerName string `json:"ownerName,omitempty"`
	CatID     string `json:"catId,omitempty"`
	CatName   string `json:"catName"`
}

// GroupFileRef carries end-to-end encrypted file metadata inside a group message payload.
type GroupFileRef struct {
	FileID     string `json:"fileId"`
	Transport  string `json:"transport,omitempty"` // "" / "relay" (default) or "lan"
	Name       string `json:"name"`
	MimeType   string `json:"mime"`
	Size       int64  `json:"size"`
	SHA256     string `json:"sha256"`
	FileKeyB64 string `json:"fileKey"`
	NonceB64   string `json:"nonce"`
	IsImage    bool   `json:"isImage,omitempty"`
	IsSticker  bool   `json:"isSticker,omitempty"`
	IsText     bool   `json:"isText,omitempty"`
	Lines      int    `json:"lines,omitempty"`
	LocalPath  string `json:"-"` // populated locally once downloaded & decrypted
	LocalURL   string `json:"-"`
}

// WireMessage is the decrypted JSON payload stored inside relay room_messages.ciphertext.
// Only pure dialogue text, mentions, file refs, and lightweight group metadata ever cross the hub —
// local agent tool traces and thinking steps NEVER leave the host machine.
type WireMessage struct {
	Version      int                 `json:"v"`
	Kind         string              `json:"kind"`                   // "chat" | "rename" | "profile" | "system"
	SenderKind   string              `json:"senderKind,omitempty"`   // "human" | "cat"
	SenderName   string              `json:"senderName,omitempty"`   // human display name
	SenderAvatar string              `json:"senderAvatar,omitempty"` // human avatar (synced on profile/invite/chat)
	CatID        string              `json:"catId,omitempty"`
	CatName      string              `json:"catName,omitempty"`
	CatColor     string              `json:"catColor,omitempty"`
	CatAdapter   string              `json:"catAdapter,omitempty"`
	ReplyTo      string              `json:"replyTo,omitempty"`
	Text         string              `json:"text,omitempty"`
	Mentions     []GroupMention      `json:"mentions,omitempty"`
	Files        []GroupFileRef      `json:"files,omitempty"`
	GroupName    string              `json:"groupName,omitempty"` // populated on kind=="rename"
	SenderCats   []store.CatGroupCat `json:"senderCats,omitempty"`

	// v2 flat end-to-end authentication metadata (ignored cleanly by legacy v1 clients).
	SenderDeviceID string `json:"senderDeviceId,omitempty"`
	SenderSignPub  string `json:"senderSignPub,omitempty"`
	SentAt         string `json:"sentAt,omitempty"`
	SenderSig      string `json:"senderSig,omitempty"`
}

// InvitePayload is encrypted inside sealedInvite so offline invitees auto-join on reconnect.
type InvitePayload struct {
	RoomID      string             `json:"roomId"`
	HubURL      string             `json:"hubUrl"`
	Name        string             `json:"name"`
	RoomKeyB64  string             `json:"roomKey"`
	Epoch       int                `json:"epoch"`
	RoomKind    string             `json:"roomKind,omitempty"` // "direct" | "group" | "" (legacy peer)
	InviterName string             `json:"inviterName"`
	Members     []InviteMemberHint `json:"members,omitempty"`
}

// InviteMemberHint shares known display names, avatars and exposed cats of existing members on invite.
type InviteMemberHint struct {
	DeviceID    string              `json:"deviceId"`
	SignPub     string              `json:"signPub,omitempty"`
	DisplayName string              `json:"displayName,omitempty"`
	Avatar      string              `json:"avatar,omitempty"`
	Cats        []store.CatGroupCat `json:"cats,omitempty"`
}

// WorkingPayload is the decrypted transient status broadcast (never persisted to hub DB).
type WorkingPayload struct {
	DeviceID  string `json:"deviceId"`
	OwnerName string `json:"ownerName"`
	CatID     string `json:"catId,omitempty"`
	CatName   string `json:"catName"`
	Working   bool   `json:"working"`
}

// GroupView is the complete public view of one joined cat group returned to UI/CLI.
type GroupView struct {
	ID                    string                   `json:"id"`
	TopicID               string                   `json:"topicId"`
	HubURL                string                   `json:"hubUrl"`
	Name                  string                   `json:"name"`
	Epoch                 int                      `json:"epoch"`
	LastSyncedSeq         int64                    `json:"lastSyncedSeq"`
	MyCatIDs              []string                 `json:"myCatIds"`
	WakePolicy            store.CatGroupWakePolicy `json:"wakePolicy"`
	IsDirect              bool                     `json:"isDirect,omitempty"`
	Members               []store.CatGroupMember   `json:"members"`
	Working               []WorkingPayload         `json:"working,omitempty"`
	FailedInviteDeviceIDs []string                 `json:"failedInviteDeviceIds,omitempty"`
	CreatedAt             string                   `json:"createdAt"`
	UpdatedAt             string                   `json:"updatedAt"`
}

// GroupSnapshotView is returned by GET /api/v1/groups and pushed via SSE "groups_updated".
type GroupSnapshotView struct {
	MyDeviceID              string      `json:"myDeviceId"`
	HubAvailable            bool        `json:"hubAvailable"`
	PublicRelayDisabled     bool        `json:"publicRelayDisabled,omitempty"`
	PreferDirectFriendTopic bool        `json:"preferDirectFriendTopic,omitempty"`
	Groups                  []GroupView `json:"groups"`
}

// IncomingMessageEvent is passed from groups.Manager to engine for local persistence & @-wake dispatch.
type IncomingMessageEvent struct {
	Group          store.CatGroup
	Members        []store.CatGroupMember
	Seq            int64
	MsgID          string
	SenderDeviceID string
	FromMe         bool
	Wire           WireMessage
	CreatedAt      string
}

// SanitizeFileName strips path separators and unsafe characters from untrusted remote filenames.
func SanitizeFileName(raw string) string {
	return procutil.SanitizeFileName(raw, "file.bin", 96)
}

func sanitizeGroupCats(cats []store.CatGroupCat) []store.CatGroupCat {
	return sanitizeGroupCatsWithBudget(cats, true)
}

func sanitizeGroupCatsWithBudget(cats []store.CatGroupCat, enforceTotal bool) []store.CatGroupCat {
	if len(cats) == 0 {
		return []store.CatGroupCat{}
	}
	out := make([]store.CatGroupCat, 0, len(cats))
	usedBytes := 0
	for _, c := range cats {
		name := sanitizeDisplayLabel(c.Name, 48)
		if name == "" {
			continue
		}
		avatar := sanitizeFriendCatAvatar(c.Avatar)
		if enforceTotal {
			avatar = applyCatAvatarBudget(avatar, &usedBytes)
		}
		out = append(out, store.CatGroupCat{
			ID:      strings.TrimSpace(c.ID),
			Name:    name,
			Color:   sanitizeDisplayLabel(c.Color, 24),
			Avatar:  avatar,
			Adapter: sanitizeDisplayLabel(c.Adapter, 32),
			Model:   sanitizeDisplayLabel(c.Model, 64),
		})
	}
	return out
}

var (
	reGroupFencedCode = regexp.MustCompile("(?s)```.*?```")
	reGroupInlineCode = regexp.MustCompile("`[^`]+`")
	reGroupURL        = regexp.MustCompile(`(?i)https?://\S+`)
	reGroupEmail      = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
)

type groupMentionCandidate struct {
	tokenLower string
	runeLen    int
	mention    GroupMention
}

func stripGroupNonMentionText(text string) string {
	s := reGroupFencedCode.ReplaceAllString(text, " ")
	s = reGroupInlineCode.ReplaceAllString(s, " ")
	s = reGroupURL.ReplaceAllString(s, " ")
	s = reGroupEmail.ReplaceAllString(s, " ")
	return s
}

func isGroupMentionBoundaryBefore(s string, idx int) bool {
	if idx <= 0 {
		return true
	}
	r, _ := utf8.DecodeLastRuneInString(s[:idx])
	return !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '.')
}

func isGroupMentionBoundaryAfter(s string, idx int) bool {
	if idx >= len(s) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(s[idx:])
	return !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '·' || r == '/')
}

func buildGroupMentionCandidates(members []store.CatGroupMember) []groupMentionCandidate {
	catFreq := make(map[string]int)
	for _, mem := range members {
		for _, c := range mem.Cats {
			cname := strings.ToLower(strings.TrimSpace(c.Name))
			if cname != "" {
				catFreq[cname]++
			}
		}
	}

	var candidates []groupMentionCandidate
	seen := make(map[string]struct{})
	addCand := func(tok string, m GroupMention) {
		low := strings.ToLower(strings.TrimSpace(tok))
		if low == "" {
			return
		}
		key := low + "\x00" + m.DeviceID + "\x00" + m.CatID + "\x00" + strings.ToLower(m.CatName)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		candidates = append(candidates, groupMentionCandidate{
			tokenLower: low,
			runeLen:    utf8.RuneCountInString(low),
			mention:    m,
		})
	}

	ownerTags := store.ResolveCatGroupMemberOwnerTags(members)
	for _, mem := range members {
		owner := ownerTags[strings.TrimSpace(mem.DeviceID)]
		if owner == "" {
			owner = strings.TrimSpace(mem.DisplayName)
		}
		for _, c := range mem.Cats {
			cname := strings.TrimSpace(c.Name)
			if cname == "" {
				continue
			}
			m := GroupMention{DeviceID: mem.DeviceID, OwnerName: owner, CatID: c.ID, CatName: cname}
			variants := []string{cname}
			if strings.Contains(cname, " ") {
				variants = append(variants, strings.ReplaceAll(cname, " ", "-"))
			}
			for _, v := range variants {
				if owner != "" {
					addCand(owner+"/"+v, m)
					addCand(owner+"·"+v, m)
				}
				if catFreq[strings.ToLower(cname)] == 1 {
					addCand(v, m)
				}
			}
		}
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].runeLen != candidates[j].runeLen {
			return candidates[i].runeLen > candidates[j].runeLen
		}
		return candidates[i].tokenLower < candidates[j].tokenLower
	})
	return candidates
}

// ParseGroupMentions extracts matching @owner/cat or unique @cat targets from message text.
// Uses longest-match-first with token boundaries and masks code/URL/email spans so prefix names
// (e.g. "斑斑" vs "斑斑·丰") never falsely collide.
func ParseGroupMentions(text string, members []store.CatGroupMember) []GroupMention {
	if !strings.Contains(text, "@") || len(members) == 0 {
		return nil
	}
	candidates := buildGroupMentionCandidates(members)
	if len(candidates) == 0 {
		return nil
	}

	low := strings.ToLower(stripGroupNonMentionText(text))
	var out []GroupMention
	seen := make(map[string]struct{})
	for i := 0; i < len(low); i++ {
		if low[i] != '@' || !isGroupMentionBoundaryBefore(low, i) {
			continue
		}
		rest := low[i+1:]
		for _, cand := range candidates {
			if strings.HasPrefix(rest, cand.tokenLower) && isGroupMentionBoundaryAfter(rest, len(cand.tokenLower)) {
				key := cand.mention.DeviceID + "|" + strings.ToLower(cand.mention.CatName)
				if _, dup := seen[key]; !dup {
					seen[key] = struct{}{}
					out = append(out, cand.mention)
				}
				i += len(cand.tokenLower)
				break
			}
		}
	}
	return out
}

// TextHasExplicitCatMention verifies (defense-in-depth) that text actually contains an explicit
// @<cat> or @<owner>/<cat> / @<owner>·<cat> mention for catName outside code/URL/email spans,
// tolerating arbitrary remote-side friend remarks in the owner prefix while respecting token
// boundaries (so "@Alice/斑斑·丰" never matches "斑斑").
func TextHasExplicitCatMention(text, catName string) bool {
	cname := strings.ToLower(strings.TrimSpace(catName))
	if cname == "" || !strings.Contains(text, "@") {
		return false
	}
	variants := []string{cname}
	if strings.Contains(cname, " ") {
		variants = append(variants, strings.ReplaceAll(cname, " ", "-"))
	}
	low := strings.ToLower(stripGroupNonMentionText(text))
	for i := 0; i < len(low); i++ {
		if low[i] != '@' || !isGroupMentionBoundaryBefore(low, i) {
			continue
		}
		rest := low[i+1:]
		// Check bare @<catName>
		for _, v := range variants {
			if strings.HasPrefix(rest, v) && isGroupMentionBoundaryAfter(rest, len(v)) {
				return true
			}
		}
		// Check @<owner>/<catName> or @<owner>·<catName>. Owner display names may contain
		// internal spaces (e.g. "@Bob Jones/斑斑" or "@Landy 的猫咖/斑斑"), so allow up to 3
		// spaces and 48 runes while breaking on line breaks, another '@', or clause punctuation.
		ownerRunes := 0
		ownerSpaces := 0
		for j, r := range rest {
			if r == '/' || r == '·' {
				afterSep := rest[j+utf8.RuneLen(r):]
				for _, v := range variants {
					if strings.HasPrefix(afterSep, v) && isGroupMentionBoundaryAfter(afterSep, len(v)) {
						return true
					}
				}
				ownerRunes++
				if ownerRunes > 48 {
					break
				}
				continue
			}
			if r == '\n' || r == '\r' || r == '\t' || r == '@' ||
				strings.ContainsRune(",，。！？!?;；:：()（）[]【】", r) {
				break
			}
			if unicode.IsSpace(r) {
				ownerSpaces++
				if ownerSpaces > 3 {
					break
				}
			}
			ownerRunes++
			if ownerRunes > 48 {
				break
			}
		}
	}
	return false
}
