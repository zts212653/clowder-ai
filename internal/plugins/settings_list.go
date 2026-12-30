package plugins

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"time"
)

var validSettingItemIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

const (
	settingListIDKey     = "_id"
	maxSettingListItems  = 64
	maxSettingItemFields = 16
)

func generateSettingItemID() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err == nil {
		return "it_" + hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("it_%d", time.Now().UnixNano())
}

func listSecretPath(fieldKey, itemID, subKey string) string {
	return fieldKey + "." + itemID + "." + subKey
}

func coerceSettingListMaps(v any) []map[string]any {
	switch list := v.(type) {
	case []map[string]any:
		return list
	case []any:
		out := make([]map[string]any, 0, len(list))
		for _, el := range list {
			if m, ok := el.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	default:
		return nil
	}
}

func effectiveSettingList(f SettingFieldSpec, raw any) []map[string]any {
	rawItems := coerceSettingListMaps(raw)
	items := make([]map[string]any, 0, len(rawItems))
	seenIDs := map[string]bool{}
	for i, row := range rawItems {
		itemID, _ := row[settingListIDKey].(string)
		itemID = strings.TrimSpace(itemID)
		if !validSettingItemIDRe.MatchString(itemID) || seenIDs[itemID] {
			itemID = fmt.Sprintf("item_%d", i+1)
		}
		seenIDs[itemID] = true
		effRow := effectiveSettingsValues(f.ItemFields, row)
		effRow[settingListIDKey] = itemID
		items = append(items, effRow)
	}
	return items
}

func snapshotSettingList(f SettingFieldSpec, eff any, secrets map[string]string) []map[string]any {
	items := coerceSettingListMaps(eff)
	pubList := make([]map[string]any, 0, len(items))
	for _, row := range items {
		itemID, _ := row[settingListIDKey].(string)
		pubRow := make(map[string]any, len(f.ItemFields)+1)
		pubRow[settingListIDKey] = itemID
		for _, sub := range f.ItemFields {
			if sub.Type == "secret" {
				pubRow[sub.Key] = ""
				if s, _ := row[sub.Key].(string); strings.TrimSpace(s) != "" {
					secrets[listSecretPath(f.Key, itemID, sub.Key)] = maskSecretValue(s)
				}
				continue
			}
			pubRow[sub.Key] = row[sub.Key]
		}
		pubList = append(pubList, pubRow)
	}
	return pubList
}

func mergeSettingList(
	f SettingFieldSpec,
	existingList any,
	raw any,
	clearSet map[string]bool,
) ([]map[string]any, error) {
	if raw == nil {
		return []map[string]any{}, nil
	}
	var rawSlice []any
	switch typed := raw.(type) {
	case []any:
		rawSlice = typed
	case []map[string]any:
		rawSlice = make([]any, len(typed))
		for i, m := range typed {
			rawSlice[i] = m
		}
	default:
		return nil, fmt.Errorf("配置项「%s」必须为列表", f.Label)
	}
	if len(rawSlice) > maxSettingListItems {
		return nil, fmt.Errorf("配置项「%s」条数超过上限 %d", f.Label, maxSettingListItems)
	}
	oldByID := map[string]map[string]any{}
	for _, oldRow := range coerceSettingListMaps(existingList) {
		if oid, _ := oldRow[settingListIDKey].(string); oid != "" {
			oldByID[oid] = oldRow
		}
	}
	nextList := make([]map[string]any, 0, len(rawSlice))
	seenIDs := map[string]bool{}
	for i, el := range rawSlice {
		rowMap, ok := el.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("配置项「%s」第 %d 项必须为对象", f.Label, i+1)
		}
		itemID, _ := rowMap[settingListIDKey].(string)
		itemID = strings.TrimSpace(itemID)
		if !validSettingItemIDRe.MatchString(itemID) || seenIDs[itemID] {
			itemID = generateSettingItemID()
		}
		seenIDs[itemID] = true
		oldRow := oldByID[itemID]
		if oldRow == nil {
			oldRow = map[string]any{}
		}
		mergedRow, err := mergeSettingFieldsMap(f.ItemFields, oldRow, rowMap, clearSet, f.Key+"."+itemID)
		if err != nil {
			itemName := f.ItemLabel
			if itemName == "" {
				itemName = f.Label
			}
			return nil, fmt.Errorf("%s #%d：%w", itemName, i+1, err)
		}
		mergedRow[settingListIDKey] = itemID
		nextList = append(nextList, mergedRow)
	}
	return nextList, nil
}
