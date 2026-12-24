package main

import "github.com/meow-club/clowder-ai-air/internal/i18n"

// cliT selects zh or en offline using CLOWDER_LOCALE (if set) or host OS locale,
// without opening SQLite or connecting to a running server.
func cliT(zh, en string) string {
	return i18n.Pick(i18n.DetectCLILocale(), zh, en)
}
