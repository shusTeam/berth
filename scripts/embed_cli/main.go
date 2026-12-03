package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

func main() {
	var version, commit, buildTime, arch, outCLI, outAssets string
	flag.StringVar(&version, "version", "0.1.0-dev", "build version")
	flag.StringVar(&commit, "commit", "dev", "git commit")
	flag.StringVar(&buildTime, "build-time", "", "build timestamp")
	flag.StringVar(&arch, "arch", runtime.GOARCH, "target GOARCH")
	flag.StringVar(&outCLI, "out-cli", filepath.Join("bin", "berth.com"), "output berth.com path")
	flag.StringVar(&outAssets, "assets-dir", filepath.Join("cmd", "berth-gui", "assets"), "berth-gui assets directory")
	flag.Parse()

	if err := os.MkdirAll(filepath.Dir(outCLI), 0o755); err != nil {
		fatalf("mkdir %s: %v", filepath.Dir(outCLI), err)
	}
	if err := os.MkdirAll(outAssets, 0o755); err != nil {
		fatalf("mkdir %s: %v", outAssets, err)
	}

	ldflags := fmt.Sprintf(
		"-s -w -X berth/internal/buildinfo.Version=%s -X berth/internal/buildinfo.Commit=%s -X berth/internal/buildinfo.BuildTime=%s",
		version, commit, buildTime,
	)
	cmd := exec.Command("go", "build", "-trimpath", "-ldflags", ldflags, "-o", outCLI, "./cmd/berth-cli")
	cmd.Env = append(os.Environ(), "GOTOOLCHAIN=auto", "GOOS=windows", "GOARCH="+arch)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		fatalf("build berth-cli: %v", err)
	}

	raw, err := os.ReadFile(outCLI)
	if err != nil {
		fatalf("read %s: %v", outCLI, err)
	}
	sum := sha256.Sum256(raw)
	sumHex := hex.EncodeToString(sum[:])

	gzPath := filepath.Join(outAssets, "berth.com.gz")
	gzFile, err := os.Create(gzPath)
	if err != nil {
		fatalf("create %s: %v", gzPath, err)
	}
	zw, err := gzip.NewWriterLevel(gzFile, gzip.BestCompression)
	if err != nil {
		_ = gzFile.Close()
		fatalf("gzip writer: %v", err)
	}
	if _, err := io.Copy(zw, bytes.NewReader(raw)); err != nil {
		_ = zw.Close()
		_ = gzFile.Close()
		fatalf("gzip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		_ = gzFile.Close()
		fatalf("gzip close: %v", err)
	}
	if err := gzFile.Close(); err != nil {
		fatalf("close %s: %v", gzPath, err)
	}

	shaPath := filepath.Join(outAssets, "berth.com.sha256")
	if err := os.WriteFile(shaPath, []byte(sumHex+"\n"), 0o644); err != nil {
		fatalf("write %s: %v", shaPath, err)
	}
	fmt.Printf("embedded CLI synced: %s (%d -> %s, sha256=%s)\n", outCLI, len(raw), gzPath, sumHex[:12])
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}
