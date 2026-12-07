//go:build !darwin

package supervisor

import (
	"context"

	gopsnet "github.com/shirou/gopsutil/v4/net"
)

func platformTCPConns(ctx context.Context) ([]gopsnet.ConnectionStat, error) {
	return gopsnet.ConnectionsWithContext(ctx, "tcp")
}
