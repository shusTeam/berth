//go:build !windows && !darwin

package appicon

import "os"

func platformCanonical(clean string) string { return clean }

// isTarget 接受带任一执行位的常规文件（当前平台无提取器，最终仍返回 404）。
func isTarget(_ string, info os.FileInfo) bool {
	return info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}
