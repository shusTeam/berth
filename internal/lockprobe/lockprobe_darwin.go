package lockprobe

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
)

const platformTier = tierOSProc

func comparisonPath(path string) string { return filepath.Clean(path) }

func inspectOSLocks(ctx context.Context, target string) ([]LockHolder, error) {
	target, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	args := []string{"-F0pc"}
	if info.IsDir() {
		args = append(args, "+D", target)
	} else {
		args = append(args, "--", target)
	}
	cmd := exec.CommandContext(ctx, "/usr/sbin/lsof", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		// lsof returns 1 when the selected file or directory has no holders.
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 || stderr.Len() != 0 {
			return nil, fmt.Errorf("lsof: %w: %s", err, bytes.TrimSpace(stderr.Bytes()))
		}
	}

	var holders []LockHolder
	var holder LockHolder
	for field := range bytes.SplitSeq(output, []byte{0}) {
		field = bytes.TrimLeft(field, "\n")
		if len(field) == 0 {
			continue
		}
		switch field[0] {
		case 'p':
			if holder.PID > 0 {
				holders = append(holders, holder)
			}
			pid, _ := strconv.ParseInt(string(field[1:]), 10, 32)
			holder = LockHolder{PID: int32(pid), MatchTier: tierOSProc}
		case 'c':
			holder.Name = string(field[1:])
		}
	}
	if holder.PID > 0 {
		holders = append(holders, holder)
	}
	return holders, nil
}
