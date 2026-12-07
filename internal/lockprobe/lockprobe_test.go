package lockprobe

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMatchDirectoryLocks(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "App")
	child := filepath.Join(target, "bin", "server")
	doubleSeparator := string(filepath.Separator) + string(filepath.Separator)
	normalised := root + doubleSeparator + "App" + doubleSeparator + "." + string(filepath.Separator)
	wantCase := []int32{}
	if runtime.GOOS == "windows" {
		wantCase = []int32{7}
	}
	type matchCase struct {
		name   string
		target string
		procs  []ProcessHint
		want   []int32
	}
	tests := []matchCase{
		{"cwd and exe descendants", target, []ProcessHint{{PID: 1, Cwd: target}, {PID: 2, ExePath: child}}, []int32{1, 2}},
		{"similar prefix is outside", target, []ProcessHint{{PID: 3, Cwd: target + "2"}, {PID: 4, ExePath: filepath.Join(target+"2", "server")}}, nil},
		{"repeated separator and dot", normalised, []ProcessHint{{PID: 5, Cwd: child}}, []int32{5}},
		{"missing samples and invalid pid", target, []ProcessHint{{PID: 6}, {PID: 0, Cwd: target}}, nil},
		{"platform case", strings.ToUpper(target), []ProcessHint{{PID: 7, ExePath: child}}, wantCase},
		{"empty target", "", []ProcessHint{{PID: 8, Cwd: target}}, nil},
		{"volume root", filepath.VolumeName(target) + string(filepath.Separator), []ProcessHint{{PID: 9, Cwd: target}}, []int32{9}},
	}
	if runtime.GOOS == "windows" {
		tests = append(tests, matchCase{"drive case and mixed slashes", "c:/APP/bin/..",
			[]ProcessHint{{PID: 10, ExePath: "C:\\aPp/bin/server.exe"}, {PID: 11, Cwd: "C:\\APP2"}}, []int32{10}})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got []int32
			for _, holder := range MatchDirectoryLocks(tt.target, tt.procs) {
				if holder.MatchTier != tierFastCwd {
					t.Fatalf("unexpected match tier: %s", holder.MatchTier)
				}
				got = append(got, holder.PID)
			}
			if !slices.Equal(got, tt.want) {
				t.Fatalf("PIDs = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestInspectFileLocksMergesHolders(t *testing.T) {
	target := t.TempDir()
	exe := filepath.Join(target, "bin", "server")
	pathOutside := filepath.Join(filepath.Dir(target), "outside", "app")
	sampled := []ProcessHint{
		{PID: 1, Name: "sampled", Cwd: target},
		{PID: 1, ExePath: exe},
		{PID: 2, ExePath: exe},
		{PID: 3, Name: "external", ExePath: pathOutside},
	}
	probe := func(context.Context, string) ([]LockHolder, error) {
		return []LockHolder{
			{PID: 1, Name: "os", MatchTier: tierOSRM, AppType: "service", ServiceName: "svc", Restartable: true},
			{PID: 3, MatchTier: tierOSRM},
		}, nil
	}
	got := inspectFileLocks(t.Context(), target, sampled, time.Second, tierOSRM, probe)
	want := []LockHolder{
		{PID: 1, Name: "os", ExePath: exe, Cwd: target, MatchTier: tierOSRM, AppType: "service", ServiceName: "svc", Restartable: true},
		{PID: 2, ExePath: exe, MatchTier: tierFastCwd},
		{PID: 3, Name: "external", ExePath: pathOutside, MatchTier: tierOSRM},
	}
	if got.Error != "" || got.TimedOut || got.Tier != tierOSRM || !slices.Equal(got.Holders, want) {
		t.Fatalf("inspection = %+v, want holders %+v", got, want)
	}
}

func TestInspectFileLocksTimeoutAndCancellation(t *testing.T) {
	for _, name := range []string{"deadline", "context cancellation"} {
		t.Run(name, func(t *testing.T) {
			target := t.TempDir()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			release := make(chan struct{})
			defer close(release)
			budget := 50 * time.Millisecond
			maxElapsed := 300 * time.Millisecond
			if name == "context cancellation" {
				budget = time.Second
			}
			probe := func(context.Context, string) ([]LockHolder, error) {
				if name == "context cancellation" {
					cancel()
				}
				<-release
				return nil, nil
			}
			start := time.Now()
			got := inspectFileLocks(ctx, target, []ProcessHint{{PID: 42, Cwd: target}}, budget, tierOSRM, probe)
			elapsed := time.Since(start)
			if elapsed > maxElapsed || (name == "deadline" && elapsed < budget) {
				t.Fatalf("returned in %s with timeout %s", elapsed, budget)
			}
			if !got.TimedOut || got.Tier != tierFastCwd || len(got.Holders) != 1 || got.Holders[0].PID != 42 || got.Error != "" {
				t.Fatalf("timeout must preserve sampled holders: %+v", got)
			}
		})
	}
}

func TestInspectFileLocksPreservesHintsOnProbeError(t *testing.T) {
	target := t.TempDir()
	got := inspectFileLocks(t.Context(), target, []ProcessHint{{PID: 1, Cwd: target}}, time.Second, tierOSRM,
		func(context.Context, string) ([]LockHolder, error) { return nil, errors.New("probe failed") })
	if got.TimedOut || got.Error != "probe failed" || got.Tier != tierFastCwd || len(got.Holders) != 1 {
		t.Fatalf("probe failure must preserve sampled holders: %+v", got)
	}
}

func TestInspectFileLocksOSHandle(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("no supported OS probe")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "open.txt")
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })

	pid := int32(os.Getpid())
	query := func(target string, wantOpen bool) {
		t.Helper()
		result := InspectFileLocks(t.Context(), target, nil, 0)
		i := slices.IndexFunc(result.Holders, func(holder LockHolder) bool { return holder.PID == pid })
		t.Logf("target=%q open=%t tier=%s elapsed=%dms holders=%+v", target, wantOpen, result.Tier, result.ElapsedMs, result.Holders)
		if result.Error != "" || result.TimedOut || result.Tier != platformTier || (i >= 0) != wantOpen {
			t.Fatalf("query for PID %d: %+v, want open=%t", pid, result, wantOpen)
		}
		if !wantOpen && len(result.Holders) != 0 {
			t.Fatalf("expected no remaining holders after close: %+v", result.Holders)
		}
		if wantOpen && result.Holders[i].MatchTier != platformTier {
			t.Fatalf("match tier = %q, want %q", result.Holders[i].MatchTier, platformTier)
		}
	}
	query(path, true)
	query(dir, true)
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	query(path, false)
	query(dir, false)
}
