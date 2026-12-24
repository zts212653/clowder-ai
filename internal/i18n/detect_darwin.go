//go:build darwin

package i18n

import (
	"context"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func detectOSLocale() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()
	out, err := procutil.CommandContext(ctx, "defaults", "read", "-g", "AppleLanguages").Output()
	if err != nil {
		return ""
	}
	return parseAppleLanguages(string(out))
}

// parseAppleLanguages extracts the first language tag from `defaults read -g AppleLanguages` output,
// e.g.:
//
//	(
//	    "zh-Hans-CN",
//	    "en-US"
//	)
func parseAppleLanguages(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		s := strings.TrimSpace(line)
		if s == "" || s == "(" || s == ")" {
			continue
		}
		s = strings.TrimSuffix(s, ",")
		s = strings.Trim(s, `"`)
		s = strings.TrimSpace(s)
		if s != "" {
			return s
		}
	}
	return ""
}
