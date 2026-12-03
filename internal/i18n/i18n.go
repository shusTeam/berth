package i18n

import (
	"fmt"
	"os"
	"strings"
	"sync"
)

const (
	PrefSystem = "system"
	LocaleZhCN = "zh-CN"
	LocaleEnUS = "en-US"
)

var (
	mu        sync.RWMutex
	pref      = PrefSystem
	effective = DetectSystemLocale()
)

// NormalizePref maps incoming preference variants onto system, zh-CN, or en-US.
func NormalizePref(raw string) string {
	val := strings.TrimSpace(strings.ToLower(strings.ReplaceAll(raw, "_", "-")))
	switch {
	case val == "" || val == PrefSystem || val == "auto":
		return PrefSystem
	case val == "zh" || val == "zh-cn" || strings.HasPrefix(val, "zh-hans") || strings.HasPrefix(val, "zh-"):
		return LocaleZhCN
	case val == "en" || strings.HasPrefix(val, "en-"):
		return LocaleEnUS
	default:
		return PrefSystem
	}
}

// ResolveLocale resolves a user preference (system, zh-CN, en-US) into a concrete locale.
func ResolveLocale(p string) string {
	norm := NormalizePref(p)
	if norm == PrefSystem {
		return DetectSystemLocale()
	}
	return norm
}

// SetPref updates the active process-wide locale preference and returns the resolved locale.
func SetPref(p string) string {
	norm := NormalizePref(p)
	resolved := ResolveLocale(norm)
	mu.Lock()
	pref = norm
	effective = resolved
	mu.Unlock()
	return resolved
}

// CurrentPref returns the stored preference ("system", "zh-CN", or "en-US").
func CurrentPref() string {
	mu.RLock()
	defer mu.RUnlock()
	return pref
}

// CurrentLocale returns the active concrete locale ("zh-CN" or "en-US").
func CurrentLocale() string {
	mu.RLock()
	defer mu.RUnlock()
	return effective
}

// DetectSystemLocale returns the OS UI locale mapped to zh-CN or en-US.
func DetectSystemLocale() string {
	if override := strings.TrimSpace(os.Getenv("BERTH_LOCALE")); override != "" {
		norm := NormalizePref(override)
		if norm != PrefSystem {
			return norm
		}
	}
	return detectPlatformLocale()
}

func localeFromEnv() string {
	for _, key := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		val := strings.TrimSpace(os.Getenv(key))
		if val == "" || strings.EqualFold(val, "C") || strings.EqualFold(val, "POSIX") {
			continue
		}
		if idx := strings.IndexByte(val, '.'); idx >= 0 {
			val = val[:idx]
		}
		norm := NormalizePref(val)
		if norm != PrefSystem {
			return norm
		}
	}
	return ""
}

// T translates key using the active effective locale.
func T(key string, args ...any) string {
	return TFor(CurrentLocale(), key, args...)
}

// TFor translates key using an explicit locale.
func TFor(locale, key string, args ...any) string {
	resolved := ResolveLocale(locale)
	if locale == LocaleZhCN || locale == LocaleEnUS {
		resolved = locale
	}
	table := catalog[resolved]
	tmpl, ok := table[key]
	if !ok {
		tmpl, ok = catalog[LocaleZhCN][key]
	}
	if !ok {
		return key
	}
	if len(args) > 0 {
		return fmt.Sprintf(tmpl, args...)
	}
	return tmpl
}
