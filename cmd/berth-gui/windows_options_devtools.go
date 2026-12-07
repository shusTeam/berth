//go:build berth_devtools

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// windowsAppOptions 返回本机开发测试构建（-tags berth_devtools）使用的 WebView2 选项：
// WebView2 用户数据跟随 BERTH_DATA_DIR，避免与正在使用的 Berth 共用 localStorage；
// BERTH_DEVTOOLS_PORT 为合法端口时只在回环地址开放调试端口，供 chrome-devtools 连接。
// Wails 会清空 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，因此只能经 AdditionalBrowserArgs 传入。
func windowsAppOptions(dataDir string) application.WindowsOptions {
	opts := application.WindowsOptions{
		DisableQuitOnLastWindowClosed: true,
		WebviewUserDataPath:           filepath.Join(dataDir, "webview2"),
	}
	raw := os.Getenv("BERTH_DEVTOOLS_PORT")
	if raw == "" {
		return opts
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1024 || port > 65535 {
		fmt.Fprintf(os.Stderr, "忽略无效的 BERTH_DEVTOOLS_PORT=%q（需为 1024–65535 的整数）\n", raw)
		return opts
	}
	opts.AdditionalBrowserArgs = []string{
		"--remote-debugging-port=" + strconv.Itoa(port),
		"--remote-debugging-address=127.0.0.1",
		"--disable-features=CalculateNativeWinOcclusion",
		"--disable-background-timer-throttling",
		"--disable-renderer-backgrounding",
	}
	return opts
}
