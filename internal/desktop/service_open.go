package desktop

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"berth/internal/safety"
)

func (s *Service) OpenLocalURL(port int) error {
	if port < 1 || port > 65535 {
		return safety.NewInvalidError("无效的本地端口号")
	}
	target := fmt.Sprintf("http://127.0.0.1:%d", port)
	return openBrowserTarget(target)
}

func (s *Service) OpenExternalURL(rawURL string) error {
	if len(rawURL) < 9 || rawURL[:8] != "https://" {
		return safety.NewInvalidError("仅支持打开 https:// 外部链接")
	}
	return openBrowserTarget(rawURL)
}

func openBrowserTarget(target string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", target)
	case "darwin":
		cmd = exec.Command("open", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	return cmd.Start()
}

func (s *Service) OpenDirectory(dir string) error {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		return safety.NewInvalidError("目录不存在: " + abs)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", abs)
	case "darwin":
		cmd = exec.Command("open", abs)
	default:
		cmd = exec.Command("xdg-open", abs)
	}
	return cmd.Start()
}
