package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetTopicTitle updates a topic title on behalf of an agent (when fromAgentID != "")
// or manually (when fromAgentID == ""). Agent updates never overwrite a manually set
// title, returning applied=false in that case.
func (e *Engine) SetTopicTitle(ctx context.Context, topicID, fromAgentID, rawTitle string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法修改标题")
	}
	if err := store.CheckMaxRunes("title", rawTitle, store.MaxTitleRunes); err != nil {
		return store.Topic{}, false, err
	}
	nextTitle := sanitizeTopicTitle(rawTitle)
	if nextTitle == "" {
		return store.Topic{}, false, errors.New("标题不能为空或占位文本")
	}
	if strings.TrimSpace(fromAgentID) != "" {
		if e.isAgentInActiveDMTurn(topicID, fromAgentID) {
			return tp, false, errors.New("私聊（dm）回合不能修改话题标题")
		}
		if tp.TitleSource == store.TitleSourceManual {
			return tp, false, nil
		}
		if tp.Title == nextTitle && tp.TitleSource == store.TitleSourceAgent {
			return tp, false, nil
		}
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceAgent
	} else {
		tp.Title = nextTitle
		tp.TitleSource = store.TitleSourceManual
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

// SetTopicEndlessGoal writes the topic's endless-mode goal. When fromAgentID != "",
// the topic lead may draft an empty goal or refresh an agent-sourced baseline only when
// the turn was directly triggered by a verified human public message; manual goals stay read-only.
func (e *Engine) SetTopicEndlessGoal(ctx context.Context, topicID, fromAgentID, rawGoal string) (store.Topic, bool, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, false, err
	}
	if tp.Archived {
		return store.Topic{}, false, errors.New("话题已归档，无法设定目标")
	}
	if !tp.EndlessMode {
		return store.Topic{}, false, errors.New("当前话题未开启无穷模式")
	}
	if err := store.CheckMaxRunes("goal", rawGoal, store.MaxSummaryRunes); err != nil {
		return store.Topic{}, false, err
	}
	nextGoal := sanitizeEndlessGoal(rawGoal)
	if nextGoal == "" {
		return store.Topic{}, false, errors.New("目标内容不能为空")
	}
	agentID := strings.TrimSpace(fromAgentID)
	if agentID != "" {
		if e.isAgentInActiveDMTurn(topicID, agentID) {
			return tp, false, errors.New("私聊（dm）回合不能设定无穷模式目标")
		}
		source := strings.TrimSpace(tp.EndlessGoalSource)
		allowOverwrite := source == store.EndlessGoalSourceAgent && e.isDirectHumanTurn(topicID, agentID)
		if (strings.TrimSpace(tp.EndlessGoal) != "" || source != "") && !allowOverwrite {
			return tp, false, nil
		}
		if strings.TrimSpace(tp.LeadAgentID) != "" && agentID != strings.TrimSpace(tp.LeadAgentID) {
			return tp, false, errors.New("仅本话题统筹成员可首次起草无穷模式目标")
		}
		updated, ok, err := e.store.SetTopicEndlessGoalIfEmpty(ctx, topicID, nextGoal, store.EndlessGoalSourceAgent, strings.TrimSpace(tp.LeadAgentID), allowOverwrite)
		if err != nil {
			return store.Topic{}, false, err
		}
		if !ok {
			latest, gErr := e.store.GetTopic(ctx, topicID)
			if gErr == nil {
				return latest, false, nil
			}
			return tp, false, nil
		}
		e.publishTopicUpdated(updated)
		return updated, true, nil
	}
	updated, err := e.store.SetTopicEndlessGoalManual(ctx, topicID, nextGoal)
	if err != nil {
		return store.Topic{}, false, err
	}
	e.publishTopicUpdated(updated)
	return updated, true, nil
}

func (e *Engine) isDirectHumanTurn(topicID, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.slots[slotKey{topicID: topicID, agentID: agentID}]
	return s != nil && s.active != nil && s.activeDirectHuman
}

func sanitizeEndlessGoal(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	const maxRunes = 2000
	runes := []rune(s)
	if len(runes) > maxRunes {
		s = strings.TrimSpace(string(runes[:maxRunes]))
	}
	return s
}

func (e *Engine) maybeApplyAgentTopicTitle(topicID, rawTitle string) {
	_, _, _ = e.SetTopicTitle(context.Background(), topicID, "agent", rawTitle)
}

func sanitizeTopicTitle(raw string) string {
	var line string
	for _, part := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		p := strings.TrimSpace(part)
		if p != "" {
			line = p
			break
		}
	}
	line = strings.Join(strings.Fields(line), " ")
	line = strings.TrimSpace(strings.Trim(line, "#*`\"'"))
	for _, pair := range [][2]string{{"「", "」"}, {"《", "》"}, {"【", "】"}} {
		if strings.HasPrefix(line, pair[0]) && strings.HasSuffix(line, pair[1]) {
			line = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, pair[0]), pair[1]))
		}
	}
	if isPlaceholderTitle(line) {
		return ""
	}
	runes := []rune(line)
	if len(runes) > 36 {
		return string(runes[:36]) + "…"
	}
	return line
}

func deriveTitle(content string, attachments []store.Attachment) string {
	return deriveTitleForLocale(content, attachments, i18n.LocaleZhCN)
}

func deriveTitleForLocale(content string, attachments []store.Attachment, loc i18n.Locale) string {
	line := strings.TrimSpace(strings.Split(content, "\n")[0])
	runes := []rune(line)
	if len(runes) > 28 {
		return string(runes[:28]) + "…"
	}
	if len(runes) > 0 {
		return line
	}
	if len(attachments) > 0 {
		first := attachments[0]
		prefix := i18n.Pick(loc, "文件", "File")
		if first.IsImage {
			prefix = i18n.Pick(loc, "图片", "Image")
		}
		base := strings.TrimSpace(first.Name)
		if base == "" {
			base = prefix
		}
		title := prefix + " · " + base
		if len(attachments) > 1 {
			if i18n.IsEnglish(loc) {
				title = fmt.Sprintf("%s +%d", title, len(attachments)-1)
			} else {
				title = fmt.Sprintf("%s 等 %d 个", title, len(attachments))
			}
		}
		tr := []rune(title)
		if len(tr) > 28 {
			return string(tr[:28]) + "…"
		}
		return title
	}
	return i18n.Pick(loc, "新话题", "New Topic")
}
