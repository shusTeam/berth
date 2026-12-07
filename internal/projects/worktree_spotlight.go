package projects

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/safety"
)

type SpotlightTarget struct {
	Slug      string `json:"slug"`
	Branch    string `json:"branch"`
	TargetURL string `json:"target_url"`
	Port      int    `json:"port"`
}

type spotlightRoute struct {
	target SpotlightTarget
	proxy  *httputil.ReverseProxy
}

type SpotlightRouter struct {
	current     atomic.Pointer[spotlightRoute]
	server      *http.Server
	transport   *http.Transport
	addr        string
	mu          sync.Mutex
	closed      bool
	connections map[net.Conn]http.ConnState
}

// NewSpotlightRouter listens on IPv4 loopback. Port 0 requests an OS-assigned port.
func NewSpotlightRouter(port int) (*SpotlightRouter, error) {
	if port < 0 || port > 65535 {
		return nil, safety.NewInvalidError("预览监听端口无效")
	}
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return nil, err
	}
	router := &SpotlightRouter{
		addr: listener.Addr().String(), connections: make(map[net.Conn]http.ConnState),
		transport: &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			IdleConnTimeout:       30 * time.Second,
			TLSHandshakeTimeout:   5 * time.Second,
			ResponseHeaderTimeout: 15 * time.Second,
		},
	}
	router.server = &http.Server{
		Handler: http.HandlerFunc(router.serveHTTP), ConnState: router.connState,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, spotlightConnKey{}, conn)
		},
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second,
	}
	go func() { _ = router.server.Serve(listener) }()
	return router, nil
}

func (r *SpotlightRouter) Switch(target SpotlightTarget) error {
	if target.TargetURL == "" && target.Port > 0 {
		target.TargetURL = "http://" + net.JoinHostPort("127.0.0.1", strconv.Itoa(target.Port))
	}
	endpoint, err := url.Parse(target.TargetURL)
	if err != nil || (endpoint.Scheme != "http" && endpoint.Scheme != "https") || endpoint.User != nil || endpoint.Fragment != "" || endpoint.Opaque != "" {
		return safety.NewInvalidError("预览目标必须是环回 HTTP 或 HTTPS 地址")
	}
	host := endpoint.Hostname()
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return safety.NewInvalidError("预览目标必须位于本机环回接口")
	}
	port := endpoint.Port()
	if port == "" {
		port = "80"
		if endpoint.Scheme == "https" {
			port = "443"
		}
	}
	number, err := strconv.Atoi(port)
	_, listenPort, _ := net.SplitHostPort(r.addr)
	if err != nil || number < 1 || number > 65535 || strconv.Itoa(number) == listenPort || (target.Port != 0 && target.Port != number) {
		return safety.NewInvalidError("预览目标端口无效、与槽位不一致或指回代理自身")
	}
	endpoint.Host = net.JoinHostPort(ip.String(), strconv.Itoa(number))
	target.Port, target.TargetURL = number, endpoint.String()
	proxy := httputil.NewSingleHostReverseProxy(endpoint)
	direct := proxy.Director
	proxy.Director = func(req *http.Request) {
		direct(req)
		req.Header.Del("Forwarded")
		req.Header.Del("X-Forwarded-For")
		req.Header.Del("X-Forwarded-Host")
		req.Header.Del("X-Forwarded-Proto")
	}
	proxy.Transport = r.transport
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(w, "当前工作树预览服务不可达", http.StatusBadGateway)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return net.ErrClosed
	}
	r.current.Store(&spotlightRoute{target: target, proxy: proxy})
	return nil
}

func (r *SpotlightRouter) Current() *SpotlightTarget {
	if route := r.current.Load(); route != nil {
		target := route.target
		return &target
	}
	return nil
}

func (r *SpotlightRouter) Addr() string { return r.addr }

func (r *SpotlightRouter) serveHTTP(w http.ResponseWriter, req *http.Request) {
	host, _, err := net.SplitHostPort(req.Host)
	if err != nil {
		host = req.Host
	}
	if !strings.EqualFold(host, "localhost") && host != "127.0.0.1" {
		http.Error(w, "预览入口仅接受环回主机名", http.StatusForbidden)
		return
	}
	if route := r.current.Load(); route != nil {
		// ReverseProxy forwards Upgrade and the bidirectional stream itself.
		conn, _ := req.Context().Value(spotlightConnKey{}).(net.Conn)
		defer r.releaseHijacked(conn)
		route.proxy.ServeHTTP(w, req)
		return
	}
	http.Error(w, "尚未选择工作树预览目标", http.StatusServiceUnavailable)
}

type spotlightConnKey struct{}

func (r *SpotlightRouter) releaseHijacked(conn net.Conn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.connections[conn] == http.StateHijacked {
		delete(r.connections, conn)
	}
}

func (r *SpotlightRouter) connState(conn net.Conn, state http.ConnState) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if state == http.StateClosed {
		delete(r.connections, conn)
	}
	if state == http.StateNew {
		if r.closed {
			_ = conn.Close()
			return
		}
		r.connections[conn] = state
	}
	if state == http.StateHijacked && !r.closed {
		r.connections[conn] = state
	}
}

func (r *SpotlightRouter) Close() error {
	r.mu.Lock()
	r.closed = true
	r.current.Store(nil)
	connections := r.connections
	r.connections = make(map[net.Conn]http.ConnState)
	r.mu.Unlock()
	err := r.server.Close()
	for conn := range connections {
		_ = conn.Close()
	}
	r.transport.CloseIdleConnections()
	if errors.Is(err, net.ErrClosed) {
		return nil
	}
	return err
}
