package projects

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSpotlightRouterSwitchesTargetWithoutRestartAndRejectsExternalTarget(t *testing.T) {
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = fmt.Fprint(w, "first:"+r.URL.Path) }))
	defer first.Close()
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = fmt.Fprint(w, "second:"+r.URL.Path) }))
	defer second.Close()
	router, err := NewSpotlightRouter(0)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	if !strings.HasPrefix(router.Addr(), "127.0.0.1:") {
		t.Fatalf("listener escaped IPv4 loopback: %s", router.Addr())
	}
	client := &http.Client{Timeout: 2 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, "http://"+router.Addr()+"/before", nil)
	response, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unselected target status: %d", response.StatusCode)
	}
	response.Body.Close()
	for _, target := range []struct{ url, body string }{{first.URL, "first:/active"}, {second.URL, "second:/active"}} {
		if err := router.Switch(SpotlightTarget{TargetURL: target.url}); err != nil {
			t.Fatal(err)
		}
		req, _ := http.NewRequest(http.MethodGet, "http://"+router.Addr()+"/active", nil)
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != http.StatusOK || string(body) != target.body {
			t.Fatalf("proxy response: %d %q (%v)", response.StatusCode, body, err)
		}
	}
	if err := router.Switch(SpotlightTarget{TargetURL: "http://example.com:8080"}); err == nil {
		t.Fatal("external preview target accepted")
	}
	current := router.Current()
	if current == nil || current.TargetURL != second.URL {
		t.Fatalf("invalid active target: %#v", current)
	}
	if err := router.Switch(SpotlightTarget{TargetURL: "http://127.0.0.1:" + portOf(router.Addr())}); err == nil {
		t.Fatal("proxy loop rejected target")
	}
	second.Close()
	response, err = client.Get("http://" + router.Addr() + "/offline")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadGateway {
		t.Fatalf("unreachable target status: %d", response.StatusCode)
	}
	if err := router.Switch(SpotlightTarget{TargetURL: first.URL}); err != nil {
		t.Fatal(err)
	}
	response, err = client.Get("http://" + router.Addr() + "/recovered")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("recovered listener status: %d", response.StatusCode)
	}
	if err := router.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := http.Get("http://" + router.Addr()); err == nil {
		t.Fatal("closed listener still accepts connections")
	}
}

func portOf(address string) string {
	_, port, _ := net.SplitHostPort(address)
	return port
}

func TestSpotlightWebSocketKeepsOpenRouteOnSwitch(t *testing.T) {
	server := func(label string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			kind, body, err := conn.Read(r.Context())
			if err == nil {
				_ = conn.Write(r.Context(), kind, append([]byte(label), body...))
			}
		}))
	}
	first, second := server("first:"), server("second:")
	defer first.Close()
	defer second.Close()
	router, err := NewSpotlightRouter(0)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	dial := func(target string) *websocket.Conn {
		t.Helper()
		if err := router.Switch(SpotlightTarget{TargetURL: target}); err != nil {
			t.Fatal(err)
		}
		conn, _, err := websocket.Dial(ctx, "ws://"+router.Addr()+"/preview", &websocket.DialOptions{
			HTTPHeader: http.Header{"Origin": {"http://" + router.Addr()}},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		return conn
	}
	oldConn, newConn := dial(first.URL), dial(second.URL)
	for _, item := range []struct {
		conn *websocket.Conn
		want string
	}{{oldConn, "first:ping"}, {newConn, "second:ping"}} {
		if err := item.conn.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
			t.Fatal(err)
		}
		kind, body, err := item.conn.Read(ctx)
		if err != nil || kind != websocket.MessageText || string(body) != item.want {
			t.Fatalf("WebSocket route: %d %q (%v)", kind, body, err)
		}
	}
}
