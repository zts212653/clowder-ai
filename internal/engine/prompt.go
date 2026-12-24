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
// referenced by BuildSystemPrompt.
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

// BuildSystemPrompt composes the agent's L0 identity, attached projects, teammate roster,
// explicit Layer 1 action contract (ADR 003), and optional local CLI hints.
func BuildSystemPrompt(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string) string {
	return buildSystemPromptForOS(self, topic, allAgents, cliEnabled, commonsSchema, "", TopicLineageContext{}, goruntime.GOOS)
}

// BuildSystemPromptWithFallbackInstructions is like BuildSystemPrompt and additionally
// appends unsynced active library instructions so fresh installations work out of the box.
func BuildSystemPromptWithFallbackInstructions(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string) string {
	return buildSystemPromptForOS(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, TopicLineageContext{}, goruntime.GOOS)
}

// BuildSystemPromptWithLineage includes multi-level tag relations and optional spawn message
// provenance in the L0 prompt without copying full parent history.
func BuildSystemPromptWithLineage(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext) string {
	return BuildSystemPromptWithLineageAndLocale(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, i18n.LocaleZhCN)
}

// BuildSystemPromptWithLineageAndLocale renders the L0 system prompt in the requested locale.
func BuildSystemPromptWithLineageAndLocale(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, loc i18n.Locale) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, goruntime.GOOS, loc)
}

func buildSystemPromptForOS(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, goos, i18n.LocaleZhCN)
}

func buildSystemPromptForOSEn(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string) string {
	return buildSystemPromptForOSLocale(self, topic, allAgents, cliEnabled, commonsSchema, fallbackInstructions, lineage, goos, i18n.LocaleEn)
}

func cliCommandForOS(goos string) string {
	if goos == "windows" {
		return `& "$env:CLOWDER_BIN"`
	}
	return `"$CLOWDER_BIN"`
}

type systemPromptShellVars struct {
	cliCmd       string
	visualDirVar string
	selfTopicRef string
	winShellNote string
}

func newSystemPromptShellVars(goos string, english bool) systemPromptShellVars {
	v := systemPromptShellVars{
		cliCmd:       cliCommandForOS(goos),
		visualDirVar: "$CLOWDER_VISUAL_DIR",
		selfTopicRef: `"clowder:$CLOWDER_TOPIC_ID"`,
	}
	if goos == "windows" {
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
	var teammates []store.Agent
	for _, a := range allAgents {
		if a.ID != self.ID && a.IsCallable() {
			teammates = append(teammates, a)
		}
	}
	return leadAgent, teammates
}

func buildSystemPromptForOSLocale(self store.Agent, topic store.Topic, allAgents []store.Agent, cliEnabled bool, commonsSchema []string, fallbackInstructions string, lineage TopicLineageContext, goos string, loc i18n.Locale) string {
	c := systemCopyForLocale(loc)
	sv := newSystemPromptShellVars(goos, i18n.IsEnglish(loc))
	leadAgent, teammates := resolveLeadAndTeammates(self, topic, allAgents)
	var b strings.Builder

	writeSystemIdentity(&b, self, topic, cliEnabled, goos, sv, c)
	writeSystemProjectsAndLineage(&b, topic, lineage, cliEnabled, sv, c)
	writeSystemTeammates(&b, topic, leadAgent, teammates, c)
	writeSystemLeadSection(&b, self, topic, leadAgent, len(teammates) > 0, sv, c)
	writeSystemProtocolAndTools(&b, topic, teammates, cliEnabled, commonsSchema, sv, loc, c)
	writeSystemRichContentAndFallback(&b, cliEnabled, fallbackInstructions, sv, c)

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
	if p := strings.TrimSpace(self.Profile.Personality); p != "" {
		fmt.Fprintf(b, c.personalityFmt, strings.ReplaceAll(p, "\n", " "))
	}
	if m := strings.TrimSpace(self.Profile.Moments); m != "" {
		b.WriteString(c.momentsHeading)
		for _, line := range strings.Split(m, "\n") {
			if t := strings.TrimSpace(line); t != "" {
				fmt.Fprintf(b, "  - %s\n", t)
			}
		}
	}
	if strings.TrimSpace(self.Profile.Summary) != "" || strings.TrimSpace(self.Profile.Strengths) != "" || strings.TrimSpace(self.Profile.Cautions) != "" {
		if s := strings.TrimSpace(self.Profile.Summary); s != "" {
			fmt.Fprintf(b, c.profileWithSumFmt, s)
		} else {
			b.WriteString(c.profileEmpty)
		}
		if st := strings.TrimSpace(self.Profile.Strengths); st != "" {
			fmt.Fprintf(b, c.strengthsFmt, strings.ReplaceAll(st, "\n", " "))
		}
		if ca := strings.TrimSpace(self.Profile.Cautions); ca != "" {
			fmt.Fprintf(b, c.cautionsFmt, strings.ReplaceAll(ca, "\n", " "))
		}
	}
	if strings.TrimSpace(topic.ID) != "" {
		if title := strings.TrimSpace(topic.Title); title != "" {
			fmt.Fprintf(b, c.topicWithTitleFmt, title, topic.ID)
		} else {
			fmt.Fprintf(b, c.topicNoTitleFmt, topic.ID)
		}
	}
	if goos == "windows" {
		b.WriteString(c.windowsSilentRule)
	}
	if cliEnabled {
		fmt.Fprintf(b, c.localCLIFmt, sv.cliCmd, sv.winShellNote)
		b.WriteString(c.cliQuickRefHeading)
		if topic.EndlessMode {
			b.WriteString(c.cliCollabEndless)
		} else {
			b.WriteString(c.cliCollabNormal)
		}
		b.WriteString(c.cliHostDiag)
		b.WriteString(c.cliLibTools)
	}
	cliDiagHint := ""
	if cliEnabled {
		cliDiagHint = c.cliDiagHint
	}
	writeFeedbackPromptLine(b, c, cliDiagHint)
	if c.languageLine != "" {
		b.WriteString(c.languageLine)
	}
}

func writeFeedbackPromptLine(b *strings.Builder, c *systemPromptCopy, cliDiagHint string) {
	ov := activeFeedbackTarget()
	if ov == nil {
		fmt.Fprintf(b, c.officialRepoFmt, DefaultOfficialRepo, DefaultOfficialRepo, cliDiagHint, DefaultOfficialRepo)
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
	cmdHint := strings.TrimSpace(ov.PromptCommandHint)
	if cmdHint != "" {
		fmt.Fprintf(b, c.customFeedbackWithCmdFmt, provider, repoURL, issuesURL, cliDiagHint, cmdHint)
	} else {
		fmt.Fprintf(b, c.customFeedbackNoCmdFmt, provider, repoURL, issuesURL, cliDiagHint)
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
	if strings.TrimSpace(topic.SourceTopicID) == "" && len(lineage.Relations) == 0 {
		return
	}
	b.WriteString(c.lineageHeading)
	if strings.TrimSpace(topic.SourceTopicID) != "" {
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
	if len(lineage.Relations) > 0 {
		b.WriteString(c.relationsHeading)
		b.WriteString(c.relationsTableHead)
		for _, rel := range lineage.Relations {
			roleLabel := c.roleSibling
			switch rel.Role {
			case store.TopicRelParent:
				roleLabel = c.roleParent
			case store.TopicRelChild:
				roleLabel = c.roleChild
			}
			fmt.Fprintf(b, "| %s | %s | `%s` | `%s` |\n", roleLabel, strings.ReplaceAll(rel.Topic.Title, "|", "\\|"), rel.Topic.ID, rel.Topic.Status)
		}
	}
	if cliEnabled {
		fmt.Fprintf(b, c.onDemandSyncFmt, sv.cliCmd, sv.cliCmd, sv.cliCmd)
	}
}

func writeSystemTeammates(b *strings.Builder, topic store.Topic, leadAgent *store.Agent, teammates []store.Agent, c *systemPromptCopy) {
	if len(teammates) == 0 {
		return
	}
	hasSummary, hasDetails := false, false
	for _, t := range teammates {
		if strings.TrimSpace(t.Profile.Summary) != "" {
			hasSummary = true
		}
		if strings.TrimSpace(t.Profile.Strengths) != "" || strings.TrimSpace(t.Profile.Cautions) != "" {
			hasDetails = true
		}
	}
	b.WriteString(c.teammatesHeading)
	if hasSummary {
		b.WriteString(c.teammatesTableSum)
	} else {
		b.WriteString(c.teammatesTablePlain)
	}
	for _, t := range teammates {
		label := t.DisplayName
		if leadAgent != nil && t.ID == leadAgent.ID {
			label += c.leadSuffix
		}
		spec := formatAgentRuntimeSpec(t, topic.AgentEfforts)
		if hasSummary {
			sum := strings.ReplaceAll(strings.TrimSpace(t.Profile.Summary), "|", "\\|")
			if sum == "" {
				sum = "—"
			}
			fmt.Fprintf(b, "| `%s` | %s | `%s` | %s |\n", t.ID, label, spec, sum)
		} else {
			fmt.Fprintf(b, "| `%s` | %s | `%s` |\n", t.ID, label, spec)
		}
	}
	if hasDetails {
		b.WriteString(c.teammateProfilesHead)
		for _, t := range teammates {
			st := strings.TrimSpace(t.Profile.Strengths)
			ca := strings.TrimSpace(t.Profile.Cautions)
			if st == "" && ca == "" {
				continue
			}
			fmt.Fprintf(b, c.teammateEntryFmt, t.DisplayName, t.ID)
			if st != "" {
				fmt.Fprintf(b, c.strengthsFmt, strings.ReplaceAll(st, "\n", " "))
			}
			if ca != "" {
				fmt.Fprintf(b, c.cautionsFmt, strings.ReplaceAll(ca, "\n", " "))
			}
		}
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
		fmt.Fprintf(b, c.endlessIntroFmt, maxInt(1, topic.EndlessRounds))
		b.WriteString(c.endlessNoStop)
		b.WriteString(c.endlessKeepPushing)
		b.WriteString(c.endlessAnchorGoal)
	}
}

func writeSystemWorkspaceDB(b *strings.Builder, commonsSchema []string, sv systemPromptShellVars, loc i18n.Locale, c *systemPromptCopy) {
	b.WriteString(c.dbHeading)
	fmt.Fprintf(b, c.dbIntroFmt, sv.cliCmd)
	fmt.Fprintf(b, c.dbUsageFmt, sv.cliCmd)
	if rendered := formatCommonsSchemaForLocale(commonsSchema, maxCommonsSchemaChars, loc); rendered != "" {
		b.WriteString(c.dbSchemaHead)
		b.WriteString(rendered)
		b.WriteString("\n")
	}
}

func writeSystemLongTailMemory(b *strings.Builder, sv systemPromptShellVars, c *systemPromptCopy) {
	b.WriteString(c.memoryHeading)
	b.WriteString(c.memoryIntro)
	fmt.Fprintf(b, c.memoryBodyFmt, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd, sv.cliCmd)
	b.WriteString(c.memoryPrivacy)
}

func writeSystemProtocolAndTools(b *strings.Builder, topic store.Topic, teammates []store.Agent, cliEnabled bool, commonsSchema []string, sv systemPromptShellVars, loc i18n.Locale, c *systemPromptCopy) {
	b.WriteString(c.protocolHeading)
	b.WriteString(c.protocolNaturalReply)
	if cliEnabled {
		if len(teammates) > 0 {
			fmt.Fprintf(b, c.protocolHandoffHead, sv.winShellNote)
			fmt.Fprintf(b, c.protocolHandoffCmd, sv.cliCmd, sv.cliCmd)
		}
		fmt.Fprintf(b, c.protocolTitleCmd, sv.cliCmd)
	}
	if len(teammates) > 0 {
		b.WriteString(c.protocolRelayRule)
		if cliEnabled {
			b.WriteString(c.protocolRelayPeer)
		}
		b.WriteString("\n")
	}
	if !cliEnabled {
		return
	}
	if !topic.EndlessMode {
		b.WriteString(c.humanHeading)
		b.WriteString(c.humanNoRoutine)
		fmt.Fprintf(b, c.humanAskHead, sv.winShellNote)
		fmt.Fprintf(b, c.humanAskCmd, sv.cliCmd)
		b.WriteString(c.humanProposalHead)
		fmt.Fprintf(b, c.humanProposalCmd, sv.cliCmd, sv.cliCmd)
		b.WriteString(c.humanPingHead)
		fmt.Fprintf(b, c.humanPingCmd, sv.cliCmd)
	}
	if c.memoryBeforeDB {
		writeSystemLongTailMemory(b, sv, c)
		writeSystemWorkspaceDB(b, commonsSchema, sv, loc, c)
	} else {
		writeSystemWorkspaceDB(b, commonsSchema, sv, loc, c)
		writeSystemLongTailMemory(b, sv, c)
	}

	b.WriteString(c.sessionHeading)
	b.WriteString(c.sessionIntro)
	fmt.Fprintf(b, c.sessionSearchFmt, sv.cliCmd)
	fmt.Fprintf(b, c.sessionReadFmt, sv.cliCmd, sv.selfTopicRef)

	b.WriteString(c.peerHeading)
	b.WriteString(c.peerInspectIntro)
	fmt.Fprintf(b, c.peerListFmt, sv.cliCmd)
	fmt.Fprintf(b, c.peerPeekFmt, sv.cliCmd)
	if len(teammates) > 0 {
		b.WriteString(c.peerDMWithTeamIntro)
		fmt.Fprintf(b, c.peerDMSameFmt, sv.cliCmd)
		fmt.Fprintf(b, c.peerDMCrossFmt, sv.cliCmd)
	} else {
		b.WriteString(c.peerDMNoTeamIntro)
		fmt.Fprintf(b, c.peerDMCrossFmt, sv.cliCmd)
	}
	b.WriteString(c.peerDMFooter)
}

func writeSystemRichContentAndFallback(b *strings.Builder, cliEnabled bool, fallbackInstructions string, sv systemPromptShellVars, c *systemPromptCopy) {
	b.WriteString(c.richHeading)
	b.WriteString(c.richNative)
	if cliEnabled {
		b.WriteString(c.richInlineIntro)
		fmt.Fprintf(b, c.richInlineOpt1Fmt, sv.visualDirVar)
		b.WriteString(c.richInlineOpt2)
		b.WriteString(c.richThemeVars)
		b.WriteString(c.worksHeading)
		b.WriteString(c.worksIntro)
		fmt.Fprintf(b, c.worksPublishFmt, sv.cliCmd)
		b.WriteString(c.worksVerify)
		fmt.Fprintf(b, c.worksSlugFmt, sv.cliCmd)
		b.WriteString(c.worksMCPNote)
		b.WriteString(c.subtopicHeading)
		b.WriteString(c.subtopicIntro)
		fmt.Fprintf(b, c.subtopicSpawnFmt, sv.cliCmd)
		fmt.Fprintf(b, c.subtopicMetaFmt, sv.cliCmd, sv.cliCmd)
	}
	if trimmed := strings.TrimSpace(fallbackInstructions); trimmed != "" {
		if utf8.RuneCountInString(trimmed) > maxFallbackInstructionsRunes {
			trimmed = truncateRunes(trimmed, maxFallbackInstructionsRunes) + c.fallbackTruncSuffix
		}
		b.WriteString(c.fallbackHeading)
		b.WriteString(c.fallbackIntro)
		b.WriteString(trimmed)
		b.WriteString("\n")
	}
}

func formatAgentRuntimeSpec(a store.Agent, topicEfforts map[string]string) string {
	spec := strings.TrimSpace(a.Adapter)
	if m := strings.TrimSpace(a.Model); m != "" {
		if spec != "" {
			spec += " × " + m
		} else {
			spec = m
		}
	}
	effort := ""
	if topicEfforts != nil {
		effort = strings.TrimSpace(topicEfforts[a.ID])
	}
	if effort == "" {
		effort = strings.TrimSpace(a.ReasoningEffort)
	}
	if effort != "" && spec != "" {
		spec += " (" + effort + ")"
	}
	return spec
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

func formatAttachmentBrief(atts []store.Attachment) string {
	return formatAttachmentBriefForLocale(atts, i18n.LocaleZhCN)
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
		} else {
			parts = append(parts, fmt.Sprintf("%s (%s)", a.Name, meta))
		}
	}
	return c.attBriefPrefix + strings.Join(parts, "; ") + "]"
}

func formatAttachmentBlock(atts []store.Attachment) string {
	return formatAttachmentBlockForLocale(atts, i18n.LocaleZhCN)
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
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	c := systemCopyForLocale(loc)
	runes := []rune(s)
	headLen := maxRunes * 40 / 100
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
