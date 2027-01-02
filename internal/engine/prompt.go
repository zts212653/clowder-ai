package engine

import (
	"fmt"
	goruntime "runtime"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	// DefaultOfficialRepo is the GitHub slug referenced in system prompts for official feedback.
	DefaultOfficialRepo          = "zts212653/clowder-ai"
	maxHistoryRunes              = 20000
	maxPerMsgRunes               = 4000
	maxCommonsSchemaChars        = 3000
	maxFallbackInstructionsRunes = 24000
)

// FeedbackTarget describes an optional plugin-contributed feedback tracker shown in agent L0 prompts.
type FeedbackTarget struct {
	Provider          string
	Repo              string
	RepoURL           string
	IssuesURL         string
	PromptCommandHint string
}

var (
	feedbackTargetMu       sync.RWMutex
	feedbackTargetOverride *FeedbackTarget
)

// SetFeedbackTargetOverride installs or clears (when nil) the active host-plugin feedback target
// referenced by BuildSystemPromptWithLineageAndLocale.
func SetFeedbackTargetOverride(target *FeedbackTarget) {
	feedbackTargetMu.Lock()
	if target == nil || (strings.TrimSpace(target.RepoURL) == "" && strings.TrimSpace(target.IssuesURL) == "") {
		feedbackTargetOverride = nil
	} else {
		cp := *target
		feedbackTargetOverride = &cp
	}
	feedbackTargetMu.Unlock()
}

func activeFeedbackTarget() *FeedbackTarget {
	feedbackTargetMu.RLock()
	defer feedbackTargetMu.RUnlock()
	if feedbackTargetOverride == nil {
		return nil
	}
	cp := *feedbackTargetOverride
	return &cp
}

// BuildSystemPromptWithLineageAndLocale renders the static L0 system prompt in the requested locale.
// Volatile environment state (topic title, active relations, teammates, shared DB tables, living
// memories, library fallback, quotas, concurrent peers) is delivered via <environment> / <environment_update>
// so every CLI keeps a stable prefix cache across turns.
func BuildSystemPromptWithLineageAndLocale(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, lineage TopicLineageContext, loc i18n.Locale) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, lineage, goruntime.GOOS, loc)
}

func cliCommandForOS(goos string) string {
	if goos == "windows" {
		return `& "$env:CLOWDER_BIN"`
	}
	return `"$CLOWDER_BIN"`
}

type systemPromptShellVars struct {
	cliCmd        string
	visualDirVar  string
	scratchDirVar string
	selfTopicRef  string
	winShellNote  string
}

func newSystemPromptShellVars(goos string, english bool) systemPromptShellVars {
	v := systemPromptShellVars{
		cliCmd:        cliCommandForOS(goos),
		visualDirVar:  "$CLOWDER_VISUAL_DIR",
		scratchDirVar: "$CLOWDER_SCRATCH_DIR",
		selfTopicRef:  `"clowder:$CLOWDER_TOPIC_ID"`,
	}
	if goos == "windows" {
		v.scratchDirVar = "$env:CLOWDER_SCRATCH_DIR"
		v.visualDirVar = "$env:CLOWDER_VISUAL_DIR"
		v.selfTopicRef = `"clowder:$($env:CLOWDER_TOPIC_ID)"`
		if english {
			v.winShellNote = " (Windows PowerShell syntax; in Git Bash use `\"$CLOWDER_BIN\"`)"
		} else {
			v.winShellNote = "（Windows PowerShell 语法；若在 Git Bash 中执行请改用 `\"$CLOWDER_BIN\"`）"
		}
	}
	return v
}

func resolveLeadAndTeammates(self store.Agent, topic store.Topic, allAgents []store.Agent) (*store.Agent, []store.Agent) {
	var leadAgent *store.Agent
	if topic.LeadAgentID != "" {
		for i := range allAgents {
			if allAgents[i].ID == topic.LeadAgentID && allAgents[i].IsCallable() {
				leadAgent = &allAgents[i]
				break
			}
		}
	}
	teammates := make([]store.Agent, 0, len(allAgents))
	for _, a := range allAgents {
		if a.ID != self.ID && a.IsCallable() {
			teammates = append(teammates, a)
		}
	}
	return leadAgent, teammates
}

func shouldShowTeammateDetails(self store.Agent, topic store.Topic, leadAgent *store.Agent) bool {
	return !store.IsExternalContextTopicKey(topic.ExternalKey) && leadAgent != nil && self.ID == leadAgent.ID
}

func buildSystemPromptForOSLocale(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, lineage TopicLineageContext, goos string, loc i18n.Locale) string {
	c := systemCopyForLocale(loc)
	sv := newSystemPromptShellVars(goos, i18n.IsEnglish(loc))
	leadAgent, teammates := resolveLeadAndTeammates(self, topic, allAgents)
	var b strings.Builder
	if cliEnabled {
		b.Grow(10240)
	} else {
		b.Grow(2048)
	}

	writeSystemIdentity(&b, self, topic, cliEnabled, goos, sv, c)
	writeSystemProjectsAndLineage(&b, topic, lineage, cliEnabled, sv, c)
	writeSystemLeadSection(&b, self, topic, leadAgent, len(teammates) > 0, sv, c)
	writeSystemProtocolAndTools(&b, topic, len(teammates) > 0, cliEnabled, sv, c)
	writeSystemOutputAndWorks(&b, cliEnabled, sv, c)

	return strings.TrimSpace(b.String())
}

func writeSystemIdentity(b *strings.Builder, self store.Agent, topic store.Topic, cliEnabled bool, goos string, sv systemPromptShellVars, c *systemPromptCopy) {
	b.WriteString(c.identityHeading)
	b.WriteString(c.hostLine)
	if strings.TrimSpace(self.ID) != "" {
		fmt.Fprintf(b, c.nameWithIDFmt, self.DisplayName, self.Name, self.ID)
	} else {
		fmt.Fprintf(b, c.nameNoIDFmt, self.DisplayName, self.Name)
	}
	if spec := formatAgentRuntimeSpec(self, topic.AgentEfforts); spec != "" {
		fmt.Fprintf(b, c.runtimeFmt, spec)
	}
	if strings.TrimSpace(topic.ID) != "" {
		fmt.Fprintf(b, c.topicIDFmt, topic.ID)
	}
	if goos == "windows" {
		b.WriteString(c.windowsSilentRule)
	}
	if cliEnabled {
		isExternalPeer := store.IsExternalContextTopicKey(topic.ExternalKey)
		fmt.Fprintf(b, c.localCLIFmt, sv.cliCmd, sv.winShellNote)
		b.WriteString(c.cliQuickRefHeading)
		if isExternalPeer {
			b.WriteString(c.cliCollabExternal)
		} else if topic.EndlessMode {
			b.WriteString(c.cliCollabEndless)
		} else {
			b.WriteString(c.cliCollabNormal)
		}
		b.WriteString(c.cliHostDiag)
		b.WriteString(c.cliLibTools)
		b.WriteString(c.cliProductGuide)
	}
	writeFeedbackPromptLine(b, c, cliEnabled)
	if c.languageLine != "" {
		b.WriteString(c.languageLine)
	}
}

// formatAgentProfileSections renders the agent's own profile with localized labels.
// It lives in the dynamic <environment> self item rather than the static SystemPrompt
// so profile hot-updates never mutate the CLI prompt-cache prefix.
func formatAgentProfileSections(profile store.AgentProfile, c *systemPromptCopy) string {
	var b strings.Builder
	if p := strings.TrimSpace(profile.Personality); p != "" {
		fmt.Fprintf(&b, c.personalityFmt, strings.ReplaceAll(p, "\n", " "))
	}
	if m := strings.TrimSpace(profile.Moments); m != "" {
		b.WriteString(c.momentsHeading)
		for _, line := range strings.Split(m, "\n") {
			if t := strings.TrimSpace(line); t != "" {
				fmt.Fprintf(&b, "  - %s\n", t)
			}
		}
	}
	if strings.TrimSpace(profile.Summary) != "" || strings.TrimSpace(profile.Strengths) != "" || strings.TrimSpace(profile.Cautions) != "" {
		if s := strings.TrimSpace(profile.Summary); s != "" {
			fmt.Fprintf(&b, c.profileWithSumFmt, s)
		} else {
			b.WriteString(c.profileEmpty)
		}
		if st := strings.TrimSpace(profile.Strengths); st != "" {
			fmt.Fprintf(&b, c.strengthsFmt, strings.ReplaceAll(st, "\n", " "))
		}
		if ca := strings.TrimSpace(profile.Cautions); ca != "" {
			fmt.Fprintf(&b, c.cautionsFmt, strings.ReplaceAll(ca, "\n", " "))
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func writeFeedbackPromptLine(b *strings.Builder, c *systemPromptCopy, cliEnabled bool) {
	ov := activeFeedbackTarget()
	if ov == nil {
		if cliEnabled {
			fmt.Fprintf(b, c.officialRepoFmt, DefaultOfficialRepo, DefaultOfficialRepo)
		} else {
			fmt.Fprintf(b, c.officialRepoNoCLIFmt, DefaultOfficialRepo, DefaultOfficialRepo)
		}
		return
	}
	provider := strings.TrimSpace(ov.Provider)
	repoURL := strings.TrimSpace(ov.RepoURL)
	issuesURL := strings.TrimSpace(ov.IssuesURL)
	if repoURL == "" {
		repoURL = issuesURL
	}
	if issuesURL == "" {
		issuesURL = repoURL
	}
	if cliEnabled {
		fmt.Fprintf(b, c.customFeedbackWithCmdFmt, provider, repoURL, issuesURL)
	} else {
		fmt.Fprintf(b, c.customFeedbackNoCmdFmt, provider, repoURL, issuesURL)
	}
}

func writeSystemProjectsAndLineage(b *strings.Builder, topic store.Topic, lineage TopicLineageContext, cliEnabled bool, sv systemPromptShellVars, c *systemPromptCopy) {
	if len(topic.Projects) > 0 {
		b.WriteString(c.projectsHeading)
		for i, p := range topic.Projects {
			if i == 0 {
				fmt.Fprintf(b, c.projectPrimaryFmt, p.Name, p.Path)
			} else {
				fmt.Fprintf(b, c.projectExtraFmt, p.Name, p.Path)
			}
		}
	}
	hasOrigin := strings.TrimSpace(topic.SourceTopicID) != ""
	hasReturnHook := strings.TrimSpace(topic.ReturnTopicID) != "" && strings.TrimSpace(topic.ReturnAgentID) != ""
	if !hasOrigin && !hasReturnHook {
		return
	}
	if hasOrigin {
		b.WriteString(c.lineageHeading)
		if strings.TrimSpace(lineage.SourceTopicTitle) != "" {
			fmt.Fprintf(b, c.spawnWithTitleFmt, lineage.SourceTopicTitle, topic.SourceTopicID)
		} else {
			fmt.Fprintf(b, c.spawnNoTitleFmt, topic.SourceTopicID)
		}
		if strings.TrimSpace(lineage.SourceMessage) != "" {
			author := strings.TrimSpace(lineage.SourceAuthor)
			if author == "" {
				author = c.sourceAuthorFallback
			}
			fmt.Fprintf(b, c.originExcerptFmt, author, strings.ReplaceAll(lineage.SourceMessage, "\n", "\n> "))
		}
	}
	if hasReturnHook {
		if !hasOrigin {
			b.WriteString(c.returnHookHeading)
		}
		b.WriteString(c.returnHookGuide)
	}
	if hasOrigin && cliEnabled && !lineage.IsRSIChild {
		fmt.Fprintf(b, c.onDemandSyncFmt, sv.cliCmd, sv.cliCmd, sv.cliCmd)
	}
}

func writeSystemLeadSection(b *strings.Builder, self store.Agent, topic store.Topic, leadAgent *store.Agent, hasTeammates bool, sv systemPromptShellVars, c *systemPromptCopy) {
	if leadAgent == nil {
		return
	}
	b.WriteString(c.leadHeading)
	if self.ID == leadAgent.ID {
		b.WriteString(c.leadRoleSelf)
		b.WriteString(c.leadRightSize)
		if hasTeammates {
			fmt.Fprintf(b, c.leadDelegateFmt, self.ID)
		}
		if topic.EndlessMode {
			b.WriteString(c.leadDissentEndless)
		} else {
			fmt.Fprintf(b, c.leadDissentNormalFmt, sv.cliCmd, sv.cliCmd)
		}
	} else {
		fmt.Fprintf(b, c.peerLeadInfoFmt, leadAgent.DisplayName, leadAgent.ID)
		fmt.Fprintf(b, c.peerCollabFmt, leadAgent.ID)
		b.WriteString(c.peerDissent)
	}
	if topic.EndlessMode {
		b.WriteString(c.endlessHeading)
		b.WriteString(c.endlessIntro)
		b.WriteString(c.endlessNoStop)
		b.WriteString(c.endlessKeepPushing)
	}
}

func writeSystemProtocolAndTools(b *strings.Builder, topic store.Topic, hasTeammates bool, cliEnabled bool, sv systemPromptShellVars, c *systemPromptCopy) {
	isGroup := store.IsGroupTopicExternalKey(topic.ExternalKey) || store.IsFriendTopicExternalKey(topic.ExternalKey)
	if !isGroup || cliEnabled || hasTeammates {
		b.WriteString(c.protocolHeading)
		if !isGroup {
			b.WriteString(c.protocolNaturalReply)
		}
		if cliEnabled {
			if hasTeammates {
				fmt.Fprintf(b, c.protocolHandoffHead, sv.winShellNote)
				fmt.Fprintf(b, c.protocolHandoffCmd, sv.cliCmd, sv.cliCmd)
			}
			fmt.Fprintf(b, c.protocolTitleCmd, sv.cliCmd)
		}
		if hasTeammates {
			b.WriteString(c.protocolRelayRule)
			if cliEnabled {
				b.WriteString(c.protocolRelayPeer)
			}
			b.WriteByte('\n')
		}
	}
	if !cliEnabled {
		return
	}
	if topic.IsSubtopic && !topic.Pinned && !topic.EndlessMode {
		b.WriteString(c.subtopicHelp)
	} else if !topic.EndlessMode {
		b.WriteString(c.humanHeading)
		b.WriteString(c.humanNoRoutine)
		fmt.Fprintf(b, c.humanAskHead, sv.winShellNote)
		fmt.Fprintf(b, c.humanAskCmd, sv.cliCmd)
		b.WriteString(c.humanProposalHead)
		fmt.Fprintf(b, c.humanProposalCmd, sv.cliCmd, sv.cliCmd)
		b.WriteString(c.humanPingHead)
		fmt.Fprintf(b, c.humanPingCmd, sv.cliCmd)
	}
	isExternalPeer := store.IsExternalContextTopicKey(topic.ExternalKey)
	if !isExternalPeer {
		b.WriteString(c.dbMemoryHeading)
		fmt.Fprintf(b, c.dbLineFmt, sv.cliCmd)
		fmt.Fprintf(b, c.memoryCmdsFmt, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd)
		b.WriteString(c.correctionLadder)
	}

	b.WriteString(c.collabHeading)
	if !isExternalPeer {
		fmt.Fprintf(b, c.sessionLineFmt, sv.cliCmd, sv.cliCmd, sv.selfTopicRef)
	}
	fmt.Fprintf(b, c.peerLineFmt, sv.cliCmd, sv.cliCmd)
	if hasTeammates {
		fmt.Fprintf(b, c.peerDMSameFmt, sv.cliCmd, sv.cliCmd)
	} else {
		fmt.Fprintf(b, c.peerDMNoTeamFmt, sv.cliCmd)
	}
	if !isExternalPeer {
		fmt.Fprintf(b, c.subtopicLineFmt, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd)
		fmt.Fprintf(b, c.topicWakeLineFmt, sv.cliCmd)
	}
}

func writeSystemOutputAndWorks(b *strings.Builder, cliEnabled bool, sv systemPromptShellVars, c *systemPromptCopy) {
	b.WriteString(c.outputHeading)
	b.WriteString(c.richNative)
	if !cliEnabled {
		return
	}
	fmt.Fprintf(b, c.scratchFmt, sv.scratchDirVar)
	fmt.Fprintf(b, c.richInlineFmt, sv.visualDirVar)
	fmt.Fprintf(b, c.worksPublishFmt, sv.cliCmd)
	fmt.Fprintf(b, c.worksRulesFmt, sv.cliCmd)
}

func writeAgentRuntimeSpec(b *strings.Builder, a store.Agent, topicEfforts map[string]string) bool {
	adapter := strings.TrimSpace(a.Adapter)
	model := strings.TrimSpace(a.Model)
	if adapter == "" && model == "" {
		return false
	}
	if adapter != "" {
		b.WriteString(adapter)
		if model != "" {
			b.WriteString(" × ")
			b.WriteString(model)
		}
	} else {
		b.WriteString(model)
	}
	effort := ""
	if topicEfforts != nil {
		effort = strings.TrimSpace(topicEfforts[a.ID])
	}
	if effort == "" {
		effort = strings.TrimSpace(a.ReasoningEffort)
	}
	if effort != "" {
		b.WriteString(" (")
		b.WriteString(effort)
		b.WriteByte(')')
	}
	return true
}

func formatAgentRuntimeSpec(a store.Agent, topicEfforts map[string]string) string {
	var b strings.Builder
	b.Grow(len(a.Adapter) + len(a.Model) + len(a.ReasoningEffort) + 8)
	if !writeAgentRuntimeSpec(&b, a, topicEfforts) {
		return ""
	}
	return b.String()
}

func formatBytesShort(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%dB", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1fKB", float64(n)/1024)
	default:
		return fmt.Sprintf("%.1fMB", float64(n)/(1024*1024))
	}
}

func formatAttachmentBriefForLocale(atts []store.Attachment, loc i18n.Locale) string {
	if len(atts) == 0 {
		return ""
	}
	c := systemCopyForLocale(loc)
	parts := make([]string, 0, len(atts))
	for _, a := range atts {
		meta := a.MimeType
		if meta == "" {
			if a.IsImage {
				meta = "image"
			} else {
				meta = "file"
			}
		}
		if a.Lines > 0 {
			meta += ", " + fmt.Sprintf(c.attLinesFmt, a.Lines)
		} else if a.Size > 0 {
			meta += ", " + formatBytesShort(a.Size)
		}
		if a.Path != "" {
			parts = append(parts, fmt.Sprintf("%s (%s, path: %s)", a.Name, meta, a.Path))
		} else if fid := strings.TrimSpace(a.ID); fid != "" {
			parts = append(parts, fmt.Sprintf("%s (%s, %s, fileId: %s)", a.Name, meta, i18n.Pick(loc, "未下载", "not downloaded"), fid))
		} else {
			parts = append(parts, fmt.Sprintf("%s (%s)", a.Name, meta))
		}
	}
	return c.attBriefPrefix + strings.Join(parts, "; ") + "]"
}

func formatAttachmentBlockForLocale(atts []store.Attachment, loc i18n.Locale) string {
	if len(atts) == 0 {
		return ""
	}
	c := systemCopyForLocale(loc)
	var b strings.Builder
	b.WriteString(c.attBlockHeading)
	for _, a := range atts {
		kind := c.attKindFile
		if a.IsImage {
			kind = c.attKindImage
		} else if a.IsText {
			kind = c.attKindText
		}
		var details []string
		if a.MimeType != "" {
			details = append(details, a.MimeType)
		}
		if a.Size > 0 {
			details = append(details, formatBytesShort(a.Size))
		}
		if a.Lines > 0 {
			details = append(details, fmt.Sprintf(c.attLinesFmt, a.Lines))
		}
		meta := ""
		if len(details) > 0 {
			meta = " (" + strings.Join(details, ", ") + ")"
		}
		if a.Path != "" {
			fmt.Fprintf(&b, "- [%s] %s%s -> `%s`\n", kind, a.Name, meta, a.Path)
		} else if fid := strings.TrimSpace(a.ID); fid != "" {
			fmt.Fprintf(&b, "- [%s] %s%s (%s, fileId: `%s`)\n", kind, a.Name, meta, i18n.Pick(loc, "未下载", "not downloaded"), fid)
		} else {
			fmt.Fprintf(&b, "- [%s] %s%s\n", kind, a.Name, meta)
		}
	}
	b.WriteString(c.attBlockFooter)
	return b.String()
}

func truncateHeadTail(s string, maxRunes int) string {
	return truncateHeadTailForLocale(s, maxRunes, i18n.LocaleZhCN)
}

func truncateHeadTailForLocale(s string, maxRunes int, loc i18n.Locale) string {
	return truncateHeadTailPctForLocale(s, maxRunes, 40, loc)
}

func truncateHeadTailPctForLocale(s string, maxRunes, headPct int, loc i18n.Locale) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	c := systemCopyForLocale(loc)
	runes := []rune(s)
	headLen := maxRunes * headPct / 100
	tailLen := maxRunes - headLen
	dropped := len(runes) - maxRunes
	return string(runes[:headLen]) + fmt.Sprintf(c.truncateOmittedFmt, dropped) + string(runes[len(runes)-tailLen:])
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}
