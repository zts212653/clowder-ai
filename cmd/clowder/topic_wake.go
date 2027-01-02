package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
)

func runTopicWakeCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("topic wake", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")), "Target topic ID")
	toFlag := fs.String("to", strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")), "Target agent ID to wake (defaults to $CLOWDER_AGENT_ID)")
	inFlag := fs.String("in", "", "Delay duration before wakeup (e.g. 15m, 420s, 1h30m; 10s–24h)")
	atFlag := fs.String("at", "", "Local wall-clock time HH:MM or RFC3339 timestamp (within 24h)")
	clearFlag := fs.Bool("clear", false, "Cancel any pending wake on the topic")
	statusFlag := fs.Bool("status", false, "Show the topic's current pending wake")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true,
		"-to": true, "--to": true, "-in": true, "--in": true, "-at": true, "--at": true,
	}, map[string]bool{
		"-clear": true, "--clear": true, "-status": true, "--status": true,
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiBase := resolvePeerAPIURL(*apiFlag, defaultDB)
	endpoint := apiBase + "/api/v1/topics/" + url.PathEscape(topicID) + "/wake"

	if *clearFlag {
		raw, printed, err := doTopicWakeRequest(http.MethodDelete, apiBase, endpoint, nil, *asJSON, out)
		if err != nil || printed {
			return err
		}
		var body struct {
			Canceled bool `json:"canceled"`
		}
		_ = json.Unmarshal(raw, &body)
		if body.Canceled {
			fmt.Fprintln(out, "已取消当前话题的定时唤醒。")
		} else {
			fmt.Fprintln(out, "当前话题没有待触发的定时唤醒。")
		}
		return nil
	}

	inRaw, atRaw := strings.TrimSpace(*inFlag), strings.TrimSpace(*atFlag)
	if *statusFlag || (inRaw == "" && atRaw == "" && len(fs.Args()) == 0) {
		raw, printed, err := doTopicWakeRequest(http.MethodGet, apiBase, endpoint, nil, *asJSON, out)
		if err != nil || printed {
			return err
		}
		var body struct {
			Wake *engine.TopicWake `json:"wake"`
		}
		_ = json.Unmarshal(raw, &body)
		if body.Wake == nil {
			fmt.Fprintln(out, "当前话题没有待触发的定时唤醒。")
			return nil
		}
		target := strings.TrimSpace(body.Wake.AgentID)
		if target == "" {
			target = "默认路由"
		}
		fmt.Fprintf(out, "待触发定时唤醒：%s（id=%s，目标=%s）\n%s\n",
			body.Wake.WakeAt.Local().Format("2006-01-02 15:04:05"), body.Wake.ID, target, body.Wake.Prompt)
		return nil
	}

	if (inRaw == "") == (atRaw == "") {
		return fmt.Errorf("specify exactly one of --in <duration> or --at <HH:MM|RFC3339>")
	}
	prompt, err := readTopicWakePrompt(strings.Join(fs.Args(), " "), stdin)
	if err != nil {
		return err
	}
	payload := engine.SetTopicWakeInput{AgentID: strings.TrimSpace(*toFlag), Prompt: prompt}
	if inRaw != "" {
		d, err := time.ParseDuration(inRaw)
		if err != nil {
			return fmt.Errorf("invalid --in duration %q (e.g. 15m, 420s, 1h30m): %w", inRaw, err)
		}
		secs := int64(d.Round(time.Second) / time.Second)
		if secs <= 0 {
			return fmt.Errorf("--in duration must be at least 10s")
		}
		payload.DelaySeconds = secs
	} else {
		wakeAt, err := parseTopicWakeAt(atRaw, time.Now())
		if err != nil {
			return err
		}
		payload.WakeAt = wakeAt.UTC().Format(time.RFC3339)
	}

	raw, printed, err := doTopicWakeRequest(http.MethodPut, apiBase, endpoint, payload, *asJSON, out)
	if err != nil || printed {
		return err
	}
	var body struct {
		Wake engine.TopicWake `json:"wake"`
	}
	_ = json.Unmarshal(raw, &body)
	fmt.Fprintf(out, "已设定话题定时唤醒：预计 %s 唤醒（id=%s）——本回合可直接正常收口，无需挂进程空等。\n",
		body.Wake.WakeAt.Local().Format("15:04:05"), body.Wake.ID)
	return nil
}

func doTopicWakeRequest(method, apiBase, endpoint string, payload any, asJSON bool, out io.Writer) ([]byte, bool, error) {
	var body io.Reader
	if payload != nil {
		data, err := json.Marshal(payload)
		if err != nil {
			return nil, false, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, endpoint, body)
	if err != nil {
		return nil, false, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, false, fmt.Errorf("cannot reach Clowder at %s: %w", apiBase, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("topic wake request failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			fmt.Fprintln(out)
		}
		return raw, true, nil
	}
	return raw, false, nil
}

func readTopicWakePrompt(raw string, stdin io.Reader) (string, error) {
	prompt := strings.TrimSpace(raw)
	if prompt == "-" {
		if stdin == nil {
			return "", fmt.Errorf("prompt '-' requires stdin")
		}
		data, err := io.ReadAll(stdin)
		if err != nil {
			return "", fmt.Errorf("read prompt from stdin: %w", err)
		}
		if !utf8.Valid(data) {
			return "", fmt.Errorf("stdin prompt must be valid UTF-8")
		}
		prompt = strings.TrimSpace(string(data))
	}
	if prompt == "" {
		return "", fmt.Errorf("missing wake prompt (usage: clowder topic wake --in 15m \"检查任务进度\")")
	}
	return prompt, nil
}

func parseTopicWakeAt(raw string, now time.Time) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t, nil
	}
	if t, err := time.ParseInLocation("15:04", raw, now.Location()); err == nil {
		cand := time.Date(now.Year(), now.Month(), now.Day(), t.Hour(), t.Minute(), 0, 0, now.Location())
		if !cand.After(now) {
			cand = cand.Add(24 * time.Hour)
		}
		return cand, nil
	}
	return time.Time{}, fmt.Errorf("invalid --at time %q (expected HH:MM or RFC3339)", raw)
}
