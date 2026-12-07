//go:build !berth_sandbox

package cli

import (
	"context"
	"io"

	"berth/internal/ipc"
)

func sandboxCLIIntercept(_ []string, _, _ io.Writer) (bool, int) { return false, 0 }

func verifyDaemonIdentity(_ context.Context, _ *ipc.Client, _ string) error { return nil }
