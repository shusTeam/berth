//go:build !windows && !darwin

package projects

import "os"

func cloneForkFile(_ *os.File, _ string, _ os.FileInfo) (string, error) { return "", nil }
