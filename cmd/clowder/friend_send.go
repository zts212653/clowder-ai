package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
)

type friendSendArgs struct {
	apiFlag             string
	targetCat           string
	files               []string
	works               []string
	threadID            string
	boundThreadID       string
	boundFriendDeviceID string
	topicID             string
	agentID             string
	asJSON              bool
	showHelp            bool
	pos                 []string
}

func parseFriendSendArgs(args []string) friendSendArgs {
	return parseCrossHostSendArgs(args, "CLOWDER_FRIEND_THREAD_ID", "CLOWDER_FRIEND_DEVICE_ID")
}

func parseCrossHostSendArgs(args []string, boundThreadEnv, boundDeviceEnv string) friendSendArgs {
	envTopicID := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	envAgentID := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	out := friendSendArgs{
		topicID: envTopicID,
		agentID: envAgentID,
	}
	explicitThread := false
	explicitTopic := false
	explicitAgent := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			out.apiFlag = args[i]
		case strings.HasPrefix(a, "--api="):
			out.apiFlag = strings.TrimPrefix(a, "--api=")
		case a == "--cat" && i+1 < len(args):
			i++
			out.targetCat = args[i]
		case strings.HasPrefix(a, "--cat="):
			out.targetCat = strings.TrimPrefix(a, "--cat=")
		case a == "--file":
			if i+1 == len(args) {
				out.files = append(out.files, "")
				break
			}
			i++
			out.files = append(out.files, strings.TrimSpace(args[i]))
		case strings.HasPrefix(a, "--file="):
			out.files = append(out.files, strings.TrimSpace(strings.TrimPrefix(a, "--file=")))
		case a == "--work":
			if i+1 == len(args) {
				out.works = append(out.works, "")
				break
			}
			i++
			out.works = append(out.works, strings.TrimSpace(args[i]))
		case strings.HasPrefix(a, "--work="):
			out.works = append(out.works, strings.TrimSpace(strings.TrimPrefix(a, "--work=")))
		case a == "--thread" && i+1 < len(args):
			i++
			out.threadID = strings.TrimSpace(args[i])
			explicitThread = out.threadID != ""
		case strings.HasPrefix(a, "--thread="):
			out.threadID = strings.TrimSpace(strings.TrimPrefix(a, "--thread="))
			explicitThread = out.threadID != ""
		case a == "--topic" && i+1 < len(args):
			i++
			out.topicID = strings.TrimSpace(args[i])
			explicitTopic = true
		case strings.HasPrefix(a, "--topic="):
			out.topicID = strings.TrimSpace(strings.TrimPrefix(a, "--topic="))
			explicitTopic = true
		case a == "--agent" && i+1 < len(args):
			i++
			out.agentID = strings.TrimSpace(args[i])
			explicitAgent = true
		case strings.HasPrefix(a, "--agent="):
			out.agentID = strings.TrimSpace(strings.TrimPrefix(a, "--agent="))
			explicitAgent = true
		case a == "--json":
			out.asJSON = true
		case a == "-h" || a == "--help":
			out.showHelp = true
			return out
		default:
			out.pos = append(out.pos, a)
		}
	}
	topicSwitched := explicitTopic && out.topicID != envTopicID
	agentSwitched := explicitAgent && out.agentID != envAgentID
	if !explicitThread && !topicSwitched && !agentSwitched {
		bt := strings.TrimSpace(os.Getenv(boundThreadEnv))
		bf := strings.TrimSpace(os.Getenv(boundDeviceEnv))
		if bt != "" && bf != "" {
			out.boundThreadID = bt
			out.boundFriendDeviceID = bf
		}
	}
	return out
}

func postCrossHostSend(
	parsed friendSendArgs,
	defaultDB string,
	stdin io.Reader,
	targetField, boundDeviceField, endpointPath string,
) (int, []byte, error) {
	text := strings.TrimSpace(strings.Join(parsed.pos[1:], " "))
	if text == "" && stdin != nil {
		if fi, err := os.Stdin.Stat(); err == nil && (fi.Mode()&os.ModeCharDevice) == 0 {
			if b, rerr := io.ReadAll(stdin); rerr == nil {
				text = strings.TrimSpace(string(b))
			}
		}
	}
	absFiles := make([]string, 0, len(parsed.files))
	for _, fp := range parsed.files {
		if fp == "" {
			return 0, nil, errors.New("--file 需要文件路径")
		}
		abs, err := filepath.Abs(fp)
		if err != nil {
			return 0, nil, err
		}
		absFiles = append(absFiles, abs)
	}
	workRefs := make([]string, 0, len(parsed.works))
	for _, wr := range parsed.works {
		if wr == "" {
			return 0, nil, errors.New("--work 需要作品 ID 或 slug")
		}
		workRefs = append(workRefs, wr)
	}
	if text == "" && len(absFiles) == 0 && len(workRefs) == 0 {
		return 0, nil, errors.New("消息内容和附件不能同时为空")
	}
	apiURL := resolvePeerAPIURL(parsed.apiFlag, defaultDB)
	if apiURL == "" {
		return 0, nil, errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	payload := map[string]any{
		targetField: strings.TrimSpace(parsed.pos[0]),
		"cat":       parsed.targetCat,
		"text":      text,
		"threadId":  parsed.threadID,
		"topicId":   parsed.topicID,
		"agentId":   parsed.agentID,
	}
	if len(absFiles) > 0 {
		payload["filePaths"] = absFiles
	}
	if len(workRefs) > 0 {
		payload["workRefs"] = workRefs
	}
	if parsed.boundThreadID != "" && parsed.boundFriendDeviceID != "" {
		payload["boundThreadId"] = parsed.boundThreadID
		payload[boundDeviceField] = parsed.boundFriendDeviceID
	}
	body, _ := json.Marshal(payload)
	// Text-only sends use a tight 20s timeout. File/work sends may stream arbitrary multi-GB
	// payloads over direct LAN, so leave total HTTP duration unbounded on this loopback call
	// and rely on the daemon's own active-idle LAN deadlines (and dial timeout) for liveness.
	client := &http.Client{Timeout: 20 * time.Second}
	if len(absFiles)+len(workRefs) > 0 {
		client = &http.Client{
			Transport: &http.Transport{
				DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			},
		}
	}
	resp, err := client.Post(apiURL+endpointPath, "application/json", bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw, nil
}

func runFriendSendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	// Allow flags interleaved with positional arguments (e.g. `friend send 泽丰 --cat 砚砚 "hi"`).
	parsed := parseFriendSendArgs(args)
	if parsed.showHelp {
		printFriendUsage(out)
		return nil
	}
	if len(parsed.pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing friend name or device ID")
	}
	statusCode, raw, err := postCrossHostSend(parsed, defaultDB, stdin, "friend", "boundFriendDeviceId", "/api/v1/friends/send")
	if err != nil {
		return err
	}
	if parsed.asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			_, _ = fmt.Fprintln(out)
		}
		if statusCode >= 300 {
			return fmt.Errorf("friend send failed (%d)", statusCode)
		}
		return nil
	}

	if statusCode == http.StatusAccepted {
		_, err := fmt.Fprintln(out, "已提交给主人确认，消息尚未发送，请等待审批结果，勿重复发送。")
		return err
	}
	var res friends.SendResult
	if json.Unmarshal(raw, &res) == nil && res.Offline {
		return fmt.Errorf("对方离线，消息未送达：%s（请等对方上线后重试）", res.Error)
	}
	if statusCode >= 300 {
		return fmt.Errorf("发送失败 (%d): %s", statusCode, strings.TrimSpace(string(raw)))
	}
	viaText := "腾讯云中继"
	if res.Via == friends.ViaLAN {
		viaText = "内网直连"
	}
	catText := res.TargetCat
	if catText == "" {
		catText = "默认接待猫"
	}
	if len(res.Files) > 0 {
		fmt.Fprintf(out, "已送达 %s · %s（%s %dms，附件=%d，thread=%s）\n", res.FriendName, catText, viaText, res.LatencyMS, len(res.Files), res.ThreadID)
	} else {
		fmt.Fprintf(out, "已送达 %s · %s（%s %dms，thread=%s）\n", res.FriendName, catText, viaText, res.LatencyMS, res.ThreadID)
	}
	return nil
}
