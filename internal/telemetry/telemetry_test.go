package telemetry

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func stubSpan(t *testing.T, traceID trace.TraceID, spanByte byte, name string) sdktrace.ReadOnlySpan {
	t.Helper()
	sc := trace.NewSpanContext(trace.SpanContextConfig{
		TraceID:    traceID,
		SpanID:     trace.SpanID{spanByte},
		TraceFlags: trace.FlagsSampled,
	})
	now := time.Now()
	return tracetest.SpanStub{Name: name, SpanContext: sc, StartTime: now, EndTime: now}.Snapshot()
}

func readSpanNames(t *testing.T, path string) []string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 trace 文件: %v", err)
	}
	var doc otlpDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("解析 trace 文件: %v", err)
	}
	var names []string
	for _, rs := range doc.ResourceSpans {
		for _, ss := range rs.ScopeSpans {
			for _, sp := range ss.Spans {
				names = append(names, sp.Name)
			}
		}
	}
	sort.Strings(names)
	return names
}

// 模拟守护进程与 CLI 两个进程各自的导出器交替写同一 trace：后写的不能覆盖先写的 span。
func TestLocalExporterMergesSpansAcrossExporters(t *testing.T) {
	dir := t.TempDir()
	daemon := newLocalOTLPExporter(dir)
	cli := newLocalOTLPExporter(dir)
	tid := trace.TraceID{0xab, 0x01}
	ctx := context.Background()

	if err := daemon.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, tid, 1, "ping")}); err != nil {
		t.Fatal(err)
	}
	if err := cli.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, tid, 2, "cli-root")}); err != nil {
		t.Fatal(err)
	}
	if err := daemon.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, tid, 3, "status")}); err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, tid.String()+".json")
	got := readSpanNames(t, path)
	want := []string{"cli-root", "ping", "status"}
	if len(got) != len(want) {
		t.Fatalf("span 名称 = %v，期望 %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("span 名称 = %v，期望 %v", got, want)
		}
	}
	if !daemon.isFlushed(tid.String()) || !cli.isFlushed(tid.String()) {
		t.Fatal("两个导出器都应记录该 trace 已刷盘")
	}
	if _, err := os.Stat(path + ".lock"); !os.IsNotExist(err) {
		t.Fatalf("导出后锁文件应已释放，stat err=%v", err)
	}
	left, _ := filepath.Glob(filepath.Join(dir, "*.tmp"))
	if len(left) != 0 {
		t.Fatalf("不应残留临时文件: %v", left)
	}
}

func TestLockTraceFileClearsStaleLock(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "x.json.lock")
	if err := os.WriteFile(lockPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * traceLockStale)
	if err := os.Chtimes(lockPath, old, old); err != nil {
		t.Fatal(err)
	}
	unlock, err := lockTraceFile(lockPath)
	if err != nil {
		t.Fatalf("遗留锁应被清除后重新获取: %v", err)
	}
	unlock()
	if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
		t.Fatalf("释放后锁文件应删除，stat err=%v", err)
	}
}
