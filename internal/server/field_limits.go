package server

import (
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func clipProjectForRead(p *store.Project) {
	if v, ok := store.ClipRunes(p.Name, store.MaxTitleRunes); ok {
		p.Name = v
		p.Truncated = true
	}
}

func clipProjectsForRead(list []store.Project) {
	for i := range list {
		clipProjectForRead(&list[i])
	}
}

func clipTopicForRead(t *store.Topic) {
	if v, ok := store.ClipRunes(t.Title, store.MaxTitleRunes); ok {
		t.Title = v
		t.Truncated = true
	}
	if v, ok := store.ClipRunes(t.StatusNote, store.MaxSummaryRunes); ok {
		t.StatusNote = v
		t.Truncated = true
	}
	if v, ok := store.ClipRunes(t.NeedsReplyNote, store.MaxSummaryRunes); ok {
		t.NeedsReplyNote = v
		t.Truncated = true
	}
	if v, ok := store.ClipRunes(t.LastMessagePreview, store.MaxSummaryRunes); ok {
		t.LastMessagePreview = v
		t.Truncated = true
	}
	if v, ok := store.ClipRunes(t.LastMessageSender, store.MaxTitleRunes); ok {
		t.LastMessageSender = v
		t.Truncated = true
	}
	if v, ok := store.ClipRunes(t.EndlessGoal, store.MaxSummaryRunes); ok {
		t.EndlessGoal = v
		t.Truncated = true
	}
	clipProjectsForRead(t.Projects)
}

func clipTopicsForRead(list []store.Topic) {
	for i := range list {
		clipTopicForRead(&list[i])
	}
}

func clipAgentForRead(a *store.Agent) {
	if v, ok := store.ClipRunes(a.Name, store.MaxTitleRunes); ok {
		a.Name = v
		a.Truncated = true
	}
	if v, ok := store.ClipRunes(a.DisplayName, store.MaxTitleRunes); ok {
		a.DisplayName = v
		a.Truncated = true
	}
}

func clipAgentsForRead(list []store.Agent) {
	for i := range list {
		clipAgentForRead(&list[i])
	}
}

func clipWorkForRead(w *store.Work) {
	if v, ok := store.ClipRunes(w.Title, store.MaxTitleRunes); ok {
		w.Title = v
		w.Truncated = true
	}
	if v, ok := store.ClipRunes(w.TopicTitle, store.MaxTitleRunes); ok {
		w.TopicTitle = v
		w.Truncated = true
	}
	if v, ok := store.ClipRunes(w.ProjectName, store.MaxTitleRunes); ok {
		w.ProjectName = v
		w.Truncated = true
	}
	if w.Latest != nil {
		if v, ok := store.ClipRunes(w.Latest.Note, store.MaxSummaryRunes); ok {
			w.Latest.Note = v
			w.Truncated = true
		}
	}
	for i := range w.Versions {
		if v, ok := store.ClipRunes(w.Versions[i].Note, store.MaxSummaryRunes); ok {
			w.Versions[i].Note = v
			w.Truncated = true
		}
	}
}

func clipWorksForRead(list []store.Work) {
	for i := range list {
		clipWorkForRead(&list[i])
	}
}

func clipApprovalForRead(a *store.Approval) {
	if v, ok := store.ClipRunes(a.Title, store.MaxTitleRunes); ok {
		a.Title = v
		a.Truncated = true
	}
	if v, ok := store.ClipRunes(a.TopicTitle, store.MaxTitleRunes); ok {
		a.TopicTitle = v
		a.Truncated = true
	}
	if v, ok := store.ClipRunes(a.Summary, store.MaxPromptRunes); ok {
		a.Summary = v
		a.Truncated = true
	}
	if v, ok := store.ClipRunes(a.DecisionReason, store.MaxSummaryRunes); ok {
		a.DecisionReason = v
		a.Truncated = true
	}
}

func clipApprovalsForRead(list []store.Approval) {
	for i := range list {
		clipApprovalForRead(&list[i])
	}
}

func clipScheduleForRead(sc *store.Schedule) {
	if v, ok := store.ClipRunes(sc.Name, store.MaxTitleRunes); ok {
		sc.Name = v
		sc.Truncated = true
	}
	if v, ok := store.ClipBytes(sc.Prompt, store.MaxSchedulePromptBytes); ok {
		sc.Prompt = v
		sc.Truncated = true
	}
	if v, ok := store.ClipBytes(sc.CheckCmd, store.MaxCheckCmdBytes); ok {
		sc.CheckCmd = v
		sc.Truncated = true
	}
}

func clipSchedulesForRead(list []store.Schedule) {
	for i := range list {
		clipScheduleForRead(&list[i])
	}
}

func clipIngressSourcesForRead(list []store.IngressSource) {
	for i := range list {
		if v, ok := store.ClipRunes(list[i].Name, store.MaxTitleRunes); ok {
			list[i].Name = v
			list[i].Truncated = true
		}
	}
}
