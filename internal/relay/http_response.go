package relay

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
)

// ErrRelayInvalidResponse indicates that a relay HTTP response was intercepted
// (redirect / HTML page) or does not match the relay JSON/stream protocol.
var ErrRelayInvalidResponse = errors.New("中继响应异常")

// NoRelayRedirect stops outbound relay HTTP clients from following 3xx redirects,
// preventing credential/signature leakage and letting response validation report it.
func NoRelayRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

// CheckRelayInterception rejects 3xx redirects and HTML interception pages on any
// relay HTTP response regardless of HTTP status code.
func CheckRelayInterception(method, reqPath string, resp *http.Response, bodySample []byte) error {
	if resp == nil {
		return nil
	}
	ct := strings.TrimSpace(resp.Header.Get("Content-Type"))
	return checkRelayInterception(method, reqPath, resp, ct, parseMediaType(ct), trimBOMAndSpace(bodySample))
}

func checkRelayInterception(method, reqPath string, resp *http.Response, ct, mt string, trimmed []byte) error {
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return fmt.Errorf("%w：请求被重定向（HTTP %d），疑似被网络代理或网关拦截（%s %s）", ErrRelayInvalidResponse, resp.StatusCode, method, reqPath)
	}
	if mt == "text/html" || mt == "application/xhtml+xml" || (len(trimmed) > 0 && trimmed[0] == '<') {
		if ct != "" {
			return fmt.Errorf("%w：返回了 HTML 页面（疑似被网络代理或网关拦截）：%s %s -> HTTP %d（Content-Type: %s）", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode, ct)
		}
		return fmt.Errorf("%w：返回了 HTML 页面（疑似被网络代理或网关拦截）：%s %s -> HTTP %d", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode)
	}
	return nil
}

// ReadRelayJSONResponse reads up to maxBytes from resp.Body (failing on any transport
// read error) and validates/decodes the response via DecodeRelayJSONResponse.
// A nil returned slice distinguishes a transport read failure from an HTTP/decode error.
func ReadRelayJSONResponse(method, reqPath string, resp *http.Response, maxBytes int64, out any) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes))
	if err != nil {
		return nil, fmt.Errorf("读取中继响应失败（%s %s）：%w", method, reqPath, err)
	}
	return raw, DecodeRelayJSONResponse(method, reqPath, resp, raw, out)
}

// DecodeRelayJSONResponse validates a relay JSON HTTP response and decodes raw into out
// when non-nil. It rejects 3xx redirects, HTML pages, non-JSON 2xx Content-Type,
// empty bodies when out != nil (including 204), and malformed JSON (including out == nil).
func DecodeRelayJSONResponse(method, reqPath string, resp *http.Response, raw []byte, out any) error {
	if resp == nil {
		return fmt.Errorf("%w：空 HTTP 响应（%s %s）", ErrRelayInvalidResponse, method, reqPath)
	}
	ct := strings.TrimSpace(resp.Header.Get("Content-Type"))
	mt := parseMediaType(ct)
	trimmed := trimBOMAndSpace(raw)
	if err := checkRelayInterception(method, reqPath, resp, ct, mt, trimmed); err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		if msg == "" {
			msg = resp.Status
		}
		return fmt.Errorf("relay %s %s (%d): %s", method, reqPath, resp.StatusCode, msg)
	}
	if ct != "" && !isJSONMediaType(mt) && (len(trimmed) > 0 || resp.StatusCode != http.StatusNoContent) {
		if len(trimmed) > 0 {
			return fmt.Errorf("%w：返回了非 JSON 响应（疑似被网络代理或网关拦截）：%s %s -> HTTP %d（Content-Type: %s，响应预览：%q）", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode, ct, relayBodyPreview(trimmed))
		}
		return fmt.Errorf("%w：返回了非 JSON 响应（疑似被网络代理或网关拦截）：%s %s -> HTTP %d（Content-Type: %s）", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode, ct)
	}
	if len(trimmed) == 0 {
		if out != nil {
			return fmt.Errorf("%w：空响应体（%s %s -> HTTP %d）", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode)
		}
		return nil
	}
	var valid bool
	if out != nil {
		valid = json.Unmarshal(trimmed, out) == nil
	} else {
		valid = json.Valid(trimmed)
	}
	if !valid {
		return fmt.Errorf("%w：无法解析 JSON（%s %s -> HTTP %d，响应预览：%q）", ErrRelayInvalidResponse, method, reqPath, resp.StatusCode, relayBodyPreview(trimmed))
	}
	return nil
}

// InspectRelayStream validates a binary relay download response before streaming.
// On non-2xx responses it reads up to 4 KiB to detect proxy interception (returning nil reader + body sample);
// on 2xx responses it peeks the leading bytes without consuming them so HTML pages (including text/plain + BOM) are rejected.
func InspectRelayStream(method, reqPath string, resp *http.Response) (io.Reader, []byte, error) {
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, rerr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err := CheckRelayInterception(method, reqPath, resp, raw); err != nil {
			return nil, raw, err
		}
		if rerr != nil {
			return nil, raw, fmt.Errorf("读取中继响应失败（%s %s）：%w", method, reqPath, rerr)
		}
		return nil, raw, nil
	}
	br := bufio.NewReaderSize(resp.Body, 1024)
	sample, perr := br.Peek(256)
	if perr != nil && !errors.Is(perr, io.EOF) {
		return nil, nil, fmt.Errorf("读取中继响应失败（%s %s）：%w", method, reqPath, perr)
	}
	if err := CheckRelayInterception(method, reqPath, resp, sample); err != nil {
		return nil, nil, err
	}
	return br, nil, nil
}

func parseMediaType(ct string) string {
	if mt, _, err := mime.ParseMediaType(ct); err == nil {
		return strings.ToLower(strings.TrimSpace(mt))
	}
	mt, _, _ := strings.Cut(ct, ";")
	return strings.ToLower(strings.TrimSpace(mt))
}

func isJSONMediaType(mt string) bool {
	return mt == "application/json" || mt == "text/json" || strings.HasSuffix(mt, "+json")
}

func trimBOMAndSpace(raw []byte) []byte {
	b := bytes.TrimPrefix(bytes.TrimSpace(raw), []byte{0xEF, 0xBB, 0xBF})
	return bytes.TrimSpace(b)
}

func relayBodyPreview(b []byte) string {
	if len(b) > 512 {
		b = b[:512]
	}
	runes := []rune(strings.Join(strings.Fields(string(b)), " "))
	if len(runes) > 80 {
		return string(runes[:80]) + "…"
	}
	return string(runes)
}
