//go:build !berth_sandbox

package cli

import "io"

func sandboxCLIIntercept(_ []string, _, _ io.Writer) (bool, int) { return false, 0 }
