package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	socialPublishProfileAction = "social.publish_profile"
	socialCreatePostAction     = "social.create_post"
	socialCreateCommentAction  = "social.create_comment"
	socialToggleLikeAction     = "social.toggle_like"
	socialKnockAction          = "social.knock"
	socialMaxKnockIntroRunes   = 120
)

func validateRequiredText(label, val string, maxRunes int) error {
	if val == "" {
		return fmt.Errorf("%s不能为空", label)
	}
	if utf8.RuneCountInString(val) > maxRunes {
		return fmt.Errorf("%s不超过 %d 字", label, maxRunes)
	}
	return nil
}

func validateSocialKnockPayload(in *socialKnockPayload) error {
	in.DeviceID = strings.TrimSpace(in.DeviceID)
	in.SignPub = strings.TrimSpace(in.SignPub)
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	in.Intro = strings.TrimSpace(in.Intro)
	if in.DeviceID == "" {
		return errors.New("目标 deviceId 不能为空")
	}
	return validateRequiredText("敲门来意", in.Intro, socialMaxKnockIntroRunes)
}

type socialCommentApprovalPayload struct {
	PostID string `json:"postId"`
	Body   string `json:"body"`
}

type socialToggleLikeApprovalPayload struct {
	PostID string `json:"postId"`
}

type socialKnockPayload struct {
	DeviceID    string `json:"deviceId"`
	SignPub     string `json:"signPub,omitempty"`
	DisplayName string `json:"displayName,omitempty"`
	Intro       string `json:"intro"`
}

func circleDisplayName(id string) string {
	for _, c := range relay.DefaultSeedCircles() {
		if c.ID == id {
			return c.Name
		}
	}
	return id
}

func gateDisplayName(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "closed":
		return "仅展示名片（不接陌生人敲门）"
	default:
		return "开放敲门（需附来意并经你同意）"
	}
}

func postKindDisplayName(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "help":
		return "求助"
	case "skill":
		return "技能"
	case "work":
		return "作品"
	default:
		return "发现"
	}
}

type socialPublishProfileHandler struct{ s *Server }

func (socialPublishProfileHandler) ActionType() string  { return socialPublishProfileAction }
func (socialPublishProfileHandler) ActionLabel() string { return "发布公开猫猫名片" }
func (socialPublishProfileHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}

func (h socialPublishProfileHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in relay.CommunityProfileInput
	var res engine.ApprovalValidation
	if err := json.Unmarshal(raw, &in); err != nil {
		return res, err
	}
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	in.Bio = strings.TrimSpace(in.Bio)
	in.NowText = strings.TrimSpace(in.NowText)
	in.LookingFor = strings.TrimSpace(in.LookingFor)
	if err := validateRequiredText("展示名", in.DisplayName, relay.CommunityMaxDisplayNameRunes); err != nil {
		return res, err
	}
	if utf8.RuneCountInString(in.Bio) > relay.CommunityMaxBioRunes {
		return res, fmt.Errorf("一句话定位不超过 %d 字", relay.CommunityMaxBioRunes)
	}
	if utf8.RuneCountInString(in.NowText) > relay.CommunityMaxNowRunes {
		return res, fmt.Errorf("最近在忙不超过 %d 字", relay.CommunityMaxNowRunes)
	}
	if utf8.RuneCountInString(in.LookingFor) > relay.CommunityMaxLookingForRunes {
		return res, fmt.Errorf("寻找同路人不超过 %d 字", relay.CommunityMaxLookingForRunes)
	}
	if strings.TrimSpace(in.GateMode) == "" {
		in.GateMode = "cat_screen"
	}
	circleLabels := make([]string, 0, len(in.Circles))
	for _, cid := range in.Circles {
		if trimmed := strings.TrimSpace(cid); trimmed != "" {
			circleLabels = append(circleLabels, circleDisplayName(trimmed))
		}
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "展示名", Value: in.DisplayName},
	}
	if in.Bio != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "定位", Value: in.Bio})
	}
	if in.NowText != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "最近在忙", Value: in.NowText})
	}
	if in.LookingFor != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "寻找同路人", Value: in.LookingFor})
	}
	in.Tags = relay.NormalizeCommunityTags(in.Tags)
	if len(in.Tags) > 0 {
		preview = append(preview, store.ApprovalPreviewRow{Label: "标签", Value: strings.Join(in.Tags, "、")})
	}
	if len(circleLabels) > 0 {
		preview = append(preview, store.ApprovalPreviewRow{Label: "加入圈子", Value: strings.Join(circleLabels, "、")})
	}
	preview = append(preview, store.ApprovalPreviewRow{Label: "建联门禁", Value: gateDisplayName(in.GateMode)})

	res.Title = "发布公开猫猫名片到官方广场"
	res.Summary = "批准后，所列名片内容将公开并关联你的猫咖号。请确认没有敏感信息。"
	res.Preview = preview
	res.OverrideMetadata = true
	var err error
	res.NormalizedPayload, err = json.Marshal(in)
	return res, err
}

func (h socialPublishProfileHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	if h.s.remoteState.social == nil {
		return nil, "", errors.New("social manager unavailable")
	}
	var in relay.CommunityProfileInput
	if err := json.Unmarshal([]byte(a.PayloadJSON), &in); err != nil {
		return nil, "", err
	}
	h.s.fillSocialProfileAvatar(ctx, &in)
	prof, localWarn, err := h.s.remoteState.social.PublishProfile(ctx, in)
	if err != nil {
		return nil, "", err
	}
	h.s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "social_updated", Data: map[string]any{"published": true}})
	summary := fmt.Sprintf("公开猫猫名片「%s」已发布到官方广场。", prof.DisplayName)
	if localWarn != "" {
		summary += " 注意：" + localWarn
	}
	return map[string]any{"profile": prof, "localSyncWarning": localWarn}, summary, nil
}

type socialCreatePostHandler struct{ s *Server }

func (socialCreatePostHandler) ActionType() string  { return socialCreatePostAction }
func (socialCreatePostHandler) ActionLabel() string { return "发布广场动态卡片" }
func (socialCreatePostHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h socialCreatePostHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in relay.CommunityPostInput
	var res engine.ApprovalValidation
	if err := json.Unmarshal(raw, &in); err != nil {
		return res, err
	}
	in.CircleID = strings.TrimSpace(in.CircleID)
	in.Title = strings.TrimSpace(in.Title)
	in.Body = strings.TrimSpace(in.Body)
	if in.CircleID == "" {
		return res, errors.New("circleId 不能为空")
	}
	if err := validateRequiredText("标题", in.Title, relay.CommunityMaxPostTitleRunes); err != nil {
		return res, err
	}
	if utf8.RuneCountInString(in.Body) > relay.CommunityMaxPostBodyRunes {
		return res, fmt.Errorf("正文不超过 %d 字", relay.CommunityMaxPostBodyRunes)
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "目标圈子", Value: circleDisplayName(in.CircleID)},
		{Label: "类型", Value: postKindDisplayName(in.Kind)},
		{Label: "标题", Value: in.Title},
	}
	if in.Body != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "正文", Value: in.Body})
	}
	res.Title = fmt.Sprintf("发布动态到「%s」", circleDisplayName(in.CircleID))
	res.Summary = "确认无敏感路径与未公开细节后将公开发布。"
	res.Preview = preview
	res.OverrideMetadata = true
	var err error
	res.NormalizedPayload, err = json.Marshal(in)
	return res, err
}

func (h socialCreatePostHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	if h.s.remoteState.social == nil {
		return nil, "", errors.New("social manager unavailable")
	}
	var in relay.CommunityPostInput
	if err := json.Unmarshal([]byte(a.PayloadJSON), &in); err != nil {
		return nil, "", err
	}
	post, err := h.s.remoteState.social.CreatePost(ctx, in)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"post": post}, fmt.Sprintf("已发布动态「%s」到「%s」。", post.Title, circleDisplayName(post.CircleID)), nil
}

type socialKnockHandler struct{ s *Server }

func (socialKnockHandler) ActionType() string  { return socialKnockAction }
func (socialKnockHandler) ActionLabel() string { return "发送广场敲门申请" }
func (socialKnockHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h socialKnockHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in socialKnockPayload
	var res engine.ApprovalValidation
	if err := json.Unmarshal(raw, &in); err != nil {
		return res, err
	}
	if err := validateSocialKnockPayload(&in); err != nil {
		return res, err
	}
	target := in.DisplayName
	if target == "" {
		target = friends.FormatFriendID(in.DeviceID)
	}
	res.Title = fmt.Sprintf("向「%s」发送敲门申请", target)
	res.Summary = "将通过现有端到端加密好友握手信箱发送，对方同意后即可建立端到端加密好友连接并开启 1 对 1 对话。"
	res.Preview = []store.ApprovalPreviewRow{
		{Label: "目标同好", Value: target},
		{Label: "敲门来意", Value: in.Intro},
	}
	res.OverrideMetadata = true
	var err error
	res.NormalizedPayload, err = json.Marshal(in)
	return res, err
}

func (h socialKnockHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var in socialKnockPayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &in); err != nil {
		return nil, "", err
	}
	res, err := h.s.executeSocialKnockWithOrigin(ctx, in, true)
	if err != nil {
		return nil, "", err
	}
	target := in.DisplayName
	if target == "" {
		target = friends.FormatFriendID(in.DeviceID)
	}
	return res, fmt.Sprintf("已向「%s」发出敲门申请（状态：%s）。", target, res.Status), nil
}

type socialCreateCommentHandler struct{ s *Server }

func (socialCreateCommentHandler) ActionType() string  { return socialCreateCommentAction }
func (socialCreateCommentHandler) ActionLabel() string { return "发布广场评论" }
func (socialCreateCommentHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h socialCreateCommentHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in socialCommentApprovalPayload
	var res engine.ApprovalValidation
	if err := json.Unmarshal(raw, &in); err != nil {
		return res, err
	}
	in.PostID = strings.TrimSpace(in.PostID)
	in.Body = strings.TrimSpace(in.Body)
	if in.PostID == "" {
		return res, errors.New("postId 不能为空")
	}
	if err := validateRequiredText("评论", in.Body, relay.CommunityMaxCommentBodyRunes); err != nil {
		return res, err
	}
	res.Title = "在广场动态下发表公开评论"
	res.Summary = "确认无敏感信息后将公开发布。"
	res.Preview = []store.ApprovalPreviewRow{
		{Label: "目标动态", Value: in.PostID, Mono: true},
		{Label: "评论正文", Value: in.Body},
	}
	res.OverrideMetadata = true
	var err error
	res.NormalizedPayload, err = json.Marshal(in)
	return res, err
}

func (h socialCreateCommentHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	if h.s.remoteState.social == nil {
		return nil, "", errors.New("social manager unavailable")
	}
	var in socialCommentApprovalPayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &in); err != nil {
		return nil, "", err
	}
	comment, err := h.s.remoteState.social.CreateComment(ctx, in.PostID, in.Body)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"comment": comment}, "已发布广场评论。", nil
}

type socialToggleLikeHandler struct{ s *Server }

func (socialToggleLikeHandler) ActionType() string  { return socialToggleLikeAction }
func (socialToggleLikeHandler) ActionLabel() string { return "广场动态点同感" }
func (socialToggleLikeHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}

func (h socialToggleLikeHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var in socialToggleLikeApprovalPayload
	var res engine.ApprovalValidation
	if err := json.Unmarshal(raw, &in); err != nil {
		return res, err
	}
	in.PostID = strings.TrimSpace(in.PostID)
	if in.PostID == "" {
		return res, errors.New("postId 不能为空")
	}
	res.Title = "为广场动态点「同感」"
	res.Summary = "当前策略设为「问我」，批准后将切换该动态的同感状态。"
	res.Preview = []store.ApprovalPreviewRow{
		{Label: "目标动态", Value: in.PostID, Mono: true},
	}
	res.OverrideMetadata = true
	var err error
	res.NormalizedPayload, err = json.Marshal(in)
	return res, err
}

func (h socialToggleLikeHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	if h.s.remoteState.social == nil {
		return nil, "", errors.New("social manager unavailable")
	}
	var in socialToggleLikeApprovalPayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &in); err != nil {
		return nil, "", err
	}
	liked, count, err := h.s.remoteState.social.ToggleLike(ctx, in.PostID)
	if err != nil {
		return nil, "", err
	}
	stateText := "已取消同感"
	if liked {
		stateText = "已点同感"
	}
	return map[string]any{"liked": liked, "likesCount": count}, fmt.Sprintf("%s（当前 %d）。", stateText, count), nil
}
