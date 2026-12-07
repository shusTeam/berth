//go:build berth_sandbox

package sandbox

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"berth/internal/safety"
)

func fixtureServeArgs(port int, lockPath string) []string {
	args := []string{"__fixture-serve", strconv.Itoa(port)}
	if lockPath != "" {
		args = append(args, lockPath)
	}
	return args
}

func FixtureServeMain(args []string, stdout, stderr io.Writer) int {
	if len(args) < 1 || len(args) > 2 {
		_, _ = fmt.Fprintln(stderr, "用法: __fixture-serve <port> [lock-path]")
		return safety.ExitInvalid
	}
	port, err := strconv.Atoi(args[0])
	if err != nil || port < 1 || port > 65535 {
		_, _ = fmt.Fprintln(stderr, "无效夹具端口")
		return safety.ExitInvalid
	}
	if len(args) == 2 {
		root := os.Getenv("BERTH_DATA_DIR")
		want := filepath.Join(root, "sandbox-fast-scan", "locked.txt")
		realRoot, rootErr := filepath.EvalSymlinks(root)
		realPath, pathErr := filepath.EvalSymlinks(want)
		if !filepath.IsAbs(root) || args[1] != want || rootErr != nil || pathErr != nil ||
			realPath != filepath.Join(realRoot, "sandbox-fast-scan", "locked.txt") {
			_, _ = fmt.Fprintln(stderr, "文件锁夹具路径超出沙箱数据目录")
			return safety.ExitInvalid
		}
		file, err := os.Open(want)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "打开文件锁夹具失败: %v\n", err)
			return safety.ExitInvalid
		}
		defer file.Close()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = fmt.Fprintf(w, "berth sandbox fixture ok\n")
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second}
	if len(args) == 2 {
		closeWatch, err := watchLockFixtureStop(func() { _ = srv.Close() })
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "监听文件锁夹具退出信号失败: %v\n", err)
			return safety.ExitInvalid
		}
		defer closeWatch()
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "夹具监听失败: %v\n", err)
		return safety.ExitInvalid
	}
	_, _ = fmt.Fprintf(stdout, "berth sandbox fixture listening on 127.0.0.1:%d\n", port)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		_, _ = fmt.Fprintf(stderr, "夹具服务退出: %v\n", err)
		return safety.ExitPartial
	}
	return safety.ExitOK
}
