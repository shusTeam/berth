//go:build darwin

package i18n

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

func detectPlatformLocale() string {
	if envLoc := localeFromEnv(); envLoc != "" {
		return envLoc
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "defaults", "read", "-g", "AppleLanguages").Output()
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			trimmed := strings.Trim(strings.TrimSpace(line), `",()`)
			if trimmed == "" {
				continue
			}
			norm := NormalizePref(trimmed)
			if norm != PrefSystem {
				return norm
			}
			return LocaleEnUS
		}
	}
	return LocaleEnUS
}
