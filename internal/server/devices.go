package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) wireDeviceHooks(mgr *friends.Manager) {
	mgr.SetDeviceIncomingHandler(func(ctx context.Context, msg friends.DeviceIncomingMessage) (friends.IncomingResult, error) {
		var matchedTopicID, matchedAgentID string
		var matchedOrigin bool
		if msg.MatchedRoute != nil {
			matchedTopicID = msg.MatchedRoute.LocalTopicID
			matchedAgentID = msg.MatchedRoute.LocalAgentID
			matchedOrigin = msg.MatchedRoute.Origin
		}
		var prepareAtts func(topicID string) ([]store.Attachment, error)
		var prepared []store.Attachment
		if len(msg.Files) > 0 {
			prepareAtts = func(topicID string) ([]store.Attachment, error) {
				var err error
				prepared, err = s.materializeIncomingFriendAttachments(ctx, mgr, msg.Node.DeviceID, topicID, msg.Files)
				return prepared, err
			}
		}
		out, err := s.engine.DeliverDeviceIncoming(ctx, engine.DeviceIncomingDelivery{
			DeviceID:           msg.Node.DeviceID,
			DeviceName:         msg.Node.Name,
			FromCatName:        msg.FromCatName,
			TargetAgentID:      msg.TargetCatID,
			TargetCatName:      msg.TargetCatName,
			Via:                string(msg.Via),
			ThreadID:           msg.ThreadID,
			Text:               msg.Text,
			PrepareAttachments: prepareAtts,
			MatchedTopicID:     matchedTopicID,
			MatchedAgentID:     matchedAgentID,
			MatchedOrigin:      matchedOrigin,
		})
		if err != nil {
			removeFriendAttachments(prepared)
			return friends.IncomingResult{}, err
		}
		return friends.IncomingResult{
			LocalTopicID: out.TopicID,
			LocalAgentID: out.AgentID,
			TargetCat:    out.TargetCatName,
		}, nil
	})
	mgr.SetDevicesUpdatedObserver(func(snap friends.OwnedNodesSnapshot) {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "devices_updated",
			Data: snap,
		})
	})
	s.engine.SetDevicesPromptResolver(func(loc i18n.Locale) string {
		if !mgr.HasOwnedNodes() {
			return ""
		}
		snap := mgr.ListOwnedNodes(context.Background())
		if len(snap.Nodes) == 0 {
			return ""
		}
		names := make([]string, 0, len(snap.Nodes))
		for _, n := range snap.Nodes {
			label := strings.TrimSpace(n.Name)
			if label == "" {
				label = n.DeviceID
			}
			names = append(names, label)
		}
		return engine.BuildDevicesSystemPrompt(loc, strings.Join(names, "、"))
	})
}

func parseCrossHostSendMedia(filePaths, workRefs []string, text string) ([]string, []string, error) {
	rawFiles := make([]string, 0, len(filePaths))
	for _, fp := range filePaths {
		if trimmed := strings.TrimSpace(fp); trimmed != "" {
			rawFiles = append(rawFiles, trimmed)
		}
	}
	rawWorks := make([]string, 0, len(workRefs))
	for _, wr := range workRefs {
		if trimmed := strings.TrimSpace(wr); trimmed != "" {
			rawWorks = append(rawWorks, trimmed)
		}
	}
	if len(rawFiles) > friends.MaxFriendFilesPerMessage {
		return nil, nil, friends.ErrTooManyFriendFiles
	}
	if strings.TrimSpace(text) == "" && len(rawFiles) == 0 && len(rawWorks) == 0 {
		return nil, nil, errors.New("消息内容和附件不能同时为空")
	}
	return rawFiles, rawWorks, nil
}

func (s *Server) handleGetDevices(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeJSON(w, http.StatusOK, friends.OwnedNodesSnapshot{
			DetectedLAN: []string{},
			Nodes:       []friends.OwnedNodeView{},
		})
		return
	}
	writeJSON(w, http.StatusOK, fm.ListOwnedNodes(r.Context()))
}

func (s *Server) handlePairDevice(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		PairingURL    string `json:"pairingUrl"`
		ClientID      string `json:"clientId,omitempty"`
		ClientSignPub string `json:"clientSignPub,omitempty"`
		ClientName    string `json:"clientName,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if strings.TrimSpace(body.ClientID) == "" && strings.TrimSpace(body.ClientSignPub) == "" {
		if rm := s.remoteState.relay; rm != nil {
			if id := rm.Identity(); id != nil {
				body.ClientID = id.DeviceID()
				body.ClientSignPub = relay.B64U(id.PublicBytes())
			}
		}
	}
	node, err := fm.PairOwnedNode(r.Context(), body.PairingURL, body.ClientID, body.ClientSignPub, body.ClientName)
	if err != nil {
		switch {
		case errors.Is(err, friends.ErrDeviceOffline):
			writeErr(w, http.StatusConflict, err)
		default:
			writeRelayError(w, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, node)
}

func (s *Server) handleSignDeviceHandshake(w http.ResponseWriter, r *http.Request) {
	rm := s.remoteState.relay
	if rm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	var body struct {
		DeviceID     string `json:"deviceId"`
		ClientEphPub string `json:"clientEphPub"`
		ClientNonce  string `json:"clientNonce"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	clientID, clientSignPub, sig, err := rm.SignDesktopHandshakeInit(body.DeviceID, body.ClientEphPub, body.ClientNonce)
	if err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"clientId":      clientID,
		"clientSignPub": clientSignPub,
		"sig":           sig,
	})
}

func (s *Server) handleIssueDeviceClientVoucher(w http.ResponseWriter, r *http.Request) {
	if !relay.IsRemoteTunnel(r.Context()) {
		writeErr(w, http.StatusForbidden, errors.New("voucher requires authenticated remote tunnel"))
		return
	}
	callerClientID := relay.RemoteClientID(r.Context())
	if callerClientID == "" {
		writeErr(w, http.StatusForbidden, errors.New("remote client identity unavailable"))
		return
	}
	rm := s.remoteState.relay
	if rm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("relay manager unavailable"))
		return
	}
	targetID := strings.TrimSpace(r.PathValue("id"))
	voucher, err := rm.IssueClientVoucher(targetID, callerClientID)
	if err != nil {
		switch {
		case errors.Is(err, relay.ErrClientNotFound):
			writeErr(w, http.StatusForbidden, err)
		default:
			writeRelayError(w, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, voucher)
}

func (s *Server) handleProbeDevice(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	node, err := fm.ProbeOwnedNode(r.Context(), id)
	if err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, node)
}

func (s *Server) handleUpdateDevice(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name           *string   `json:"name"`
		ManualLANAddrs *[]string `json:"manualLanAddrs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	node, err := fm.UpdateOwnedNode(id, body.Name, body.ManualLANAddrs)
	if err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, node)
}

func (s *Server) handleDeleteDevice(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := fm.RemoveOwnedNode(id); err != nil {
		writeRelayError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, fm.ListOwnedNodes(r.Context()))
}

func (s *Server) handleSendDeviceMessage(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		Device        string   `json:"device"`
		Cat           string   `json:"cat,omitempty"`
		Text          string   `json:"text"`
		FilePaths     []string `json:"filePaths,omitempty"`
		WorkRefs      []string `json:"workRefs,omitempty"`
		ThreadID      string   `json:"threadId,omitempty"`
		BoundThreadID string   `json:"boundThreadId,omitempty"`
		BoundDeviceID string   `json:"boundDeviceId,omitempty"`
		TopicID       string   `json:"topicId,omitempty"`
		AgentID       string   `json:"agentId,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}

	if rm := s.remoteState.relay; rm != nil {
		if err := rm.CheckRemoteAccess(); err != nil {
			writeRelayError(w, err)
			return
		}
	}
	rawFiles, rawWorks, err := parseCrossHostSendMedia(body.FilePaths, body.WorkRefs, body.Text)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	node, err := fm.ResolveOwnedNode(body.Device)
	if err != nil {
		writeRelayError(w, err)
		return
	}

	validatedFiles := make([]string, 0, len(rawFiles)+len(rawWorks))
	for _, fp := range rawFiles {
		realPath, vErr := s.validateFriendUploadPath(fp)
		if vErr != nil {
			writeErr(w, http.StatusBadRequest, vErr)
			return
		}
		validatedFiles = append(validatedFiles, realPath)
	}
	if len(rawWorks) > 0 {
		if s.engine == nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
			return
		}
		stageDir, dErr := s.engine.StagingAttachmentsDir()
		if dErr != nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
			return
		}
		stagedWorks, cleanupFn, stStatus, stErr := s.stageWorkRefsForTransfer(r.Context(), rawWorks, stageDir)
		if stErr != nil {
			writeErr(w, stStatus, stErr)
			return
		}
		defer cleanupFn()
		for _, sf := range stagedWorks {
			validatedFiles = append(validatedFiles, sf.Path)
		}
	}
	if len(validatedFiles) > friends.MaxFriendFilesPerMessage {
		writeErr(w, http.StatusBadRequest, friends.ErrTooManyFriendFiles)
		return
	}

	topicID, ok := s.resolveOptionalTopicID(r.Context(), w, body.TopicID)
	if !ok {
		return
	}
	agentID := strings.TrimSpace(body.AgentID)
	isDeviceTopic := false
	if topicID != "" && s.store != nil {
		if tp, terr := s.store.GetTopic(r.Context(), topicID); terr == nil {
			isDeviceTopic = store.IsDeviceTopicExternalKey(tp.ExternalKey)
		}
	}

	resolvedThreadID := strings.TrimSpace(body.ThreadID)
	if resolvedThreadID == "" {
		bt := strings.TrimSpace(body.BoundThreadID)
		bd := strings.TrimSpace(body.BoundDeviceID)
		if bt != "" && bd != "" && bd == node.DeviceID && friends.IsSafeIdentifier(bt) {
			resolvedThreadID = bt
		} else if s.engine != nil && topicID != "" && agentID != "" {
			if activeDev, activeThread := s.engine.ActiveDeviceTurnBinding(topicID, agentID); activeDev == node.DeviceID && activeThread != "" {
				resolvedThreadID = activeThread
			}
		}
	}

	fromCatName := ""
	if agentID != "" && s.store != nil {
		if ag, gErr := s.store.GetAgent(r.Context(), agentID); gErr == nil {
			if strings.TrimSpace(ag.DisplayName) != "" {
				fromCatName = ag.DisplayName
			} else {
				fromCatName = ag.Name
			}
		}
	}

	req := friends.DeviceSendRequest{
		DeviceID:      node.DeviceID,
		TargetCat:     strings.TrimSpace(body.Cat),
		Text:          strings.TrimSpace(body.Text),
		FilePaths:     validatedFiles,
		ThreadID:      resolvedThreadID,
		LocalTopicID:  topicID,
		LocalAgentID:  agentID,
		LocalCatName:  fromCatName,
		IsDeviceTopic: isDeviceTopic,
	}

	var atts []store.Attachment
	if len(req.FilePaths) > 0 && topicID != "" && s.engine != nil {
		tmpFriendReq := friends.SendRequest{FilePaths: append([]string(nil), req.FilePaths...)}
		snapAtts, serr := s.snapshotFriendAttachments(topicID, &tmpFriendReq)
		if serr != nil {
			writeErr(w, http.StatusBadRequest, serr)
			return
		}
		atts = snapAtts
		req.FilePaths = tmpFriendReq.FilePaths
		req.FileNames = tmpFriendReq.FileNames
	}

	res, sendErr := fm.SendDeviceMessage(r.Context(), req)
	if s.engine != nil && topicID != "" {
		_, _ = s.engine.RecordDeviceOutbound(r.Context(), engine.DeviceOutboundRecord{
			TopicID:       topicID,
			FromAgentID:   agentID,
			FromCatName:   fromCatName,
			DeviceID:      node.DeviceID,
			DeviceName:    node.Name,
			TargetCatName: res.TargetCat,
			Via:           string(res.Via),
			LatencyMS:     res.LatencyMS,
			ThreadID:      res.ThreadID,
			Text:          req.Text,
			Attachments:   atts,
			Offline:       res.Offline,
			ErrorText:     res.Error,
		})
	}
	if sendErr != nil {
		if errors.Is(sendErr, friends.ErrDeviceOffline) {
			writeJSON(w, http.StatusConflict, res)
			return
		}
		writeRelayError(w, sendErr)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
