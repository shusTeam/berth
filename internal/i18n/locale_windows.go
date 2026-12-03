//go:build windows

package i18n

import "syscall"

var (
	kernel32DLL                 = syscall.NewLazyDLL("kernel32.dll")
	procGetUserDefaultUILang    = kernel32DLL.NewProc("GetUserDefaultUILanguage")
	procGetSystemDefaultUILang  = kernel32DLL.NewProc("GetSystemDefaultUILanguage")
)

func detectPlatformLocale() string {
	if envLoc := localeFromEnv(); envLoc != "" {
		return envLoc
	}
	for _, proc := range []*syscall.LazyProc{procGetUserDefaultUILang, procGetSystemDefaultUILang} {
		if proc.Find() != nil {
			continue
		}
		r1, _, _ := proc.Call()
		langID := uint16(r1)
		if langID == 0 {
			continue
		}
		primary := langID & 0x03FF
		if primary == 0x0004 { // LANG_CHINESE
			return LocaleZhCN
		}
		return LocaleEnUS
	}
	return LocaleZhCN
}
