package i18n

import (
	"os"
	"strings"
	"sync"
)

// LocalePref represents the persisted user preference ("auto", "zh-CN", or "en").
type LocalePref string

// Locale represents an active, resolved UI/prompt language ("zh-CN" or "en").
type Locale string

const (
	PrefAuto LocalePref = "auto"
	PrefZhCN LocalePref = "zh-CN"
	PrefEn   LocalePref = "en"

	LocaleZhCN Locale = "zh-CN"
	LocaleEn   Locale = "en"
)

var (
	hostLocaleMu       sync.RWMutex
	hostLocaleDetected bool
	hostLocaleValue    Locale
)

// NormalizeLocalePref maps persisted/unknown values to a valid LocalePref (defaulting to zh-CN).
func NormalizeLocalePref(raw string) LocalePref {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "auto":
		return PrefAuto
	case "en":
		return PrefEn
	default:
		return PrefZhCN
	}
}

// ParseLocalePref strictly parses a client-supplied LocalePref value.
func ParseLocalePref(raw string) (LocalePref, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "auto":
		return PrefAuto, true
	case "zh-cn":
		return PrefZhCN, true
	case "en":
		return PrefEn, true
	default:
		return "", false
	}
}

// NormalizeLocale coerces a raw locale tag into a supported resolved Locale (defaulting to zh-CN).
func NormalizeLocale(raw string) Locale {
	if loc, ok := ParseSystemLocaleTag(raw); ok {
		return loc
	}
	return LocaleZhCN
}

// ParseSystemLocaleTag interprets an OS / POSIX / BCP-47 locale identifier into a supported Locale.
// Empty, "C", "POSIX", and "C.*" values are treated as unspecified so fallback detection can continue.
func ParseSystemLocaleTag(raw string) (Locale, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	// Strip encoding / modifier suffixes such as ".UTF-8" or "@euro".
	if idx := strings.IndexAny(s, ".@"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if s == "" {
		return "", false
	}
	low := strings.ToLower(strings.ReplaceAll(s, "_", "-"))
	if low == "c" || low == "posix" {
		return "", false
	}
	// Extract primary language subtag (must be 2-3 ASCII letters).
	primary := low
	if idx := strings.IndexByte(low, '-'); idx >= 0 {
		primary = low[:idx]
	}
	if len(primary) < 2 || len(primary) > 3 {
		return "", false
	}
	for i := 0; i < len(primary); i++ {
		if primary[i] < 'a' || primary[i] > 'z' {
			return "", false
		}
	}
	if primary == "zh" {
		return LocaleZhCN, true
	}
	return LocaleEn, true
}

// detectHostLocaleFrom resolves the host locale given an OS preference candidate and env lookup.
func detectHostLocaleFrom(osCandidate string, getenv func(string) string) Locale {
	if loc, ok := ParseSystemLocaleTag(osCandidate); ok {
		return loc
	}
	for _, key := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		if loc, ok := ParseSystemLocaleTag(getenv(key)); ok {
			return loc
		}
	}
	return LocaleZhCN
}

// HostLocale returns the host's detected locale, cached once per process lifetime.
func HostLocale() Locale {
	hostLocaleMu.RLock()
	if hostLocaleDetected {
		v := hostLocaleValue
		hostLocaleMu.RUnlock()
		return v
	}
	hostLocaleMu.RUnlock()

	detected := detectHostLocaleFrom(detectOSLocale(), os.Getenv)

	hostLocaleMu.Lock()
	if !hostLocaleDetected {
		hostLocaleValue = detected
		hostLocaleDetected = true
	}
	v := hostLocaleValue
	hostLocaleMu.Unlock()
	return v
}

// SetHostLocaleForTest overrides HostLocale for deterministic tests and returns a restore func.
func SetHostLocaleForTest(loc Locale) func() {
	hostLocaleMu.Lock()
	prevDetected := hostLocaleDetected
	prevValue := hostLocaleValue
	hostLocaleDetected = true
	hostLocaleValue = NormalizeLocale(string(loc))
	hostLocaleMu.Unlock()
	return func() {
		hostLocaleMu.Lock()
		hostLocaleDetected = prevDetected
		hostLocaleValue = prevValue
		hostLocaleMu.Unlock()
	}
}

// ResolveLocale resolves a LocalePref to a concrete supported Locale.
func ResolveLocale(pref LocalePref) Locale {
	switch NormalizeLocalePref(string(pref)) {
	case PrefAuto:
		return HostLocale()
	case PrefEn:
		return LocaleEn
	default:
		return LocaleZhCN
	}
}

// DetectCLILocale resolves the locale for CLI commands offline:
// honors CLOWDER_LOCALE (injected for agent subprocesses or explicit override),
// otherwise falls back to HostLocale.
func DetectCLILocale() Locale {
	if raw := strings.TrimSpace(os.Getenv("CLOWDER_LOCALE")); raw != "" {
		if loc, ok := ParseSystemLocaleTag(raw); ok {
			return loc
		}
	}
	return HostLocale()
}

// IsEnglish reports whether loc resolves to English.
func IsEnglish(loc Locale) bool {
	return loc == LocaleEn
}

// Pick returns en when loc is English, otherwise zh.
func Pick(loc Locale, zh, en string) string {
	if loc == LocaleEn {
		return en
	}
	return zh
}
