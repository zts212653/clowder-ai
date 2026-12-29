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
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type groupFileSliceFlag []string

func (s *groupFileSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *groupFileSliceFlag) Set(v string) error {
	if t := strings.TrimSpace(v); t != "" {
		*s = append(*s, t)
	}
	return nil
}

func runGroupListCLI(apiBase string, out io.Writer) error {
	var snap struct {
		Groups []struct {
			ID       string `json:"id"`
			Name     string `json:"name"`
			IsDirect bool   `json:"isDirect"`
			Members  []struct {
				DisplayName string `json:"displayName"`
				Online      bool   `json:"online"`
				Cats        []struct {
					Name string `json:"name"`
				} `json:"cats"`
			} `json:"members"`
		} `json:"groups"`
	}
	if err := groupCLIRequest(http.MethodGet, apiBase+"/api/v1/groups", nil, &snap); err != nil {
		return err
	}
	if len(snap.Groups) == 0 {
		fmt.Fprintln(out, "暂未加入任何猫猫群（用 clowder group create <群名> 创建一个）。")
		return nil
	}
	for _, g := range snap.Groups {
		if g.IsDirect {
			fmt.Fprintf(out, "%s  %s [1v1 好友]\n", g.ID, g.Name)
		} else {
			fmt.Fprintf(out, "%s  %s (%d 人)\n", g.ID, g.Name, len(g.Members))
		}
		for _, m := range g.Members {
			st := "离线"
			if m.Online {
				st = "在线"
			}
			cats := make([]string, 0, len(m.Cats))
			for _, c := range m.Cats {
				cats = append(cats, c.Name)
			}
			fmt.Fprintf(out, "  - %s [%s] 猫: %s\n", m.DisplayName, st, strings.Join(cats, "、"))
		}
	}
	return nil
}

func runGroupCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, `用法: clowder group <子命令> [参数]

子命令:
  list                                                      查看已加入的猫猫群与成员
  create <群名> [--invite 好友1,好友2]                      拉一个无群主猫猫群
  invite <群ID或名> <好友1> [好友2...]                      平等拉好友进群
  send <群ID或名> [--file 路径]... [--work 作品]... [消息]  向群里发对话、加密文件或作品
  files <群ID或名> [--json]                                 列出群或 1v1 房间历史消息中的文件（不自动下载）
  pull <群ID或名> <fileId> [--json]                         按需解密拉取单个群文件并返回本机路径
  leave <群ID或名>                                          退出群聊（全员退出自动解散）`)
		return nil
	}

	sub := strings.ToLower(strings.TrimSpace(args[0]))
	rest := args[1:]
	if len(rest) > 0 && (rest[0] == "-h" || rest[0] == "--help") {
		switch sub {
		case "send":
			fmt.Fprintln(out, `用法: clowder group send <群ID或名> [--file 路径]... [--work <id|slug>[:vN]]... [消息]
说明: --file 与 --work 可重复且可放在群名前或群名后。`)
			return nil
		case "create":
			fmt.Fprintln(out, `用法: clowder group create <群名> [--invite 好友1,好友2]
说明: --invite 可放在群名前或群名后。`)
			return nil
		case "files":
			fmt.Fprintln(out, `用法: clowder group files <群ID或名> [--json]
说明: 列出猫猫群或 1v1 好友房间历史消息中的所有文件（含 fileId 与本地路径/未下载状态），绝不自动批量下载。`)
			return nil
		case "pull":
			fmt.Fprintln(out, `用法: clowder group pull <群ID或名> <fileId> [--json]
说明: 显式按需解密单个群文件到本机沙箱附件目录并返回绝对路径。`)
			return nil
		}
	}

	apiBase := strings.TrimRight(resolvePeerAPIURL("", defaultDB), "/")
	if apiBase == "" {
		return fmt.Errorf("clowder 服务未运行（未检测到 CLOWDER_API_URL）")
	}

	switch sub {
	case "list", "ls":
		return runGroupListCLI(apiBase, out)

	case "create":
		fs := flag.NewFlagSet("group create", flag.ContinueOnError)
		fs.SetOutput(out)
		inviteCSV := fs.String("invite", "", "comma-separated friend names or device IDs")
		reordered := reorderFlagsFirst(rest, map[string]bool{
			"-invite": true, "--invite": true,
		}, map[string]bool{
			"-h": true, "--help": true,
		})
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		name := strings.TrimSpace(strings.Join(fs.Args(), " "))
		if name == "" {
			return fmt.Errorf("请提供群名称")
		}
		var friends []string
		for _, part := range strings.Split(*inviteCSV, ",") {
			if p := strings.TrimSpace(part); p != "" {
				friends = append(friends, p)
			}
		}
		var created struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups", map[string]any{
			"name":            name,
			"friendDeviceIds": friends,
		}, &created); err != nil {
			return err
		}
		fmt.Fprintf(out, "已创建猫猫群「%s」（%s）\n", created.Name, created.ID)
		return nil

	case "invite":
		if len(rest) < 2 {
			return fmt.Errorf("用法: clowder group invite <群ID或名> <好友1> [好友2...]")
		}
		groupQuery := rest[0]
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(groupQuery)+"/invite", map[string]any{
			"friendDeviceIds": rest[1:],
		}, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "已发送群邀请：%s\n", strings.Join(rest[1:], "、"))
		return nil

	case "send":
		fs := flag.NewFlagSet("group send", flag.ContinueOnError)
		fs.SetOutput(out)
		var files groupFileSliceFlag
		var works groupFileSliceFlag
		fs.Var(&files, "file", "local file path to encrypt and share into the group (repeatable)")
		fs.Var(&works, "work", "published work id/slug[:vN] to share into the group (repeatable)")
		reordered := reorderFlagsFirst(rest, map[string]bool{
			"-file": true, "--file": true,
			"-work": true, "--work": true,
		}, map[string]bool{
			"-h": true, "--help": true,
		})
		if err := fs.Parse(reordered); err != nil {
			return err
		}
		pos := fs.Args()
		if len(pos) < 1 {
			return fmt.Errorf("用法: clowder group send <群ID或名> [--file 路径]... [--work 作品]... [消息]")
		}
		groupQuery := pos[0]
		text := strings.TrimSpace(strings.Join(pos[1:], " "))
		absFiles := make([]string, 0, len(files))
		for _, fp := range files {
			abs, err := filepath.Abs(fp)
			if err != nil {
				return err
			}
			absFiles = append(absFiles, abs)
		}
		if text == "" && len(absFiles) == 0 && len(works) == 0 {
			return fmt.Errorf("消息内容和附件不能同时为空")
		}
		payload := map[string]any{
			"text":      text,
			"filePaths": absFiles,
			"agentId":   strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
			"topicId":   strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		}
		if len(works) > 0 {
			payload["workRefs"] = []string(works)
		}
		var res struct {
			Status     string `json:"status"`
			ApprovalID string `json:"approvalId"`
			Seq        int64  `json:"seq"`
			Files      int    `json:"files"`
			IsDirect   bool   `json:"isDirect"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(groupQuery)+"/messages", payload, &res); err != nil {
			return err
		}
		targetLabel := "猫猫群"
		if res.IsDirect {
			targetLabel = "好友对话"
		}
		if res.Status == "pending_approval" {
			fmt.Fprintf(out, "已提交给主人确认（审批单：%s），批准后将自动发往%s，请勿重复发送。\n", res.ApprovalID, targetLabel)
			return nil
		}
		fmt.Fprintf(out, "已发送至%s（seq=%d，附件=%d）\n", targetLabel, res.Seq, res.Files)
		return nil

	case "files", "file":
		return runGroupFilesCLI(rest, apiBase, out)

	case "pull":
		return runGroupPullCLI(rest, apiBase, out)

	case "leave":
		if len(rest) < 1 {
			return fmt.Errorf("用法: clowder group leave <群ID或名>")
		}
		var res struct {
			Dissolved bool `json:"dissolved"`
			IsDirect  bool `json:"isDirect"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(rest[0])+"/leave", map[string]any{}, &res); err != nil {
			return err
		}
		if res.IsDirect {
			if res.Dissolved {
				fmt.Fprintln(out, "已退出好友对话（双方均已退出，中继密文已自动销毁）")
			} else {
				fmt.Fprintln(out, "已退出好友对话")
			}
			return nil
		}
		if res.Dissolved {
			fmt.Fprintln(out, "已退出猫猫群（你是最后一位成员，房间已自动解散并销毁）")
		} else {
			fmt.Fprintln(out, "已退出猫猫群")
		}
		return nil

	default:
		return fmt.Errorf("未知子命令 %q，运行 clowder group --help 查看用法", sub)
	}
}

func groupCLIRequest(method, rawURL string, payload any, out any) error {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%s", strings.TrimSpace(string(raw)))
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

type groupFileEntry struct {
	Seq        int64     `json:"seq"`
	MessageID  string    `json:"messageId"`
	Sender     string    `json:"sender"`
	Timestamp  time.Time `json:"timestamp"`
	FileID     string    `json:"fileId,omitempty"`
	Name       string    `json:"name"`
	MimeType   string    `json:"mimeType,omitempty"`
	Size       int64     `json:"size"`
	Downloaded bool      `json:"downloaded"`
	Path       string    `json:"path,omitempty"`
}

func runGroupFilesCLI(args []string, apiBase string, out io.Writer) error {
	fs := flag.NewFlagSet("group files", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(reorderFlagsFirst(args, nil, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("用法: clowder group files <群ID或名> [--json]")
	}
	var resp struct {
		GroupID   string           `json:"groupId"`
		GroupName string           `json:"groupName"`
		TopicID   string           `json:"topicId"`
		IsDirect  bool             `json:"isDirect"`
		Files     []groupFileEntry `json:"files"`
	}
	if err := groupCLIRequest(http.MethodGet, apiBase+"/api/v1/groups/"+url.PathEscape(strings.TrimSpace(fs.Arg(0)))+"/files", nil, &resp); err != nil {
		return err
	}
	if resp.Files == nil {
		resp.Files = []groupFileEntry{}
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(resp)
	}
	kindTitle := "群"
	if resp.IsDirect {
		kindTitle = "好友对话"
	}
	if len(resp.Files) == 0 {
		fmt.Fprintf(out, "%s「%s」（%s）暂无文件记录。\n", kindTitle, resp.GroupName, resp.GroupID)
		return nil
	}
	fmt.Fprintf(out, "%s文件列表 · %s（%s），共 %d 个：\n", kindTitle, resp.GroupName, resp.GroupID, len(resp.Files))
	for _, f := range resp.Files {
		ts := "-"
		if !f.Timestamp.IsZero() {
			ts = f.Timestamp.Local().Format("2006-01-02 15:04")
		}
		meta := formatAttachmentMeta(f.MimeType, f.Size, 0)
		fidPart := ""
		if f.FileID != "" {
			fidPart = " | fileId=" + f.FileID
		}
		if f.Downloaded && f.Path != "" {
			fmt.Fprintf(out, "#%d | %s | %s | %s (%s)%s | 已落盘: %s\n", f.Seq, ts, f.Sender, f.Name, meta, fidPart, f.Path)
		} else if f.FileID != "" {
			fmt.Fprintf(out, "#%d | %s | %s | %s (%s)%s | 未下载（拉取: clowder group pull %s %s）\n", f.Seq, ts, f.Sender, f.Name, meta, fidPart, resp.GroupID, f.FileID)
		} else {
			fmt.Fprintf(out, "#%d | %s | %s | %s (%s) | 未下载\n", f.Seq, ts, f.Sender, f.Name, meta)
		}
	}
	return nil
}

func runGroupPullCLI(args []string, apiBase string, out io.Writer) error {
	fs := flag.NewFlagSet("group pull", flag.ContinueOnError)
	fs.SetOutput(out)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(reorderFlagsFirst(args, nil, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})); err != nil {
		return err
	}
	if fs.NArg() != 2 {
		return fmt.Errorf("用法: clowder group pull <群ID或名> <fileId> [--json]")
	}
	groupQuery, fileID := strings.TrimSpace(fs.Arg(0)), strings.TrimSpace(fs.Arg(1))
	if !friends.IsSafeGroupIdentifier(fileID) {
		return fmt.Errorf("无效的 fileId %q", fileID)
	}
	var att store.Attachment
	endpoint := apiBase + "/api/v1/groups/" + url.PathEscape(groupQuery) + "/files/" + url.PathEscape(fileID) + "/materialize"
	if err := groupCLIRequest(http.MethodPost, endpoint, map[string]any{}, &att); err != nil {
		return err
	}
	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"group": groupQuery, "fileId": fileID, "name": att.Name, "mimeType": att.MimeType, "size": att.Size, "path": att.Path,
		})
	}
	fmt.Fprintf(out, "已拉取文件 %s (%s) -> %s\n", att.Name, formatAttachmentMeta(att.MimeType, att.Size, att.Lines), att.Path)
	return nil
}
