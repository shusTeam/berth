//go:build windows

package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func syncBundledCLI() {
	if len(embeddedCLIGzip) == 0 {
		return
	}
	want := strings.ToLower(strings.TrimSpace(embeddedCLISHA256))
	if len(want) != 64 {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	dir := filepath.Dir(exe)
	target := filepath.Join(dir, "berth.com")
	sweepCLIAsides(target)

	if curHash, err := fileSHA256Hex(target); err == nil && strings.EqualFold(curHash, want) {
		return
	}

	gz, err := gzip.NewReader(bytes.NewReader(embeddedCLIGzip))
	if err != nil {
		return
	}
	defer gz.Close()

	tmpFile, err := os.CreateTemp(dir, ".berth-cli-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmpFile, h), gz); err != nil {
		cleanupTmp()
		return
	}
	if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), want) {
		cleanupTmp()
		return
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return
	}

	if err := replaceCLIFile(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
}

func replaceCLIFile(src, target string) error {
	if err := os.Rename(src, target); err == nil {
		return nil
	}
	aside := fmt.Sprintf("%s.old.%d", target, time.Now().UnixNano())
	if _, statErr := os.Stat(target); statErr == nil {
		if err := os.Rename(target, aside); err != nil {
			return err
		}
	}
	if err := os.Rename(src, target); err != nil {
		_ = os.Rename(aside, target)
		return err
	}
	_ = os.Remove(aside)
	return nil
}

func sweepCLIAsides(target string) {
	matches, err := filepath.Glob(target + ".old.*")
	if err != nil {
		return
	}
	for _, m := range matches {
		_ = os.Remove(m)
	}
}

func fileSHA256Hex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
