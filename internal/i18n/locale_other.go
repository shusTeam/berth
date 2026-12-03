//go:build !windows && !darwin

package i18n

func detectPlatformLocale() string {
	if envLoc := localeFromEnv(); envLoc != "" {
		return envLoc
	}
	return LocaleEnUS
}
