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

func runDeviceCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printDeviceUsage(out)
		return nil
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runDeviceListCLI(rest, defaultDB, out)
	case "send":
		return runDeviceSendCLI(rest, defaultDB, stdin, out)
	case "probe", "ping":
		return runDeviceProbeCLI(rest, defaultDB, out)
	case "pair", "add":
		return runDevicePairCLI(rest, defaultDB, out)
	case "rm", "remove", "delete":
		return runDeviceRemoveCLI(rest, defaultDB, out)
	default:
		printDeviceUsage(out)
		return fmt.Errorf("unknown device subcommand %q", sub)
	}
}

func printDeviceUsage(w io.Writer) {
	fmt.Fprintln(w, "用法:")
	fmt.Fprintln(w, "  clowder device list [--json]")
	fmt.Fprintln(w, "  clowder device send <设备名或ID> [--cat <猫名>] [--file <路径>]... [--work <作品>]... [--thread <id>] [--json] \"消息\"")
	fmt.Fprintln(w, "  clowder device probe <设备名或ID> [--json]")
	fmt.Fprintln(w, "  clowder device pair <配对链接> [--json]")
	fmt.Fprintln(w, "  clowder device rm <设备名或ID>")
}

func parseDeviceSubFlags(name string, args []string, defaultDB string) (apiURL string, asJSON bool, pos []string, err error) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	apiFlag := fs.String("api", "", "Clowder server API URL")
	jsonFlag := fs.Bool("json", false, "output raw JSON")
	if err = parseFlags(fs, args); err != nil {
		return "", false, nil, err
	}
	apiURL = resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return "", false, nil, errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	return apiURL, *jsonFlag, fs.Args(), nil
}

func callDeviceJSONAPI(method, endpoint string, body any, timeout time.Duration, asJSON bool, out io.Writer) ([]byte, bool, error) {
	var bodyReader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, endpoint, bodyReader)
	if err != nil {
		return nil, false, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return raw, false, fmt.Errorf("request failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			_, _ = fmt.Fprintln(out)
		}
		return raw, true, nil
	}
	return raw, false, nil
}

func runDeviceListCLI(args []string, defaultDB string, out io.Writer) error {
	apiURL, asJSON, _, err := parseDeviceSubFlags("device list", args, defaultDB)
	if err != nil {
		return err
	}
	raw, printed, err := callDeviceJSONAPI(http.MethodGet, apiURL+"/api/v1/devices", nil, 8*time.Second, asJSON, out)
	if err != nil || printed {
		return err
	}
	var snap friends.OwnedNodesSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	fmt.Fprintf(out, "本机：%s（%s）\n", snap.LocalDeviceName, snap.LocalDeviceID)
	if len(snap.Nodes) == 0 {
		fmt.Fprintln(out, "暂无已配对的其他电脑。在「设置 → 我的设备」复制配对链接并粘贴即可双向互联。")
		return nil
	}
	fmt.Fprintf(out, "\n我的设备（%d 台）：\n", len(snap.Nodes))
	for _, n := range snap.Nodes {
		status := "离线"
		switch n.Status {
		case friends.ViaLAN:
			status = "局域网直连"
			if n.LatencyMS > 0 {
				status = fmt.Sprintf("局域网直连 %dms", n.LatencyMS)
			}
		case friends.ViaRelay:
			status = "中继在线"
			if n.LatencyMS > 0 {
				status = fmt.Sprintf("中继在线 %dms", n.LatencyMS)
			}
		}
		catNames := make([]string, 0, len(n.Cats))
		for _, c := range n.Cats {
			catNames = append(catNames, c.Name)
		}
		catsPart := ""
		if len(catNames) > 0 {
			catsPart = " · 猫猫：" + strings.Join(catNames, "、")
		}
		fmt.Fprintf(out, "  - %s (%s) · %s%s\n", n.Name, n.DeviceID, status, catsPart)
	}
	return nil
}

func runDeviceProbeCLI(args []string, defaultDB string, out io.Writer) error {
	apiURL, asJSON, pos, err := parseDeviceSubFlags("device probe", args, defaultDB)
	if err != nil {
		return err
	}
	if len(pos) < 1 {
		return errors.New("用法: clowder device probe <设备名或ID>")
	}
	raw, printed, err := callDeviceJSONAPI(http.MethodPost, apiURL+"/api/v1/devices/"+url.PathEscape(strings.TrimSpace(pos[0]))+"/probe", nil, 12*time.Second, asJSON, out)
	if err != nil || printed {
		return err
	}
	var node friends.OwnedNodeView
	if err := json.Unmarshal(raw, &node); err != nil {
		return err
	}
	fmt.Fprintf(out, "%s (%s)：%s", node.Name, node.DeviceID, node.Status)
	if node.LatencyMS > 0 {
		fmt.Fprintf(out, " %dms", node.LatencyMS)
	}
	if node.ActiveAddr != "" {
		fmt.Fprintf(out, " (%s)", node.ActiveAddr)
	}
	fmt.Fprintln(out)
	return nil
}

func runDevicePairCLI(args []string, defaultDB string, out io.Writer) error {
	apiURL, asJSON, pos, err := parseDeviceSubFlags("device pair", args, defaultDB)
	if err != nil {
		return err
	}
	if len(pos) < 1 {
		return errors.New("用法: clowder device pair <配对链接>")
	}
	raw, printed, err := callDeviceJSONAPI(http.MethodPost, apiURL+"/api/v1/devices/pair", map[string]string{"pairingUrl": strings.TrimSpace(pos[0])}, 15*time.Second, asJSON, out)
	if err != nil || printed {
		return err
	}
	var node friends.OwnedNodeView
	if err := json.Unmarshal(raw, &node); err != nil {
		return err
	}
	fmt.Fprintf(out, "已双向配对 %s (%s) · %s\n", node.Name, node.DeviceID, node.Status)
	return nil
}

func runDeviceRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	apiURL, _, pos, err := parseDeviceSubFlags("device rm", args, defaultDB)
	if err != nil {
		return err
	}
	if len(pos) < 1 {
		return errors.New("用法: clowder device rm <设备名或ID>")
	}
	target := strings.TrimSpace(pos[0])
	if _, _, err := callDeviceJSONAPI(http.MethodDelete, apiURL+"/api/v1/devices/"+url.PathEscape(target), nil, 8*time.Second, false, out); err != nil {
		return err
	}
	fmt.Fprintf(out, "已移除设备 %s\n", target)
	return nil
}

func runDeviceSendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	parsed := parseCrossHostSendArgs(args, "CLOWDER_DEVICE_THREAD_ID", "CLOWDER_DEVICE_ID")
	if parsed.showHelp {
		printDeviceUsage(out)
		return nil
	}
	if len(parsed.pos) < 1 {
		printDeviceUsage(out)
		return errors.New("missing device name or ID")
	}
	statusCode, raw, err := postCrossHostSend(parsed, defaultDB, stdin, "device", "boundDeviceId", "/api/v1/devices/send")
	if err != nil {
		return err
	}
	if parsed.asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			_, _ = fmt.Fprintln(out)
		}
		if statusCode >= 300 {
			return fmt.Errorf("device send failed (%d)", statusCode)
		}
		return nil
	}
	var res friends.DeviceSendResult
	if json.Unmarshal(raw, &res) == nil && res.Offline {
		return fmt.Errorf("目标设备离线，消息未送达：%s（请等对方上线后重试）", res.Error)
	}
	if statusCode >= 300 {
		return fmt.Errorf("发送失败 (%d): %s", statusCode, strings.TrimSpace(string(raw)))
	}
	viaText := "中继加密"
	if res.Via == friends.ViaLAN {
		viaText = "局域网直连"
	}
	catText := res.TargetCat
	if catText == "" {
		catText = "默认猫"
	}
	if len(res.Files) > 0 {
		fmt.Fprintf(out, "已送达我的设备 %s · %s（%s %dms，附件=%d，thread=%s）\n", res.DeviceName, catText, viaText, res.LatencyMS, len(res.Files), res.ThreadID)
	} else {
		fmt.Fprintf(out, "已送达我的设备 %s · %s（%s %dms，thread=%s）\n", res.DeviceName, catText, viaText, res.LatencyMS, res.ThreadID)
	}
	return nil
}
