//go:build darwin

package appicon

import (
	"os"
	"path/filepath"
	"strings"
)

// platformCanonical 把包内路径归并到最外层 .app 包根；只有候选目录含 Contents/Info.plist（真是应用包）时才归并。
func platformCanonical(clean string) string {
	root := bundleRoot(clean)
	if root == "" || root == clean {
		return clean
	}
	if info, err := os.Stat(filepath.Join(root, "Contents", "Info.plist")); err != nil || !info.Mode().IsRegular() {
		return clean
	}
	return root
}

// isTarget 接受 .app 包目录或带任一执行位的常规文件。
func isTarget(path string, info os.FileInfo) bool {
	if info.IsDir() {
		return strings.HasSuffix(path, ".app")
	}
	return info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}
