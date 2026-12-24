package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestTopicAutoArchiveConfig_DefaultsValidationAndPersistence(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "auto-archive.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()

	def, err := st.GetTopicAutoArchiveConfig(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !def.Enabled || def.Days != DefaultTopicAutoArchiveDays {
		t.Fatalf("expected default {true, 120}, got %+v", def)
	}

	if _, err := st.SetTopicAutoArchiveConfig(ctx, TopicAutoArchiveConfig{Enabled: true, Days: 0}); err == nil {
		t.Fatalf("expected error for enabled=true with days=0")
	}
	if _, err := st.SetTopicAutoArchiveConfig(ctx, TopicAutoArchiveConfig{Enabled: true, Days: MaxTopicAutoArchiveDays + 1}); err == nil {
		t.Fatalf("expected error for days exceeding max")
	}

	saved, err := st.SetTopicAutoArchiveConfig(ctx, TopicAutoArchiveConfig{Enabled: false, Days: 90})
	if err != nil {
		t.Fatal(err)
	}
	if saved.Enabled || saved.Days != 90 {
		t.Fatalf("unexpected saved config: %+v", saved)
	}

	reloaded, err := st.GetTopicAutoArchiveConfig(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded != saved {
		t.Fatalf("expected %+v, got %+v", saved, reloaded)
	}

	// Disabling with zero days should normalize to the default threshold instead of failing.
	disabledZero, err := st.SetTopicAutoArchiveConfig(ctx, TopicAutoArchiveConfig{Enabled: false, Days: 0})
	if err != nil {
		t.Fatal(err)
	}
	if disabledZero.Enabled || disabledZero.Days != DefaultTopicAutoArchiveDays {
		t.Fatalf("expected {false, 120}, got %+v", disabledZero)
	}
}
