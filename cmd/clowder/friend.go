package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
)

func runFriendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printFriendUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runFriendListCLI(rest, defaultDB, out)
	case "send":
		return runFriendSendCLI(rest, defaultDB, stdin, out)
	case "id", "card":
		return runFriendCardCLI(rest, defaultDB, out)
	case "add":
		return runFriendAddCLI(rest, defaultDB, out)
	case "requests", "req":
		return runFriendRequestsCLI(rest, defaultDB, out)
	case "accept", "approve":
		return runFriendAcceptCLI(rest, defaultDB, out)
	case "reject", "decline":
		return runFriendRejectCLI(rest, defaultDB, out)
	case "rm", "remove", "delete", "del":
		return runFriendRemoveCLI(rest, defaultDB, out)
	case "probe", "ping":
		return runFriendProbeCLI(rest, defaultDB, out)
	default:
		printFriendUsage(out)
		return fmt.Errorf("unknown friend subcommand %q (expected: list | id | add | requests | accept | reject | send | rm | probe)", sub)
	}
}

func printFriendUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder friend list [--json]")
	fmt.Fprintln(w, "  clowder friend id [--json]")
	fmt.Fprintln(w, "  clowder friend add <friendIdOrCard> [--note <msg>] [--alias <name>] [--json]")
	fmt.Fprintln(w, "  clowder friend requests [--json]")
	fmt.Fprintln(w, "  clowder friend accept <nameOrId> [--alias <name>] [--json]")
	fmt.Fprintln(w, "  clowder friend reject <nameOrId> [--json]")
	fmt.Fprintln(w, "  clowder friend send <friendNameOrId> [--cat <catName>] [--file <path>]... [--work <id|slug>[:vN]]... [--thread <id>] [message]")
	fmt.Fprintln(w, "  clowder friend rm <friendNameOrId>... [--api <url>] [--json]")
	fmt.Fprintln(w, "  clowder friend probe <friendNameOrId> [--json]")
}

func runFriendListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(apiURL + "/api/v1/friends")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("GET /api/v1/friends (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if *asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var snap friends.SnapshotView
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	fmt.Fprintf(out, "本机：%s（猫咖号：%s）\n", snap.Profile.DisplayName, snap.FriendID)
	if len(snap.IncomingRequests) > 0 {
		fmt.Fprintf(out, "待同意的好友申请：%d 条（运行 `clowder friend requests` 查看）\n", len(snap.IncomingRequests))
	}
	if len(snap.Friends) == 0 {
		fmt.Fprintln(out, "暂无猫猫好友（分享你的猫咖号给朋友，或运行 `clowder friend add <猫咖号>` 发送好友申请）。")
		return nil
	}
	for _, f := range snap.Friends {
		statusLabel := "离线"
		switch f.Status {
		case friends.ViaLAN:
			if f.LatencyMS > 0 {
				statusLabel = fmt.Sprintf("内网直连 %dms", f.LatencyMS)
			} else {
				statusLabel = "内网直连"
			}
		case friends.ViaRelay:
			if f.LatencyMS > 0 {
				statusLabel = fmt.Sprintf("中继在线 %dms", f.LatencyMS)
			} else {
				statusLabel = "中继在线"
			}
		}
		var catNames []string
		for _, c := range f.Cats {
			if c.IsDefault {
				catNames = append(catNames, c.Name+"(默认)")
			} else {
				catNames = append(catNames, c.Name)
			}
		}
		catsStr := "—"
		if len(catNames) > 0 {
			catsStr = strings.Join(catNames, ", ")
		}
		fmt.Fprintf(out, "- %s (%s) [%s] · 公开猫：%s\n", f.Name, f.DeviceID, statusLabel, catsStr)
	}
	return nil
}

func runFriendCardCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend id", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(apiURL + "/api/v1/friends/card")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("获取猫咖名片失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if *asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var card friends.FriendCard
	if err := json.Unmarshal(raw, &card); err != nil {
		return err
	}
	fmt.Fprintf(out, "永久猫咖号（加好友需你同意）：\n%s\n", card.FriendID)
	if card.CardCode != "" {
		fmt.Fprintf(out, "\n离线名片码（纯内网可用）：\n%s\n", card.CardCode)
	}
	return nil
}

func runFriendAddCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag, alias, note string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--alias" && i+1 < len(args):
			i++
			alias = args[i]
		case a == "--note" && i+1 < len(args):
			i++
			note = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing friend ID or card code")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	body, _ := json.Marshal(map[string]any{"code": pos[0], "alias": alias, "note": note})
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Post(apiURL+"/api/v1/friends/add", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("添加好友失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var payload struct {
		Status  string                     `json:"status"`
		Friend  *friends.FriendView        `json:"friend"`
		Request *friends.FriendRequestView `json:"request"`
		Via     friends.TransportVia       `json:"via"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	viaText := "腾讯云中继"
	if payload.Via == friends.ViaLAN {
		viaText = "内网直连"
	}
	if payload.Status == "accepted" && payload.Friend != nil {
		fmt.Fprintf(out, "已添加猫猫好友：%s (%s)，通道：%s\n", payload.Friend.Name, payload.Friend.FriendID, viaText)
		return nil
	}
	if payload.Status == "queued" {
		if payload.Request != nil && payload.Request.Delivery == friends.RequestDeliveryMailbox {
			fmt.Fprintf(out, "对方当前离线，已将加密好友申请存入中继推送队列（%s），上线后自动送达。\n", payload.Request.FriendID)
			return nil
		}
		if payload.Request != nil {
			fmt.Fprintf(out, "对方当前离线，已将好友申请放入本机队列（%s），对方上线后自动发送。\n", payload.Request.FriendID)
			return nil
		}
		fmt.Fprintln(out, "对方当前离线，好友申请已加入队列，上线后自动推送。")
		return nil
	}
	if payload.Request != nil {
		fmt.Fprintf(out, "已向 %s (%s) 发送好友申请，等待对方同意（通道：%s）\n", payload.Request.Name, payload.Request.FriendID, viaText)
		return nil
	}
	fmt.Fprintln(out, "好友申请已发送，等待对方同意。")
	return nil
}

func runFriendRequestsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend requests", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	var snap friends.SnapshotView
	if err := companionDoJSON(http.MethodGet, apiURL+"/api/v1/friends", nil, nil, &snap); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{
			"incoming": snap.IncomingRequests,
			"outgoing": snap.OutgoingRequests,
		})
	}
	if len(snap.IncomingRequests) == 0 && len(snap.OutgoingRequests) == 0 {
		fmt.Fprintln(out, "暂无待处理的好友申请。")
		return nil
	}
	if len(snap.IncomingRequests) > 0 {
		fmt.Fprintln(out, "收到的好友申请：")
		for _, r := range snap.IncomingRequests {
			notePart := ""
			if r.Note != "" {
				notePart = fmt.Sprintf(" · 备注：%s", r.Note)
			}
			fmt.Fprintf(out, "- %s (%s)%s\n", r.Name, r.FriendID, notePart)
		}
	}
	if len(snap.OutgoingRequests) > 0 {
		fmt.Fprintln(out, "已发出的好友申请：")
		for _, r := range snap.OutgoingRequests {
			state := "等待对方同意"
			switch r.Delivery {
			case friends.RequestDeliveryMailbox:
				state = "对方离线·待上线推送"
			case friends.RequestDeliveryLocal:
				state = "本机队列·待上线发送"
			}
			fmt.Fprintf(out, "- %s (%s) [%s]\n", r.Name, r.FriendID, state)
		}
	}
	return nil
}

func runFriendAcceptCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag, alias string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--alias" && i+1 < len(args):
			i++
			alias = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		return errors.New("usage: clowder friend accept <nameOrId> [--alias <name>] [--json]")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	body, _ := json.Marshal(map[string]any{"alias": alias})
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Post(
		apiURL+"/api/v1/friends/requests/"+url.PathEscape(pos[0])+"/accept",
		"application/json",
		bytes.NewReader(body),
	)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("同意好友申请失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var payload struct {
		Friend friends.FriendView `json:"friend"`
		Synced bool               `json:"synced"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	if payload.Synced {
		fmt.Fprintf(out, "已同意好友申请：%s (%s)\n", payload.Friend.Name, payload.Friend.FriendID)
	} else {
		fmt.Fprintf(out, "已同意好友申请：%s (%s)（对方当前离线，上线后自动同步）\n", payload.Friend.Name, payload.Friend.FriendID)
	}
	return nil
}

func runFriendRejectCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		return errors.New("usage: clowder friend reject <nameOrId> [--json]")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Post(
		apiURL+"/api/v1/friends/requests/"+url.PathEscape(pos[0])+"/reject",
		"application/json",
		strings.NewReader("{}"),
	)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("拒绝好友申请失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	fmt.Fprintf(out, "已拒绝好友申请：%s\n", pos[0])
	return nil
}

func runFriendProbeCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing friend name or device ID")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Post(apiURL+"/api/v1/friends/"+url.PathEscape(pos[0])+"/probe", "application/json", strings.NewReader("{}"))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("测通失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var payload struct {
		Friend friends.FriendView `json:"friend"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	fmt.Fprintf(out, "%s：%s（%dms）\n", payload.Friend.Name, payload.Friend.Status, payload.Friend.LatencyMS)
	return nil
}

func runFriendRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	targets := fs.Args()
	if len(targets) == 0 {
		return errors.New("usage: clowder friend rm <friendNameOrId>... [--api <url>] [--json]")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	var snap friends.SnapshotView
	if err := companionDoJSON(http.MethodGet, apiURL+"/api/v1/friends", nil, nil, &snap); err != nil {
		return err
	}
	resolved, err := resolveFriendTargets(snap.Friends, targets)
	if err != nil {
		return err
	}
	removed := make([]friends.FriendView, 0, len(resolved))
	for _, f := range resolved {
		if err := companionDoJSON(http.MethodDelete, apiURL+"/api/v1/friends/"+url.PathEscape(f.DeviceID), nil, nil, nil); err != nil {
			return fmt.Errorf("remove friend %q (%s) failed: %w", f.Name, f.DeviceID, err)
		}
		removed = append(removed, f)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, f := range removed {
		fmt.Fprintf(out, cliT("已删除猫猫好友：%s (%s)\n", "Removed friend: %s (%s)\n"), f.Name, f.DeviceID)
	}
	return nil
}

func resolveFriendTargets(list []friends.FriendView, queries []string) ([]friends.FriendView, error) {
	seen := make(map[string]bool, len(queries))
	out := make([]friends.FriendView, 0, len(queries))
	for _, q := range queries {
		f, err := resolveFriendTarget(list, q)
		if err != nil {
			return nil, err
		}
		if seen[f.DeviceID] {
			continue
		}
		seen[f.DeviceID] = true
		out = append(out, f)
	}
	return out, nil
}

func resolveFriendTarget(list []friends.FriendView, raw string) (friends.FriendView, error) {
	q := strings.TrimSpace(raw)
	if q == "" {
		return friends.FriendView{}, errors.New("friend selector is required")
	}
	normDevID, _, hasNorm := friends.NormalizeFriendID(q)
	// Pass 1: exact unique identity match only (deviceId, normalized friendId, fingerprint).
	for _, f := range list {
		if strings.EqualFold(f.DeviceID, q) ||
			(hasNorm && strings.EqualFold(f.DeviceID, normDevID)) ||
			strings.EqualFold(f.Fingerprint, q) {
			return f, nil
		}
	}
	// If the selector itself is a standalone Friend/Device ID literal, never fall back to name.
	if friends.IsExactFriendIDSyntax(q) {
		return friends.FriendView{}, fmt.Errorf("friend %q not found", q)
	}
	// Pass 2: exact Name match (case-sensitive first, then case-insensitive).
	var exactName, foldName []friends.FriendView
	for _, f := range list {
		name := strings.TrimSpace(f.Name)
		if name == "" {
			continue
		}
		if name == q {
			exactName = append(exactName, f)
		} else if strings.EqualFold(name, q) {
			foldName = append(foldName, f)
		}
	}
	if len(exactName) == 1 {
		return exactName[0], nil
	}
	if len(exactName) > 1 {
		return friends.FriendView{}, ambiguousFriendError(q, exactName)
	}
	if len(foldName) == 1 {
		return foldName[0], nil
	}
	if len(foldName) > 1 {
		return friends.FriendView{}, ambiguousFriendError(q, foldName)
	}
	// Pass 3: exact DeviceName or DeviceID prefix match.
	qLower := strings.ToLower(q)
	var fallback []friends.FriendView
	for _, f := range list {
		devName := strings.TrimSpace(f.DeviceName)
		if strings.HasPrefix(strings.ToLower(f.DeviceID), qLower) || (devName != "" && strings.EqualFold(devName, q)) {
			fallback = append(fallback, f)
		}
	}
	if len(fallback) == 1 {
		return fallback[0], nil
	}
	if len(fallback) > 1 {
		return friends.FriendView{}, ambiguousFriendError(q, fallback)
	}
	return friends.FriendView{}, fmt.Errorf("friend %q not found", q)
}

func ambiguousFriendError(query string, matches []friends.FriendView) error {
	parts := make([]string, 0, len(matches))
	for _, f := range matches {
		parts = append(parts, fmt.Sprintf("%s (%s)", f.DeviceID, f.Name))
	}
	return fmt.Errorf("friend %q matches multiple friends: %s (specify device ID)", query, strings.Join(parts, ", "))
}
