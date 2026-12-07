//go:build !windows

package appicon

import (
	"path/filepath"
	"strings"
)

// Normalize 只接受以 `/` 开头的绝对路径并做 Clean；拒绝空串、NUL、超长、
// 相对路径、`//` 网络式前缀，以及 /dev、/proc 下的设备与伪文件。
// darwin 上额外把 `.app/Contents/MacOS/<bin>` 归并到 .app 包根，见 bundleRoot。
func Normalize(raw string) (string, error) {
	if raw == "" || len(raw) > maxPathLen || strings.ContainsRune(raw, 0) {
		return "", ErrInvalidPath
	}
	if !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") {
		return "", ErrInvalidPath
	}
	clean := filepath.Clean(raw)
	for _, deny := range []string{"/dev", "/proc"} {
		if clean == deny || strings.HasPrefix(clean, deny+"/") {
			return "", ErrInvalidPath
		}
	}
	return platformCanonical(clean), nil
}

func cacheKey(path string) string { return path }

func localVolume(string) bool { return true }
