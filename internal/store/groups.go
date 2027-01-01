package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

func normalizeWakePolicy(p CatGroupWakePolicy) CatGroupWakePolicy {
	switch p {
	case GroupWakeAll, GroupWakeFriends, GroupWakeConfirm:
		return p
	default:
		return GroupWakeConfirm
	}
}

// EffectiveGroupWakePolicy enforces the runtime wake policy ceiling: 1:1 direct friend chats
// never allow GroupWakeAll ("anyone including non-friends"), tightening any legacy "all" to "confirm".
func EffectiveGroupWakePolicy(g CatGroup, isDirect bool) CatGroupWakePolicy {
	p := normalizeWakePolicy(g.WakePolicy)
	if isDirect && p == GroupWakeAll {
		return GroupWakeConfirm
	}
	return p
}

// DefaultDirectRoomNameSuffix marks legacy and default 1:1 direct friend room titles.
const DefaultDirectRoomNameSuffix = " 的好友对话"

// IsDefaultDirectRoomName reports whether a room title matches the legacy default 1:1 friend chat title.
func IsDefaultDirectRoomName(name string) bool {
	trimmed := strings.TrimSpace(name)
	return trimmed == "好友对话" || strings.HasSuffix(trimmed, DefaultDirectRoomNameSuffix)
}

// DefaultDirectRoomName constructs the default 1:1 friend room title while preserving
// DefaultDirectRoomNameSuffix within maxRunes so long hostnames or display names never lose
// the suffix when downstream group name truncation runs.
func DefaultDirectRoomName(ownerName string, maxRunes int) string {
	name := strings.TrimSpace(ownerName)
	if name == "" || name == "我的猫咖" {
		return "好友对话"
	}
	if maxRunes > 0 {
		maxPrefix := maxRunes - utf8.RuneCountInString(DefaultDirectRoomNameSuffix)
		if maxPrefix <= 0 {
			return "好友对话"
		}
		if r := []rune(name); len(r) > maxPrefix {
			name = strings.TrimSpace(string(r[:maxPrefix]))
			if name == "" {
				return "好友对话"
			}
		}
	}
	return name + DefaultDirectRoomNameSuffix
}

// ResolveDirectChatPeer is the single backend source of truth deciding whether g is a 1:1 direct
// friend conversation and returning its pinned remote peer device ID.
//   - DirectPeerID == CatGroupModeMulti ("-"): explicitly multi-person cat group (never 1:1).
//   - DirectPeerID == "<peerID>": pinned 1:1 chat; fails closed if ANY device outside {myID, peerID} appears.
//   - DirectPeerID == "": legacy pre-migration row; recognized as 1:1 only when title matches default
//     direct title and live roster is strictly {myID, otherID}.
func ResolveDirectChatPeer(g CatGroup, members []CatGroupMember, myDeviceID string) (string, bool) {
	mode := strings.TrimSpace(g.DirectPeerID)
	if mode == CatGroupModeMulti {
		return "", false
	}
	myID := strings.TrimSpace(myDeviceID)
	unique := make(map[string]struct{}, len(members))
	for _, mem := range members {
		if id := strings.TrimSpace(mem.DeviceID); id != "" {
			unique[id] = struct{}{}
		}
	}
	if mode != "" {
		if len(unique) > 2 {
			return "", false
		}
		if myID != "" {
			for id := range unique {
				if id != myID && id != mode {
					return "", false
				}
			}
		} else if len(unique) > 0 {
			if _, hasPeer := unique[mode]; !hasPeer && len(unique) >= 2 {
				return "", false
			}
		}
		return mode, true
	}
	if !IsDefaultDirectRoomName(g.Name) || len(unique) > 2 {
		return "", false
	}
	if myID == "" {
		return "", len(unique) == 2
	}
	if len(unique) != 2 {
		return "", false
	}
	if _, hasMe := unique[myID]; !hasMe {
		return "", false
	}
	for id := range unique {
		if id != myID {
			return id, true
		}
	}
	return "", false
}

func parseStoreTime(raw string) time.Time {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t
	}
	return time.Time{}
}

func scanCatGroup(scan func(dest ...any) error) (CatGroup, error) {
	var (
		g                      CatGroup
		myCatsRaw, wakeRaw     string
		directPeerRaw          string
		ownerRaw               string
		createdRaw, updatedRaw string
	)
	if err := scan(
		&g.ID, &g.TopicID, &g.HubURL, &g.Name, &g.RoomKeyB64, &g.Epoch,
		&g.LastSyncedSeq, &myCatsRaw, &wakeRaw, &directPeerRaw, &ownerRaw, &createdRaw, &updatedRaw,
	); err != nil {
		return CatGroup{}, err
	}
	g.MyCatIDs = []string{}
	unmarshalJSON(myCatsRaw, &g.MyCatIDs)
	g.WakePolicy = normalizeWakePolicy(CatGroupWakePolicy(wakeRaw))
	g.DirectPeerID = strings.TrimSpace(directPeerRaw)
	g.OwnerDeviceID = strings.TrimSpace(ownerRaw)
	g.CreatedAt = parseStoreTime(createdRaw)
	g.UpdatedAt = parseStoreTime(updatedRaw)
	return g, nil
}

// UpsertCatGroup creates or updates local metadata for a cat group.
func (s *Store) UpsertCatGroup(ctx context.Context, g CatGroup) (CatGroup, error) {
	g.ID = strings.TrimSpace(g.ID)
	if g.ID == "" {
		return CatGroup{}, errors.New("cat group id required")
	}
	if g.Epoch <= 0 {
		g.Epoch = 1
	}
	g.WakePolicy = normalizeWakePolicy(g.WakePolicy)
	if g.MyCatIDs == nil {
		g.MyCatIDs = []string{}
	}
	now := time.Now().UTC()
	if g.CreatedAt.IsZero() {
		g.CreatedAt = now
	}
	g.UpdatedAt = now

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cat_groups (
			id, topic_id, hub_url, name, room_key_b64, epoch,
			last_synced_seq, my_cat_ids_json, wake_policy, direct_peer_id, owner_device_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			topic_id = CASE WHEN excluded.topic_id != '' THEN excluded.topic_id ELSE cat_groups.topic_id END,
			hub_url = CASE WHEN excluded.hub_url != '' THEN excluded.hub_url ELSE cat_groups.hub_url END,
			name = CASE WHEN excluded.name != '' THEN excluded.name ELSE cat_groups.name END,
			room_key_b64 = CASE WHEN excluded.room_key_b64 != '' THEN excluded.room_key_b64 ELSE cat_groups.room_key_b64 END,
			epoch = CASE WHEN excluded.epoch > cat_groups.epoch THEN excluded.epoch ELSE cat_groups.epoch END,
			last_synced_seq = CASE WHEN excluded.last_synced_seq > cat_groups.last_synced_seq THEN excluded.last_synced_seq ELSE cat_groups.last_synced_seq END,
			my_cat_ids_json = excluded.my_cat_ids_json,
			wake_policy = excluded.wake_policy,
			direct_peer_id = CASE WHEN excluded.direct_peer_id != '' THEN excluded.direct_peer_id ELSE cat_groups.direct_peer_id END,
			owner_device_id = CASE WHEN excluded.owner_device_id != '' THEN excluded.owner_device_id ELSE cat_groups.owner_device_id END,
			updated_at = excluded.updated_at
	`,
		g.ID, strings.TrimSpace(g.TopicID), strings.TrimSpace(g.HubURL), strings.TrimSpace(g.Name),
		strings.TrimSpace(g.RoomKeyB64), g.Epoch, g.LastSyncedSeq,
		marshalJSON(g.MyCatIDs, "[]"), string(g.WakePolicy), strings.TrimSpace(g.DirectPeerID),
		strings.TrimSpace(g.OwnerDeviceID),
		formatSortableTimestamp(g.CreatedAt), formatSortableTimestamp(g.UpdatedAt),
	)
	if err != nil {
		return CatGroup{}, err
	}
	return s.GetCatGroup(ctx, g.ID)
}

// GetCatGroup fetches one cat group by its room ID.
func (s *Store) GetCatGroup(ctx context.Context, id string) (CatGroup, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, topic_id, hub_url, name, room_key_b64, epoch,
		       last_synced_seq, my_cat_ids_json, wake_policy, direct_peer_id, owner_device_id, created_at, updated_at
		FROM cat_groups WHERE id = ?
	`, strings.TrimSpace(id))
	return scanCatGroup(row.Scan)
}

// GetCatGroupByTopicID fetches the cat group bound to a local topic ID.
func (s *Store) GetCatGroupByTopicID(ctx context.Context, topicID string) (CatGroup, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, topic_id, hub_url, name, room_key_b64, epoch,
		       last_synced_seq, my_cat_ids_json, wake_policy, direct_peer_id, owner_device_id, created_at, updated_at
		FROM cat_groups WHERE topic_id = ?
	`, strings.TrimSpace(topicID))
	return scanCatGroup(row.Scan)
}

// ListCatGroups returns all locally joined cat groups ordered by recent update.
func (s *Store) ListCatGroups(ctx context.Context) ([]CatGroup, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, topic_id, hub_url, name, room_key_b64, epoch,
		       last_synced_seq, my_cat_ids_json, wake_policy, direct_peer_id, owner_device_id, created_at, updated_at
		FROM cat_groups ORDER BY updated_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CatGroup, 0)
	for rows.Next() {
		g, err := scanCatGroup(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// UpdateCatGroupOwner updates the cached owner device ID synced from the hub.
func (s *Store) UpdateCatGroupOwner(ctx context.Context, groupID, ownerDeviceID string) error {
	ownerDeviceID = strings.TrimSpace(ownerDeviceID)
	if ownerDeviceID == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE cat_groups
		SET owner_device_id = ?, updated_at = ?
		WHERE id = ? AND owner_device_id != ?
	`, ownerDeviceID, formatSortableTimestamp(time.Now().UTC()), strings.TrimSpace(groupID), ownerDeviceID)
	return err
}

// UpdateCatGroupSyncSeq monotonically advances the synced sequence cursor for a group.
func (s *Store) UpdateCatGroupSyncSeq(ctx context.Context, groupID string, seq int64) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE cat_groups
		SET last_synced_seq = CASE WHEN ? > last_synced_seq THEN ? ELSE last_synced_seq END,
		    updated_at = ?
		WHERE id = ?
	`, seq, seq, formatSortableTimestamp(time.Now().UTC()), strings.TrimSpace(groupID))
	return err
}

// UpdateCatGroupTopicID rebinds a cat group to topicID when its stored topic_id differs.
// Returns updated=true when an existing cat_groups row was updated.
func (s *Store) UpdateCatGroupTopicID(ctx context.Context, groupID, topicID string) (bool, error) {
	groupID = strings.TrimSpace(groupID)
	topicID = strings.TrimSpace(topicID)
	if groupID == "" || topicID == "" {
		return false, nil
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE cat_groups
		SET topic_id = ?, updated_at = ?
		WHERE id = ? AND topic_id != ?
	`, topicID, formatSortableTimestamp(time.Now().UTC()), groupID, topicID)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// DeleteCatGroup removes a local cat group record and cascades to its members.
func (s *Store) DeleteCatGroup(ctx context.Context, groupID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM cat_groups WHERE id = ?`, strings.TrimSpace(groupID))
	return err
}

type sqlExecer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func execCatGroupMemberUpsert(ctx context.Context, exec sqlExecer, m CatGroupMember, fromRoster bool) error {
	m.GroupID = strings.TrimSpace(m.GroupID)
	m.DeviceID = strings.TrimSpace(m.DeviceID)
	if m.GroupID == "" || m.DeviceID == "" {
		return errors.New("group id and device id required")
	}
	if m.Cats == nil {
		m.Cats = []CatGroupCat{}
	}
	joined := m.JoinedAt
	if joined.IsZero() {
		joined = time.Now().UTC()
	}
	_, err := exec.ExecContext(ctx, `
		INSERT INTO cat_group_members (group_id, device_id, sign_pub, display_name, avatar, cats_json, online, joined_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(group_id, device_id) DO UPDATE SET
			sign_pub = CASE WHEN excluded.sign_pub != '' THEN excluded.sign_pub ELSE cat_group_members.sign_pub END,
			display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE cat_group_members.display_name END,
			avatar = CASE WHEN ? = 1 OR excluded.avatar != '' THEN excluded.avatar ELSE cat_group_members.avatar END,
			cats_json = CASE WHEN ? = 1 OR excluded.cats_json != '[]' THEN excluded.cats_json ELSE cat_group_members.cats_json END,
			online = CASE WHEN ? = 1 THEN MAX(cat_group_members.online, excluded.online) ELSE excluded.online END,
			joined_at = CASE WHEN ? = 1 THEN excluded.joined_at ELSE cat_group_members.joined_at END
	`, m.GroupID, m.DeviceID, strings.TrimSpace(m.SignPub), strings.TrimSpace(m.DisplayName),
		SanitizeUserAvatarLenient(m.Avatar), marshalJSON(m.Cats, "[]"), boolToInt(m.Online), formatSortableTimestamp(joined),
		boolToInt(m.ReplaceAvatar), boolToInt(m.ReplaceCats), boolToInt(fromRoster), boolToInt(fromRoster && !m.JoinedAt.IsZero()))
	return err
}

// UpsertCatGroupMember inserts or updates one member entry inside a cat group.
func (s *Store) UpsertCatGroupMember(ctx context.Context, m CatGroupMember) error {
	return execCatGroupMemberUpsert(ctx, s.db, m, false)
}

// ReplaceCatGroupMembers atomically removes departed devices and merges the relay
// roster without reading a stale copy of a continuing member's profile.
func (s *Store) ReplaceCatGroupMembers(ctx context.Context, groupID string, roster []CatGroupMember) error {
	groupID = strings.TrimSpace(groupID)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	args := []any{groupID}
	for _, member := range roster {
		member.GroupID = groupID
		member.DeviceID = strings.TrimSpace(member.DeviceID)
		if member.DeviceID == "" {
			continue
		}
		if err := execCatGroupMemberUpsert(ctx, tx, member, true); err != nil {
			return err
		}
		args = append(args, member.DeviceID)
	}
	query := "DELETE FROM cat_group_members WHERE group_id = ?"
	if len(args) > 1 {
		query += " AND device_id NOT IN (" + placeholders(len(args)-1) + ")"
	}
	if _, err := tx.ExecContext(ctx, query, args...); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) queryCatGroupMembers(ctx context.Context, where string, args ...any) ([]CatGroupMember, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT group_id, device_id, sign_pub, display_name, avatar, cats_json, online, joined_at
		FROM cat_group_members `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CatGroupMember, 0)
	for rows.Next() {
		var (
			m         CatGroupMember
			catsRaw   string
			onlineInt int
			joinedRaw string
		)
		if err := rows.Scan(&m.GroupID, &m.DeviceID, &m.SignPub, &m.DisplayName, &m.Avatar, &catsRaw, &onlineInt, &joinedRaw); err != nil {
			return nil, err
		}
		m.Cats = []CatGroupCat{}
		unmarshalJSON(catsRaw, &m.Cats)
		m.Online = onlineInt != 0
		m.JoinedAt = parseStoreTime(joinedRaw)
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListAllCatGroupMembers loads members for all cat groups in a single query, keyed by group_id.
func (s *Store) ListAllCatGroupMembers(ctx context.Context) (map[string][]CatGroupMember, error) {
	all, err := s.queryCatGroupMembers(ctx, `ORDER BY group_id ASC, joined_at ASC`)
	if err != nil {
		return nil, err
	}
	out := make(map[string][]CatGroupMember)
	for _, m := range all {
		out[m.GroupID] = append(out[m.GroupID], m)
	}
	return out, nil
}

// ListCatGroupMembers returns all members for a given group.
func (s *Store) ListCatGroupMembers(ctx context.Context, groupID string) ([]CatGroupMember, error) {
	return s.queryCatGroupMembers(ctx, `WHERE group_id = ? ORDER BY joined_at ASC`, strings.TrimSpace(groupID))
}

// UpdateCatGroupMemberOnline updates the online bit for a device across all joined groups
// and reports whether any member row actually changed state.
func (s *Store) UpdateCatGroupMemberOnline(ctx context.Context, deviceID string, online bool) (bool, error) {
	onlineInt := 0
	if online {
		onlineInt = 1
	}
	res, err := s.db.ExecContext(ctx, `UPDATE cat_group_members SET online = ? WHERE device_id = ? AND online != ?`, onlineInt, strings.TrimSpace(deviceID), onlineInt)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// HasGroupSeqMessage checks whether a remote group message seq or global msgId has already been
// persisted to topicID (local auto-wake replies carry auth=auto in topicKey but still backfill externalId).
func (s *Store) HasGroupSeqMessage(ctx context.Context, topicID string, seq int64, externalID string) (bool, error) {
	tid := strings.TrimSpace(topicID)
	ext := strings.TrimSpace(externalID)
	if tid == "" || (seq <= 0 && ext == "") {
		return false, nil
	}
	key := fmt.Sprintf("group_seq:%d", seq)
	var exists int
	err := s.db.QueryRowContext(ctx, `
		SELECT 1 FROM messages
		WHERE topic_id = ? AND json_valid(event_meta_json) AND (
			(? > 0 AND json_extract(event_meta_json, '$.topicKey') = ?)
			OR (? != '' AND json_extract(event_meta_json, '$.externalId') = ?)
		)
		LIMIT 1
	`, tid, seq, key, ext, ext).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// ResolveCatGroupMemberOwnerTags returns a collision-free @-mention owner tag for each member DeviceID.
// Unambiguous display names stay clean (e.g. "小明"), while duplicate display names across distinct
// devices (e.g. two hosts still using "我的猫咖") get a short 4-char device suffix ("我的猫咖-121d").
func ResolveCatGroupMemberOwnerTags(members []CatGroupMember) map[string]string {
	baseByDevice := make(map[string]string, len(members))
	freq := make(map[string]int, len(members))
	for _, m := range members {
		dev := strings.TrimSpace(m.DeviceID)
		if dev == "" {
			continue
		}
		if _, seen := baseByDevice[dev]; seen {
			continue
		}
		base := strings.TrimSpace(m.DisplayName)
		if base == "" {
			if len(dev) > 8 {
				base = dev[:8]
			} else {
				base = dev
			}
		}
		baseByDevice[dev] = base
		freq[strings.ToLower(base)]++
	}
	out := make(map[string]string, len(baseByDevice))
	for dev, base := range baseByDevice {
		if freq[strings.ToLower(base)] > 1 {
			suffix := dev
			if len(suffix) > 4 {
				suffix = suffix[:4]
			}
			out[dev] = base + "-" + suffix
		} else {
			out[dev] = base
		}
	}
	return out
}

// UpdateMessageAttachments replaces the attachments JSON on an existing message (used after lazy decrypting a group file).
func (s *Store) UpdateMessageAttachments(ctx context.Context, messageID string, attachments []Attachment) error {
	if attachments == nil {
		attachments = []Attachment{}
	}
	id := strings.TrimSpace(messageID)
	if _, err := s.db.ExecContext(ctx, `
		UPDATE messages SET attachments_json = ?, updated_at = ? WHERE id = ?
	`, marshalJSON(attachments, "[]"), formatSortableTimestamp(time.Now().UTC()), id); err != nil {
		return err
	}
	return s.refreshTopicPreviewByMessageID(ctx, id)
}

// UpdateMessageEventMeta updates the event_meta_json column on an existing message
// (used when a running group turn is steered by an external auto-wake before producing output,
// and to backfill the room message ID after a reply is sent). Leaves updated_at, the settle time, alone.
func (s *Store) UpdateMessageEventMeta(ctx context.Context, messageID string, meta *EventMeta) error {
	raw := ""
	if meta != nil {
		raw = marshalJSON(meta, "")
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE messages SET event_meta_json = ? WHERE id = ?
	`, raw, strings.TrimSpace(messageID))
	return err
}

// FindGroupMessageByQuote resolves a cross-host group MessageQuote (matching EventMeta.ExternalID
// first, then EventMeta.TopicKey == "group_seq:<seq>") to a local message inside topicID.
// When GroupMsgID is set and not found by ExternalID, a group_seq fallback is only accepted for
// legacy rows without an ExternalID so a mismatched global ID never binds to an unrelated message.
func (s *Store) FindGroupMessageByQuote(ctx context.Context, topicID string, q MessageQuote) (Message, error) {
	tid := strings.TrimSpace(topicID)
	if tid == "" {
		return Message{}, ErrNotFound
	}
	gid := strings.TrimSpace(q.GroupMsgID)
	if gid != "" {
		msg, err := s.querySingleMessage(ctx, s.db, func(cols string) string {
			return `SELECT ` + cols + ` FROM messages WHERE topic_id = ? AND json_valid(event_meta_json) AND json_extract(event_meta_json, '$.externalId') = ? LIMIT 1`
		}, tid, gid)
		if err == nil {
			return msg, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return Message{}, err
		}
	}
	if q.Seq > 0 {
		key := fmt.Sprintf("group_seq:%d", q.Seq)
		msg, err := s.querySingleMessage(ctx, s.db, func(cols string) string {
			return `SELECT ` + cols + ` FROM messages WHERE topic_id = ? AND json_valid(event_meta_json) AND json_extract(event_meta_json, '$.topicKey') = ? LIMIT 1`
		}, tid, key)
		if err == nil {
			if gid != "" && msg.EventMeta != nil {
				if existing := strings.TrimSpace(msg.EventMeta.ExternalID); existing != "" && existing != gid {
					return Message{}, ErrNotFound
				}
			}
			return msg, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return Message{}, err
		}
	}
	return Message{}, ErrNotFound
}
