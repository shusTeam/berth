//go:build windows

package appicon

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// Normalize 只接受 `X:\...` 形式的本地盘符绝对路径并做 Clean。
// 拒绝：空串、NUL、超长、相对路径、盘符相对路径（`C:foo`）、根相对路径（`\foo`）、
// UNC（`\\server\share`）、设备与 NT 命名空间路径（`\\?\`、`\\.\`、`\??\`）、
// 备用数据流（`a.exe:stream`）以及任一段为保留设备名（CON、NUL、COM1…）。
func Normalize(raw string) (string, error) {
	if raw == "" || len(raw) > maxPathLen || strings.ContainsRune(raw, 0) {
		return "", ErrInvalidPath
	}
	if strings.HasPrefix(raw, `\\`) || strings.HasPrefix(raw, `//`) ||
		strings.HasPrefix(raw, `\/`) || strings.HasPrefix(raw, `/\`) ||
		strings.HasPrefix(raw, `\??\`) || strings.HasPrefix(raw, `/??/`) {
		return "", ErrInvalidPath
	}
	if len(raw) < 3 || !isDriveLetter(raw[0]) || raw[1] != ':' || (raw[2] != '\\' && raw[2] != '/') {
		return "", ErrInvalidPath
	}
	if strings.ContainsRune(raw[2:], ':') {
		return "", ErrInvalidPath
	}
	clean := filepath.Clean(raw)
	if !filepath.IsAbs(clean) || len(filepath.VolumeName(clean)) != 2 {
		return "", ErrInvalidPath
	}
	for _, seg := range strings.Split(clean[3:], `\`) {
		// 段尾点或空格会被 Win32 静默去掉，形成同一文件的别名，直接拒绝。
		if isReservedName(seg) || strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
			return "", ErrInvalidPath
		}
	}
	return strings.ToUpper(clean[:1]) + clean[1:], nil
}

// localVolume 在 Stat 之前拒绝映射网络盘：离线网络盘上的 Stat 与 Shell 调用都可能长时间阻塞。
func localVolume(path string) bool {
	root, err := windows.UTF16PtrFromString(path[:3])
	return err == nil && windows.GetDriveType(root) != windows.DRIVE_REMOTE
}

// isTarget 只接受常规 .exe 文件。
func isTarget(path string, info os.FileInfo) bool {
	return info.Mode().IsRegular() && strings.EqualFold(filepath.Ext(path), ".exe")
}

// cacheKey 在大小写不敏感的 NTFS 上统一为小写，避免同一文件占多个缓存槽。
func cacheKey(path string) string {
	return strings.ToLower(path)
}

func isDriveLetter(c byte) bool {
	return ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z')
}

var reservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {}, "CONIN$": {}, "CONOUT$": {}, "CLOCK$": {},
}

func isReservedName(seg string) bool {
	base := seg
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	base = strings.ToUpper(strings.TrimRight(base, " "))
	if _, ok := reservedNames[base]; ok {
		return true
	}
	if len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) {
		c := base[3]
		return '0' <= c && c <= '9'
	}
	if strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT") {
		switch base[3:] {
		case "¹", "²", "³":
			return true
		}
	}
	return false
}
