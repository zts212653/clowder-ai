package i18n

import "testing"

func TestParseLocalePref(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want LocalePref
		ok   bool
	}{
		{"auto", PrefAuto, true},
		{" AUTO ", PrefAuto, true},
		{"zh-CN", PrefZhCN, true},
		{"zh-cn", PrefZhCN, true},
		{"en", PrefEn, true},
		{"EN", PrefEn, true},
		{"", "", false},
		{"zh", "", false},
		{"fr", "", false},
		{"english", "", false},
	}
	for _, tc := range cases {
		got, ok := ParseLocalePref(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("ParseLocalePref(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestParseSystemLocaleTag(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want Locale
		ok   bool
	}{
		{"zh_CN.UTF-8", LocaleZhCN, true},
		{"zh-Hans-CN", LocaleZhCN, true},
		{"zh-TW", LocaleZhCN, true},
		{"en_US.UTF-8", LocaleEn, true},
		{"en-GB", LocaleEn, true},
		{"ja_JP.UTF-8", LocaleEn, true},
		{"fr-FR", LocaleEn, true},
		{"", "", false},
		{"C", "", false},
		{"POSIX", "", false},
		{"C.UTF-8", "", false},
		{"1234", "", false},
	}
	for _, tc := range cases {
		got, ok := ParseSystemLocaleTag(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("ParseSystemLocaleTag(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestDetectHostLocaleFromPriorityAndFallback(t *testing.T) {
	t.Parallel()
	env := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	// OS preferred wins over env.
	if got := detectHostLocaleFrom("en-US", env(map[string]string{"LANG": "zh_CN.UTF-8"})); got != LocaleEn {
		t.Fatalf("expected OS candidate en-US to win, got %q", got)
	}
	// C/POSIX ignored, falls through to LANG.
	if got := detectHostLocaleFrom("", env(map[string]string{"LC_ALL": "C.UTF-8", "LC_MESSAGES": "POSIX", "LANG": "en_GB.UTF-8"})); got != LocaleEn {
		t.Fatalf("expected fallback to LANG en_GB, got %q", got)
	}
	// Completely unknown / C falls back to zh-CN to preserve existing behavior.
	if got := detectHostLocaleFrom("", env(map[string]string{"LC_ALL": "C", "LANG": "POSIX"})); got != LocaleZhCN {
		t.Fatalf("expected completely unknown locale to fall back to zh-CN, got %q", got)
	}
}

func TestNormalizeLocalePrefDefaultsToZhCN(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want LocalePref
	}{
		{"", PrefZhCN},
		{"   ", PrefZhCN},
		{"unknown", PrefZhCN},
		{"zh-CN", PrefZhCN},
		{"zh-cn", PrefZhCN},
		{"en", PrefEn},
		{"EN", PrefEn},
		{"auto", PrefAuto},
		{" AUTO ", PrefAuto},
	}
	for _, tc := range cases {
		if got := NormalizeLocalePref(tc.in); got != tc.want {
			t.Errorf("NormalizeLocalePref(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestResolveLocaleAndCLILocale(t *testing.T) {
	restore := SetHostLocaleForTest(LocaleEn)
	defer restore()

	if got := ResolveLocale(""); got != LocaleZhCN {
		t.Fatalf("ResolveLocale(\"\") = %q, want zh-CN", got)
	}
	if got := ResolveLocale(PrefAuto); got != LocaleEn {
		t.Fatalf("ResolveLocale(auto) = %q, want en", got)
	}
	if got := ResolveLocale(PrefZhCN); got != LocaleZhCN {
		t.Fatalf("ResolveLocale(zh-CN) = %q, want zh-CN", got)
	}
	if got := ResolveLocale(PrefEn); got != LocaleEn {
		t.Fatalf("ResolveLocale(en) = %q, want en", got)
	}

	t.Setenv("CLOWDER_LOCALE", "")
	if got := DetectCLILocale(); got != LocaleEn {
		t.Fatalf("DetectCLILocale() without env = %q, want en", got)
	}
	t.Setenv("CLOWDER_LOCALE", "zh-CN")
	if got := DetectCLILocale(); got != LocaleZhCN {
		t.Fatalf("DetectCLILocale() with CLOWDER_LOCALE=zh-CN = %q, want zh-CN", got)
	}
}
