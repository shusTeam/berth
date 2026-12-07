package telemetry

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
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

func TestLocalExporterPrunesOldTraceFiles(t *testing.T) {
	dir := t.TempDir()
	exp := newLocalOTLPExporter(dir)
	exp.maxFiles = 3
	exp.pruneEvery = 1
	ctx := context.Background()

	unrelatedLock := filepath.Join(dir, "unrelated.json.lock")
	if err := os.WriteFile(unrelatedLock, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-3 * traceLockStale)
	_ = os.Chtimes(unrelatedLock, oldTime, oldTime)

	for i := byte(1); i <= 6; i++ {
		tid := trace.TraceID{0xce, i}
		if err := exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, tid, i, "op")}); err != nil {
			t.Fatal(err)
		}
		// Ensure distinct mtime order across fast filesystem ticks.
		path := filepath.Join(dir, tid.String()+".json")
		mt := time.Now().Add(time.Duration(i) * time.Second)
		_ = os.Chtimes(path, mt, mt)
	}
	exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, trace.TraceID{0xce, 7}, 7, "op")})

	kept, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(kept) != 3 {
		t.Fatalf("应仅保留最近 3 个 trace 文件，实际 %d: %v", len(kept), kept)
	}
	if _, statErr := os.Stat(unrelatedLock); statErr != nil {
		t.Fatalf("修剪器不得擅自删除外部 .lock 文件，statErr=%v", statErr)
	}
}

func TestAuditRotatesLogWhenExceedingLimit(t *testing.T) {
	dataDir := t.TempDir()
	mgr, err := NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Shutdown(context.Background())
	mgr.maxAuditBytes = 120

	mgr.Audit(context.Background(), "op", "s1", "t1", "ok", map[string]string{"note": "first-long-entry-to-trigger-rotation-limit"})
	mgr.Audit(context.Background(), "op", "s2", "t2", "ok", map[string]string{"note": "second-long-entry-that-rotates-file"})

	if _, err := os.Stat(mgr.auditOut + ".1"); err != nil {
		t.Fatalf("超过阈值后应轮转生成 audit.jsonl.1: %v", err)
	}
	curInfo, err := os.Stat(mgr.auditOut)
	if err != nil || curInfo.Size() == 0 {
		t.Fatalf("轮转后应写入新的 audit.jsonl: err=%v info=%v", err, curInfo)
	}
}

func TestLocalExporterPruneSkipsActivelyLockedTraceFile(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	exp := newLocalOTLPExporter(dir)
	exp.maxFiles = 2
	exp.pruneEvery = 1

	lockedTID := trace.TraceID{0xaa, 0x01}
	if err := exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, lockedTID, 1, "locked-op")}); err != nil {
		t.Fatal(err)
	}
	lockedPath := filepath.Join(dir, lockedTID.String()+".json")
	oldTime := time.Now().Add(-30 * time.Second)
	_ = os.Chtimes(lockedPath, oldTime, oldTime)

	// 持有一把未过期的跨进程写锁，模拟另一个进程正在向该最旧 Trace 追加 span
	unlock, err := lockTraceFile(lockedPath + ".lock")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()

	for i := byte(2); i <= 4; i++ {
		tid := trace.TraceID{0xaa, i}
		if err := exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, tid, i, "op")}); err != nil {
			t.Fatal(err)
		}
	}

	if _, statErr := os.Stat(lockedPath); statErr != nil {
		t.Fatalf("正在持锁写入中的 Trace 文件不应被修剪删除: %v", statErr)
	}

	// 即使存在超过 2*traceLockStale 的老旧 .lock 文件（模拟慢速写盘/调度挂起），修剪器也绝不拆锁并删掉对应 trace
	agedTraceTID := trace.TraceID{0xaa, 0x10}
	if err := exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, agedTraceTID, 10, "aged-op")}); err != nil {
		t.Fatal(err)
	}
	agedPath := filepath.Join(dir, agedTraceTID.String()+".json")
	veryOld := time.Now().Add(-3 * traceLockStale)
	_ = os.Chtimes(agedPath, veryOld, veryOld)
	agedLock := agedPath + ".lock"
	if err := os.WriteFile(agedLock, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(agedLock, veryOld, veryOld)

	exp.ExportSpans(ctx, []sdktrace.ReadOnlySpan{stubSpan(t, trace.TraceID{0xaa, 0x11}, 11, "trigger")})
	if _, statErr := os.Stat(agedPath); statErr != nil {
		t.Fatalf("修剪器不得拆掉已有锁并删除对应 trace 文件: %v", statErr)
	}
	if _, lockErr := os.Stat(agedLock); lockErr != nil {
		t.Fatalf("修剪器不得删除已有锁文件: %v", lockErr)
	}
}

func TestSilentPollSkipsLocalTraceDiskWrite(t *testing.T) {
	dir := t.TempDir()
	mgr, err := NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	silentCtx := WithSilentPoll(context.Background())
	if !IsSilentPoll(silentCtx) || IsSilentPoll(context.Background()) {
		t.Fatal("IsSilentPoll helper mismatch")
	}

	_, s1 := mgr.StartFlowIfActive(silentCtx, "静默轮询")
	EndSpan(s1, nil)
	time.Sleep(220 * time.Millisecond)

	tracesDir := filepath.Join(dir, "logs", "traces")
	entries, err := os.ReadDir(tracesDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("静默轮询不应产出 trace 文件，实际有 %d 个", len(entries))
	}

	_, s2 := mgr.StartFlowIfActive(context.Background(), "显式刷新")
	EndSpan(s2, nil)
	if err := mgr.tp.ForceFlush(context.Background()); err != nil {
		t.Fatal(err)
	}
	entries, err = os.ReadDir(tracesDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) == 0 {
		t.Fatal("非静默流应正常产出 trace 文件")
	}
}

func TestReadTraceSpansValidationAndMultiSpanFlush(t *testing.T) {
	dataDir := t.TempDir()
	mgr, err := NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	for _, bad := range []string{"", "../audit", "ZZZZ0000000000000000000000000000", "abcd1234", strings.Repeat("a", 33)} {
		if _, rErr := mgr.ReadTraceSpans(bad); rErr == nil {
			t.Fatalf("expected invalid trace_id %q to be rejected", bad)
		}
	}

	rootCtx, rootSpan := mgr.StartFlow(context.Background(), "父流程", attribute.String("scope", "test"))
	tid := TraceIDFromContext(rootCtx)
	if len(tid) != 32 {
		t.Fatalf("expected 32-char hex trace id, got %q", tid)
	}
	_, childSpan := mgr.StartFlowSkip(rootCtx, 0, "子步骤")
	EndSpan(childSpan, nil)
	EndSpan(rootSpan, nil)

	spans, err := mgr.ReadTraceSpans(tid)
	if err != nil {
		t.Fatalf("ReadTraceSpans: %v", err)
	}
	if len(spans) != 2 {
		t.Fatalf("expected 2 flushed spans, got %+v", spans)
	}
	if spans[0].Name != "父流程" || spans[1].Name != "子步骤" || spans[0].TraceID != tid || spans[1].ParentSpanID != spans[0].SpanID {
		t.Fatalf("expected parent-child relationship across spans, got %+v", spans)
	}
	if spans[0].Attributes["scope"] != "test" {
		t.Fatalf("expected attribute scope=test, got %+v", spans[0].Attributes)
	}
	if !strings.HasSuffix(spans[0].Attributes["code.file.path"], "telemetry_test.go") {
		t.Fatalf("expected code.file.path caller attribution, got %+v", spans[0].Attributes)
	}
}
