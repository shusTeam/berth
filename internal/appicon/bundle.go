package appicon

import "strings"

// bundleRoot 返回路径中最外层 `<名>.app` 包根候选，如 `/X/Foo.app/Contents/MacOS/foo` → `/X/Foo.app`；
// 嵌套辅助程序（`Foo.app/Contents/Frameworks/Bar.app/...`）归到最外层包；名为 `.app` 的隐藏目录跳过继续向后找。
// 没有候选时返回空串。纯字符串处理，按 `/` 分隔，便于在任意平台单测；是否真是包由调用方再确认。
func bundleRoot(path string) string {
	for from := 0; ; {
		i := strings.Index(path[from:], ".app")
		if i < 0 {
			return ""
		}
		end := from + i + len(".app")
		atBoundary := end == len(path) || path[end] == '/'
		hasName := from+i > 0 && path[from+i-1] != '/'
		if atBoundary && hasName {
			return path[:end]
		}
		from = end
	}
}
