package main

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

func main() {
	src := filepath.Join("frontend", "dist")
	dst := filepath.Join("cmd", "berth-gui", "assets", "dist")
	if _, err := os.Stat(src); err != nil {
		fmt.Fprintf(os.Stderr, "frontend/dist 不存在：%v\n", err)
		os.Exit(1)
	}
	if err := os.RemoveAll(dst); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	_ = os.WriteFile(filepath.Join(dst, "keep.txt"), []byte("berth embedded assets\n"), 0o644)
}
