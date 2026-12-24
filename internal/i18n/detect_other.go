//go:build !darwin && !windows

package i18n

func detectOSLocale() string {
	return ""
}
