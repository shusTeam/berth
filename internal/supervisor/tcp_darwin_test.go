//go:build darwin

package supervisor

import (
	"context"
	"net"
	"testing"
)

func TestPlatformTCPConnsDetectsListenerWithoutFork(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := uint32(ln.Addr().(*net.TCPAddr).Port)

	conns, err := platformTCPConns(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, c := range conns {
		if c.Status == "LISTEN" && c.Laddr.Port == port {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected libproc TCP scanner to detect listener on port %d (got %d conns)", port, len(conns))
	}
}
