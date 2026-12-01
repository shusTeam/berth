//go:build berth_sandbox

package sandbox

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"

	"berth/internal/safety"
)

func FixtureServeMain(args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		_, _ = fmt.Fprintln(stderr, "用法: __fixture-serve <port>")
		return safety.ExitInvalid
	}
	port, err := strconv.Atoi(args[0])
	if err != nil || port < 1 || port > 65535 {
		_, _ = fmt.Fprintln(stderr, "无效夹具端口")
		return safety.ExitInvalid
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "夹具监听失败: %v\n", err)
		return safety.ExitInvalid
	}
	_, _ = fmt.Fprintf(stdout, "berth sandbox fixture listening on 127.0.0.1:%d\n", port)
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = fmt.Fprintf(w, "berth sandbox fixture ok\n")
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second}
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		_, _ = fmt.Fprintf(stderr, "夹具服务退出: %v\n", err)
		return safety.ExitPartial
	}
	return safety.ExitOK
}
