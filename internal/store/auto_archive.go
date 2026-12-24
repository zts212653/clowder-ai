package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	DefaultTopicAutoArchiveDays = 120
	MinTopicAutoArchiveDays     = 1
	MaxTopicAutoArchiveDays     = 3650

	settingTopicAutoArchive = "topic_auto_archive"
)

// TopicAutoArchiveConfig controls automatic archiving of inactive topics.
type TopicAutoArchiveConfig struct {
	Enabled bool `json:"enabled"`
	Days    int  `json:"days"`
}

// DefaultTopicAutoArchiveConfig returns the default auto-archive policy (120 days enabled).
func DefaultTopicAutoArchiveConfig() TopicAutoArchiveConfig {
	return TopicAutoArchiveConfig{
		Enabled: true,
		Days:    DefaultTopicAutoArchiveDays,
	}
}

// NormalizeTopicAutoArchiveConfig validates and normalizes an incoming auto-archive config.
func NormalizeTopicAutoArchiveConfig(in TopicAutoArchiveConfig) (TopicAutoArchiveConfig, error) {
	if in.Days == 0 && !in.Enabled {
		in.Days = DefaultTopicAutoArchiveDays
	}
	if in.Days < MinTopicAutoArchiveDays || in.Days > MaxTopicAutoArchiveDays {
		return TopicAutoArchiveConfig{}, fmt.Errorf(
			"days must be between %d and %d",
			MinTopicAutoArchiveDays,
			MaxTopicAutoArchiveDays,
		)
	}
	return TopicAutoArchiveConfig{
		Enabled: in.Enabled,
		Days:    in.Days,
	}, nil
}

// GetTopicAutoArchiveConfig reads the persisted auto-archive policy, defaulting to 120 days enabled.
func (s *Store) GetTopicAutoArchiveConfig(ctx context.Context) (TopicAutoArchiveConfig, error) {
	def := DefaultTopicAutoArchiveConfig()
	if s == nil || s.db == nil {
		return def, nil
	}
	raw, err := s.GetSetting(ctx, settingTopicAutoArchive)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return def, nil
		}
		return def, err
	}
	if strings.TrimSpace(raw) == "" {
		return def, nil
	}
	var cfg TopicAutoArchiveConfig
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		return def, nil
	}
	if cfg.Days < MinTopicAutoArchiveDays || cfg.Days > MaxTopicAutoArchiveDays {
		cfg.Days = DefaultTopicAutoArchiveDays
	}
	return cfg, nil
}

// SetTopicAutoArchiveConfig validates and persists the auto-archive policy.
func (s *Store) SetTopicAutoArchiveConfig(ctx context.Context, in TopicAutoArchiveConfig) (TopicAutoArchiveConfig, error) {
	clean, err := NormalizeTopicAutoArchiveConfig(in)
	if err != nil {
		return TopicAutoArchiveConfig{}, err
	}
	b, err := json.Marshal(clean)
	if err != nil {
		return TopicAutoArchiveConfig{}, err
	}
	if err := s.SetSetting(ctx, settingTopicAutoArchive, string(b)); err != nil {
		return TopicAutoArchiveConfig{}, err
	}
	return clean, nil
}
