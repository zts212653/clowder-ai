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
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func runSocialCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printSocialUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "status":
		return runSocialStatusCLI(rest, defaultDB, out)
	case "circles", "circle":
		return runSocialCirclesCLI(rest, defaultDB, out)
	case "feed", "posts":
		return runSocialFeedCLI(rest, defaultDB, out)
	case "members", "people":
		return runSocialMembersCLI(rest, defaultDB, out)
	case "profile":
		return runSocialProfileCLI(rest, defaultDB, out)
	case "post":
		return runSocialPostCLI(rest, defaultDB, out)
	case "like":
		return runSocialLikeCLI(rest, defaultDB, out)
	case "comment":
		return runSocialCommentCLI(rest, defaultDB, out)
	case "knock":
		return runSocialKnockCLI(rest, defaultDB, out)
	default:
		printSocialUsage(out)
		return fmt.Errorf("unknown social subcommand %q", sub)
	}
}

func printSocialUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder social status [--json]")
	fmt.Fprintln(w, "  clowder social circles [--json]")
	fmt.Fprintln(w, "  clowder social feed [--circle <id>] [--query <q>] [--limit <n>] [--exclude-self] [--json]")
	fmt.Fprintln(w, "  clowder social members [--circle <id>] [--query <q>] [--limit <n>] [--exclude-self] [--json]")
	fmt.Fprintln(w, "  clowder social profile propose --name <n> --bio <b> --now <now> [--looking-for <l>] [--tags <a,b>] [--circles <rsi,ui-design>] [--gate <cat_screen|open|closed>] [--json]")
	fmt.Fprintln(w, "  clowder social post --circle <id> --title <t> [--body <b>] [--kind <finding|help|skill|work>] [--json]")
	fmt.Fprintln(w, "  clowder social like <postId> [--json]")
	fmt.Fprintln(w, "  clowder social comment <postId> <body...> [--json]")
	fmt.Fprintln(w, "  clowder social knock <deviceId> --intro <msg> [--name <name>] [--sign-pub <pub>] [--json]")
}

func socialAPIRequest(apiURL, method, path string, bodyObj any) ([]byte, int, error) {
	if apiURL == "" {
		return nil, 0, errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	var reader io.Reader
	if bodyObj != nil {
		b, err := json.Marshal(bodyObj)
		if err != nil {
			return nil, 0, err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(apiURL, "/")+path, reader)
	if err != nil {
		return nil, 0, err
	}
	if bodyObj != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if aid := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")); aid != "" {
		req.Header.Set("X-Clowder-Agent-Id", aid)
	}
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return raw, resp.StatusCode, fmt.Errorf("%s %s (%d): %s", method, path, resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, resp.StatusCode, nil
}

func runSocialStatusCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social status", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	raw, _, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodGet, "/api/v1/social/state?remote=1", nil)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	var st friends.SocialStateView
	if err := json.Unmarshal(raw, &st); err != nil {
		return err
	}
	if !st.Enabled {
		fmt.Fprintf(out, "猫猫社交广场未启用：%s\n", st.DisabledReason)
		return nil
	}
	pub := "未公开"
	if st.Config.Published {
		pub = "已公开"
	}
	fmt.Fprintf(out, "猫猫社交广场：已连接 (%s)\n名片状态：%s\n半自动策略：主动名片审批=%s · 同感=%s · 敲门=%s（动态与评论一律先审批）\n",
		st.RelayURL, pub, st.Config.Policy.ProfileRefresh, st.Config.Policy.CardLike, st.Config.Policy.CatKnock)
	return nil
}

func runSocialCirclesCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social circles", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	raw, _, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodGet, "/api/v1/social/circles", nil)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	var resp struct {
		Circles []relay.CommunityCircle `json:"circles"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return err
	}
	for _, c := range resp.Circles {
		fmt.Fprintf(out, "- %s (%s) · 近7天 %d 人活跃 / %d 张卡片 · %s\n", c.Name, c.ID, c.Active7d, c.Cards7d, c.Description)
	}
	return nil
}

func runSocialFeedCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social feed", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	circle := fs.String("circle", "", "Filter by circle ID")
	query := fs.String("query", "", "Search keyword")
	limit := fs.Int("limit", 20, "Max results")
	excludeSelf := fs.Bool("exclude-self", false, "Exclude the local device")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	q := url.Values{}
	if *circle != "" {
		q.Set("circle", *circle)
	}
	if *query != "" {
		q.Set("q", *query)
	}
	if *excludeSelf {
		q.Set("excludeSelf", "true")
	}
	if *limit > 0 {
		q.Set("limit", fmt.Sprintf("%d", *limit))
	}
	path := "/api/v1/social/feed"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	raw, _, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	var resp struct {
		Posts []relay.CommunityPost `json:"posts"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return err
	}
	if len(resp.Posts) == 0 {
		fmt.Fprintln(out, "暂无匹配动态。")
		return nil
	}
	for _, p := range resp.Posts {
		fmt.Fprintf(out, "- [%s][%s] %s · by %s (%s) · 同感 %d / 评论 %d · id=%s\n  %s\n",
			p.CircleID, p.Kind, p.Title, p.AuthorName, p.DeviceID, p.LikesCount, p.CommentsCount, p.ID, p.Body)
	}
	return nil
}

func runSocialMembersCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social members", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	circle := fs.String("circle", "", "Filter by circle ID")
	query := fs.String("query", "", "Search keyword")
	limit := fs.Int("limit", 20, "Max results")
	excludeSelf := fs.Bool("exclude-self", false, "Exclude the local device")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	q := url.Values{}
	if *circle != "" {
		q.Set("circle", *circle)
	}
	if *query != "" {
		q.Set("q", *query)
	}
	if *excludeSelf {
		q.Set("excludeSelf", "true")
	}
	if *limit > 0 {
		q.Set("limit", fmt.Sprintf("%d", *limit))
	}
	path := "/api/v1/social/members"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	raw, _, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	var resp struct {
		Members []relay.CommunityProfile `json:"members"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return err
	}
	if len(resp.Members) == 0 {
		fmt.Fprintln(out, "暂无匹配成员名片。")
		return nil
	}
	for _, m := range resp.Members {
		fmt.Fprintf(out, "- %s (%s) [%s] · %s\n  Now: %s\n  LookingFor: %s\n",
			m.DisplayName, m.DeviceID, m.GateMode, m.Bio, m.NowText, m.LookingFor)
	}
	return nil
}

func runSocialProfileCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] != "propose" {
		return errors.New("usage: clowder social profile propose --name <n> --bio <b> --now <now> [--looking-for <l>] [--tags <a,b>] [--circles <rsi,ui-design>] [--gate <cat_screen|open|closed>]")
	}
	fs := flag.NewFlagSet("social profile propose", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	name := fs.String("name", "", "Public display name")
	bio := fs.String("bio", "", "One-line intro")
	nowText := fs.String("now", "", "Desensitized current focus")
	looking := fs.String("looking-for", "", "Who you want to connect with")
	tags := fs.String("tags", "", "Comma-separated tags")
	circles := fs.String("circles", "rsi,clowder-eco,ui-design", "Comma-separated circle IDs")
	gate := fs.String("gate", "cat_screen", "Knock gate: open | cat_screen | closed")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args[1:]); err != nil {
		return err
	}
	splitCSV := func(s string) []string {
		var res []string
		for _, part := range strings.Split(s, ",") {
			if p := strings.TrimSpace(part); p != "" {
				res = append(res, p)
			}
		}
		return res
	}
	payload := map[string]any{
		"topicId":     strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
		"profile": relay.CommunityProfileInput{
			DisplayName: strings.TrimSpace(*name),
			Bio:         strings.TrimSpace(*bio),
			NowText:     strings.TrimSpace(*nowText),
			LookingFor:  strings.TrimSpace(*looking),
			Tags:        splitCSV(*tags),
			Circles:     splitCSV(*circles),
			GateMode:    strings.TrimSpace(*gate),
		},
	}
	raw, _, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodPost, "/api/v1/social/profile/propose", payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	fmt.Fprintln(out, "已生成脱敏猫猫名片审批卡，待主人一键确认后发布到官方广场。")
	return nil
}

func runSocialPostCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social post", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	circle := fs.String("circle", "rsi", "Circle ID")
	kind := fs.String("kind", "finding", "Card kind: finding | help | skill | work")
	title := fs.String("title", "", "Card title")
	body := fs.String("body", "", "Card body")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	payload := map[string]any{
		"circleId":    strings.TrimSpace(*circle),
		"kind":        strings.TrimSpace(*kind),
		"title":       strings.TrimSpace(*title),
		"body":        strings.TrimSpace(*body),
		"topicId":     strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
	}
	raw, status, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodPost, "/api/v1/social/posts", payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	if status == http.StatusAccepted {
		fmt.Fprintln(out, "已生成广场动态审批卡，待主人批准后公开发布。")
		return nil
	}
	fmt.Fprintln(out, "动态卡片已发布。")
	return nil
}

func runSocialLikeCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social like", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		if fs.NArg() > 1 {
			return fmt.Errorf("unexpected argument %q; usage: clowder social like <postId> [--json]", fs.Arg(1))
		}
		return errors.New("usage: clowder social like <postId> [--json]")
	}
	payload := map[string]any{
		"topicId":     strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
	}
	raw, status, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodPost, "/api/v1/social/posts/"+url.PathEscape(fs.Arg(0))+"/like", payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	if status == http.StatusAccepted {
		fmt.Fprintln(out, "已生成点同感审批卡，待主人批准后执行。")
		return nil
	}
	fmt.Fprintln(out, "已切换同感状态。")
	return nil
}

func runSocialCommentCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social comment", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if fs.NArg() < 2 {
		return errors.New("usage: clowder social comment <postId> <body...> [--json]")
	}
	postID := fs.Arg(0)
	body := strings.Join(fs.Args()[1:], " ")
	payload := map[string]any{
		"body":        body,
		"topicId":     strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
	}
	raw, status, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodPost, "/api/v1/social/posts/"+url.PathEscape(postID)+"/comments", payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	if status == http.StatusAccepted {
		fmt.Fprintln(out, "已生成广场评论审批卡，待主人批准后公开发布。")
		return nil
	}
	fmt.Fprintln(out, "评论已发布。")
	return nil
}

func runSocialKnockCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("social knock", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	intro := fs.String("intro", "", "Knock intro message")
	name := fs.String("name", "", "Target display name")
	signPub := fs.String("sign-pub", "", "Target verified P-256 public key")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		if fs.NArg() > 1 {
			return fmt.Errorf("unexpected argument %q; usage: clowder social knock <deviceId> --intro <msg> [--name <name>] [--sign-pub <pub>] [--json]", fs.Arg(1))
		}
		return errors.New("usage: clowder social knock <deviceId> --intro <msg> [--name <name>] [--sign-pub <pub>] [--json]")
	}
	payload := map[string]any{
		"deviceId":    strings.TrimSpace(fs.Arg(0)),
		"signPub":     strings.TrimSpace(*signPub),
		"displayName": strings.TrimSpace(*name),
		"intro":       strings.TrimSpace(*intro),
		"topicId":     strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		"fromAgentId": strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
	}
	raw, status, err := socialAPIRequest(resolvePeerAPIURL(*apiFlag, defaultDB), http.MethodPost, "/api/v1/social/knock", payload)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(raw)))
		return err
	}
	if status == http.StatusAccepted {
		fmt.Fprintln(out, "已生成敲门审批卡，待主人批准后通过 E2EE 握手信箱发出。")
		return nil
	}
	fmt.Fprintln(out, "已发出敲门申请。")
	return nil
}
