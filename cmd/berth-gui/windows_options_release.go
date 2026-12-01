//go:build !berth_devtools

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// windowsAppOptions 返回正式构建使用的 WebView2 应用级选项。
func windowsAppOptions(string) application.WindowsOptions {
	return application.WindowsOptions{DisableQuitOnLastWindowClosed: true}
}
