package telemetry

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/buildinfo"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

type Manager struct {
	dataDir       string
	tp            *sdktrace.TracerProvider
	tracer        trace.Tracer
	fileExp       *localOTLPExporter
	auditMu       sync.Mutex
	auditOut      string
	maxAuditBytes int64
}

type AuditRecord struct {
	Timestamp string            `json:"timestamp"`
	TraceID   string            `json:"trace_id,omitempty"`
	SpanID    string            `json:"span_id,omitempty"`
	Operation string            `json:"operation"`
	Stage     string            `json:"stage"`
	Target    string            `json:"target,omitempty"`
	Result    string            `json:"result"`
	Fields    map[string]string `json:"fields,omitempty"`
}

func NewManager(dataDir string) (*Manager, error) {
	tracesDir := filepath.Join(dataDir, "logs", "traces")
	if err := os.MkdirAll(tracesDir, 0o700); err != nil {
		return nil, err
	}
	res := resource.NewSchemaless(
		attribute.String("service.name", "berth"),
		attribute.String("service.version", buildinfo.Version),
		attribute.String("vcs.repository.url.full", buildinfo.RepositoryURL),
		attribute.String("vcs.ref.head.revision", buildinfo.Commit),
	)
	fileExp := newLocalOTLPExporter(tracesDir)
	opts := []sdktrace.TracerProviderOption{
		sdktrace.WithResource(res),
		sdktrace.WithBatcher(fileExp, sdktrace.WithBatchTimeout(150*time.Millisecond)),
	}
	if endpoint := strings.TrimSpace(os.Getenv("BERTH_OTLP_ENDPOINT")); endpoint != "" {
		httpExp, err := otlptracehttp.New(context.Background(),
			otlptracehttp.WithEndpointURL(endpoint),
		)
		if err == nil {
			opts = append(opts, sdktrace.WithBatcher(httpExp))
		}
	}
	tp := sdktrace.NewTracerProvider(opts...)
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.TraceContext{})
	return &Manager{
		dataDir:  dataDir,
		tp:       tp,
		tracer:   tp.Tracer("berth/core"),
		fileExp:  fileExp,
		auditOut: filepath.Join(dataDir, "logs", "audit.jsonl"),
	}, nil
}

func (m *Manager) Shutdown(ctx context.Context) error {
	if m == nil || m.tp == nil {
		return nil
	}
	_ = m.tp.ForceFlush(ctx)
	return m.tp.Shutdown(ctx)
}

type silentPollCtxKey struct{}

// WithSilentPoll 标记高频后台轮询上下文：只读采样在正常情况下跳过落盘 OTLP Trace，仅在出错时记录异常 Span。
func WithSilentPoll(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, silentPollCtxKey{}, true)
}

// IsSilentPoll 报告当前上下文是否处于高频静默轮询中。
func IsSilentPoll(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(silentPollCtxKey{}).(bool)
	return v
}

func (m *Manager) StartFlow(ctx context.Context, flowName string, attrs ...attribute.KeyValue) (context.Context, trace.Span) {
	return m.StartFlowSkip(ctx, 1, flowName, attrs...)
}

func (m *Manager) StartFlowSkip(ctx context.Context, callerSkip int, flowName string, attrs ...attribute.KeyValue) (context.Context, trace.Span) {
	pc, file, line, ok := runtime.Caller(1 + callerSkip)
	if ok {
		fn := runtime.FuncForPC(pc)
		if fn != nil {
			attrs = append(attrs, attribute.String("code.function.name", fn.Name()))
		}
		attrs = append(attrs,
			attribute.String("code.file.path", trimRepoRelPath(file)),
			attribute.Int("code.line.number", line),
		)
	}
	if m == nil || m.tracer == nil {
		return otel.Tracer("berth/fallback").Start(ctx, flowName, trace.WithAttributes(attrs...))
	}
	return m.tracer.Start(ctx, flowName, trace.WithAttributes(attrs...))
}

// StartFlowIfActive 在非静默轮询时正常开启 Span；静默轮询时返回不落盘的 noop Span。
func (m *Manager) StartFlowIfActive(ctx context.Context, flowName string, attrs ...attribute.KeyValue) (context.Context, trace.Span) {
	if IsSilentPoll(ctx) {
		return ctx, trace.SpanFromContext(ctx)
	}
	pc, file, line, ok := runtime.Caller(1)
	if ok {
		fn := runtime.FuncForPC(pc)
		if fn != nil {
			attrs = append(attrs, attribute.String("code.function.name", fn.Name()))
		}
		attrs = append(attrs,
			attribute.String("code.file.path", trimRepoRelPath(file)),
			attribute.Int("code.line.number", line),
		)
	}
	if m == nil || m.tracer == nil {
		return otel.Tracer("berth/fallback").Start(ctx, flowName, trace.WithAttributes(attrs...))
	}
	return m.tracer.Start(ctx, flowName, trace.WithAttributes(attrs...))
}

func EndSpan(span trace.Span, err error) {
	if span == nil {
		return
	}
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
	} else {
		span.SetStatus(codes.Ok, "")
	}
	span.End()
}

func TraceIDFromContext(ctx context.Context) string {
	sc := trace.SpanContextFromContext(ctx)
	if sc.HasTraceID() {
		return sc.TraceID().String()
	}
	return ""
}

func InjectTraceparent(ctx context.Context) string {
	carrier := propagation.MapCarrier{}
	propagation.TraceContext{}.Inject(ctx, carrier)
	return carrier.Get("traceparent")
}

func ExtractTraceparent(ctx context.Context, traceparent string) context.Context {
	if strings.TrimSpace(traceparent) == "" {
		return ctx
	}
	carrier := propagation.MapCarrier{"traceparent": strings.TrimSpace(traceparent)}
	return propagation.TraceContext{}.Extract(ctx, carrier)
}

func (m *Manager) ForceFlush(ctx context.Context) error {
	if m == nil || m.tp == nil {
		return nil
	}
	return m.tp.ForceFlush(ctx)
}

func (m *Manager) TraceFilePath(traceID string) string {
	path := filepath.Join(m.dataDir, "logs", "traces", traceID+".json")
	if m != nil && m.tp != nil && traceIDHexPattern.MatchString(traceID) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = m.tp.ForceFlush(ctx)
		cancel()
	}
	return path
}

var traceIDHexPattern = regexp.MustCompile("^[0-9a-f]{32}$")

// TraceSpanView 是供界面与诊断接口消费的扁平结构化 OTel Span 视图。
type TraceSpanView struct {
	TraceID           string            `json:"trace_id"`
	SpanID            string            `json:"span_id"`
	ParentSpanID      string            `json:"parent_span_id,omitempty"`
	Name              string            `json:"name"`
	StartTimeUnixNano string            `json:"start_time_unix_nano"`
	EndTimeUnixNano   string            `json:"end_time_unix_nano"`
	DurationMS        float64           `json:"duration_ms"`
	Status            string            `json:"status"` // ok | error
	StatusMessage     string            `json:"status_message,omitempty"`
	Attributes        map[string]string `json:"attributes,omitempty"`
}

func formatOTLPAttrValue(v map[string]any) string {
	if sv, ok := v["stringValue"]; ok {
		return fmt.Sprint(sv)
	}
	if iv, ok := v["intValue"]; ok {
		return fmt.Sprint(iv)
	}
	if bv, ok := v["boolValue"]; ok {
		return fmt.Sprint(bv)
	}
	if dv, ok := v["doubleValue"]; ok {
		return fmt.Sprint(dv)
	}
	return ""
}

// ReadTraceSpans 按严格 32 位小写十六进制 trace_id 强制刷盘并读取 span 列表。
func (m *Manager) ReadTraceSpans(traceID string) ([]TraceSpanView, error) {
	if m == nil {
		return nil, fmt.Errorf("Telemetry 未初始化")
	}
	tid := strings.TrimSpace(traceID)
	if !traceIDHexPattern.MatchString(tid) {
		return nil, fmt.Errorf("无效的 trace_id 格式: 仅允许 32 位小写十六进制字符")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_ = m.ForceFlush(ctx)
	cancel()

	path := filepath.Join(m.dataDir, "logs", "traces", tid+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取 trace 文件失败: %w", err)
	}
	var doc otlpDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("解析 trace 文件失败: %w", err)
	}
	bySpanID := make(map[string]TraceSpanView)
	for _, rs := range doc.ResourceSpans {
		for _, ss := range rs.ScopeSpans {
			for _, sp := range ss.Spans {
				attrs := map[string]string{}
				for _, kv := range sp.Attributes {
					if val := formatOTLPAttrValue(kv.Value); val != "" || len(kv.Value) > 0 {
						attrs[kv.Key] = val
					}
				}
				startNano, _ := strconv.ParseInt(sp.StartTimeUnixNano, 10, 64)
				endNano, _ := strconv.ParseInt(sp.EndTimeUnixNano, 10, 64)
				durMS := 0.0
				if endNano >= startNano {
					durMS = float64(endNano-startNano) / 1e6
				}
				status := "ok"
				if sp.Status.Code == 2 {
					status = "error"
				}
				bySpanID[sp.SpanID] = TraceSpanView{
					TraceID:           tid,
					SpanID:            sp.SpanID,
					ParentSpanID:      sp.ParentSpanID,
					Name:              sp.Name,
					StartTimeUnixNano: sp.StartTimeUnixNano,
					EndTimeUnixNano:   sp.EndTimeUnixNano,
					DurationMS:        durMS,
					Status:            status,
					StatusMessage:     sp.Status.Message,
					Attributes:        attrs,
				}
			}
		}
	}
	out := make([]TraceSpanView, 0, len(bySpanID))
	for _, v := range bySpanID {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		si, _ := strconv.ParseInt(out[i].StartTimeUnixNano, 10, 64)
		sj, _ := strconv.ParseInt(out[j].StartTimeUnixNano, 10, 64)
		if si != sj {
			return si < sj
		}
		iRoot := out[i].ParentSpanID == ""
		jRoot := out[j].ParentSpanID == ""
		if iRoot != jRoot {
			return iRoot
		}
		if out[i].ParentSpanID == out[j].SpanID {
			return false
		}
		if out[j].ParentSpanID == out[i].SpanID {
			return true
		}
		return out[i].SpanID < out[j].SpanID
	})
	return out, nil
}

func (m *Manager) Audit(ctx context.Context, operation, stage, target, result string, fields map[string]string) {
	if m == nil {
		return
	}
	sc := trace.SpanContextFromContext(ctx)
	rec := AuditRecord{
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Operation: operation,
		Stage:     stage,
		Target:    target,
		Result:    result,
		Fields:    redactFields(fields),
	}
	if sc.HasTraceID() {
		rec.TraceID = sc.TraceID().String()
	}
	if sc.HasSpanID() {
		rec.SpanID = sc.SpanID().String()
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return
	}
	m.auditMu.Lock()
	defer m.auditMu.Unlock()
	_ = os.MkdirAll(filepath.Dir(m.auditOut), 0o700)
	maxBytes := m.maxAuditBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxAuditBytes
	}
	if info, statErr := os.Stat(m.auditOut); statErr == nil && info.Size() >= maxBytes {
		_ = os.Rename(m.auditOut, m.auditOut+".1")
	}
	f, err := os.OpenFile(m.auditOut, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_, _ = f.Write(append(b, '\n'))
	_ = f.Close()
}

func redactFields(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		low := strings.ToLower(k)
		if strings.Contains(low, "secret") || strings.Contains(low, "token") ||
			strings.Contains(low, "password") || strings.Contains(low, "key_value") ||
			strings.Contains(low, "env_value") {
			out[k] = "[REDACTED]"
			continue
		}
		out[k] = v
	}
	return out
}

func trimRepoRelPath(file string) string {
	slash := filepath.ToSlash(file)
	for _, marker := range []string{"/internal/", "/cmd/", "/scripts/", "/plugins/"} {
		if idx := strings.Index(slash, marker); idx >= 0 {
			return slash[idx+1:]
		}
	}
	return filepath.Base(file)
}

// localOTLPExporter 把同一 trace 的 span 追加到 <dir>/<traceId>.json。
// CLI 与守护进程会写同一个文件，所以每次导出都在跨进程锁内重读磁盘再追加，
// 不在内存里缓存文档，避免晚导出的进程用旧内容覆盖对方写入的 span。
type localOTLPExporter struct {
	mu          sync.Mutex
	dir         string
	order       []string
	flushed     map[string]bool
	maxFiles    int
	pruneEvery  int
	exportCount int
	prunedInit  bool
}

const (
	traceLockWait        = 2 * time.Second
	traceLockStale       = 5 * time.Second
	maxLocalTraceFiles   = 500
	pruneEveryExports    = 100
	defaultMaxAuditBytes = 5 * 1024 * 1024
)

func newLocalOTLPExporter(dir string) *localOTLPExporter {
	exp := &localOTLPExporter{
		dir:        dir,
		flushed:    map[string]bool{},
		maxFiles:   maxLocalTraceFiles,
		pruneEvery: pruneEveryExports,
	}
	exp.pruneOldTracesLocked()
	exp.prunedInit = true
	return exp
}

func (e *localOTLPExporter) pruneOldTracesLocked() {
	keep := e.maxFiles
	if keep <= 0 {
		return
	}
	entries, err := os.ReadDir(e.dir)
	if err != nil {
		return
	}
	type traceEntry struct {
		name    string
		modTime time.Time
	}
	var traces []traceEntry
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(name, ".lock") {
			continue
		}
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		traces = append(traces, traceEntry{name: name, modTime: info.ModTime()})
	}
	if len(traces) <= keep {
		return
	}
	sort.Slice(traces, func(i, j int) bool {
		if !traces[i].modTime.Equal(traces[j].modTime) {
			return traces[i].modTime.Before(traces[j].modTime)
		}
		return traces[i].name < traces[j].name
	})
	removeCount := len(traces) - keep
	for i := 0; i < removeCount; i++ {
		e.removeTraceIfUnlockedAndStale(filepath.Join(e.dir, traces[i].name), traces[i].modTime)
	}
}

func (e *localOTLPExporter) removeTraceIfUnlockedAndStale(fullPath string, expectedMod time.Time) {
	unlock, ok := tryLockTraceFileNoBreak(fullPath + ".lock")
	if !ok {
		return
	}
	defer unlock()
	info, err := os.Stat(fullPath)
	if err != nil || info.ModTime().After(expectedMod) {
		return
	}
	_ = os.Remove(fullPath)
}

// tryLockTraceFileNoBreak 仅作单次非破坏性互斥尝试：若目标锁已存在，无论其年龄一律跳过而不拆锁。
func tryLockTraceFileNoBreak(lockPath string) (func(), bool) {
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, false
	}
	_ = f.Close()
	return func() { _ = os.Remove(lockPath) }, true
}

// lockTraceFile 用 O_EXCL 锁文件做跨进程互斥；超过 traceLockStale 的锁视为崩溃遗留并清除。
func lockTraceFile(lockPath string) (func(), error) {
	deadline := time.Now().Add(traceLockWait)
	for {
		f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			_ = f.Close()
			return func() { _ = os.Remove(lockPath) }, nil
		}
		if !os.IsExist(err) {
			return nil, err
		}
		if info, statErr := os.Stat(lockPath); statErr == nil && time.Since(info.ModTime()) > traceLockStale {
			_ = os.Remove(lockPath)
			continue
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func writeFileAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func (e *localOTLPExporter) isFlushed(traceID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.flushed[traceID]
}

type otlpDoc struct {
	ResourceSpans []otlpResourceSpan `json:"resourceSpans"`
}

type otlpResourceSpan struct {
	Resource   otlpResource    `json:"resource"`
	ScopeSpans []otlpScopeSpan `json:"scopeSpans"`
}

type otlpResource struct {
	Attributes []otlpKeyValue `json:"attributes"`
}

type otlpScopeSpan struct {
	Spans []otlpSpan `json:"spans"`
}

type otlpSpan struct {
	TraceID           string         `json:"traceId"`
	SpanID            string         `json:"spanId"`
	ParentSpanID      string         `json:"parentSpanId,omitempty"`
	Name              string         `json:"name"`
	StartTimeUnixNano string         `json:"startTimeUnixNano"`
	EndTimeUnixNano   string         `json:"endTimeUnixNano"`
	Attributes        []otlpKeyValue `json:"attributes,omitempty"`
	Status            otlpStatus     `json:"status"`
}

type otlpStatus struct {
	Code    int    `json:"code"`
	Message string `json:"message,omitempty"`
}

type otlpKeyValue struct {
	Key   string          `json:"key"`
	Value map[string]any  `json:"value"`
}

func toOTLPAttrs(kvs []attribute.KeyValue) []otlpKeyValue {
	out := make([]otlpKeyValue, 0, len(kvs))
	for _, kv := range kvs {
		key := string(kv.Key)
		var val map[string]any
		switch kv.Value.Type() {
		case attribute.BOOL:
			val = map[string]any{"boolValue": kv.Value.AsBool()}
		case attribute.INT64:
			val = map[string]any{"intValue": kv.Value.AsInt64()}
		case attribute.FLOAT64:
			val = map[string]any{"doubleValue": kv.Value.AsFloat64()}
		default:
			val = map[string]any{"stringValue": kv.Value.Emit()}
		}
		out = append(out, otlpKeyValue{Key: key, Value: val})
	}
	return out
}

func (e *localOTLPExporter) ExportSpans(_ context.Context, spans []sdktrace.ReadOnlySpan) error {
	if len(spans) == 0 {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := os.MkdirAll(e.dir, 0o700); err != nil {
		return err
	}
	byTrace := make(map[string][]sdktrace.ReadOnlySpan)
	for _, sp := range spans {
		tid := sp.SpanContext().TraceID().String()
		byTrace[tid] = append(byTrace[tid], sp)
	}
	for tid, list := range byTrace {
		path := filepath.Join(e.dir, tid+".json")
		if _, seen := e.flushed[tid]; !seen {
			e.flushed[tid] = false
			e.order = append(e.order, tid)
			if len(e.order) > 512 {
				evict := e.order[0]
				e.order = e.order[1:]
				delete(e.flushed, evict)
			}
		}
		unlock, lockErr := lockTraceFile(path + ".lock")
		if lockErr != nil {
			return lockErr
		}
		doc := &otlpDoc{}
		if raw, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(raw, doc)
		}
		resAttrs := toOTLPAttrs(list[0].Resource().Attributes())
		outSpans := make([]otlpSpan, 0, len(list))
		for _, sp := range list {
			parent := ""
			if sp.Parent().HasSpanID() {
				parent = sp.Parent().SpanID().String()
			}
			stCode := 1
			if sp.Status().Code == codes.Error {
				stCode = 2
			}
			outSpans = append(outSpans, otlpSpan{
				TraceID:           tid,
				SpanID:            sp.SpanContext().SpanID().String(),
				ParentSpanID:      parent,
				Name:              sp.Name(),
				StartTimeUnixNano: fmt.Sprintf("%d", sp.StartTime().UnixNano()),
				EndTimeUnixNano:   fmt.Sprintf("%d", sp.EndTime().UnixNano()),
				Attributes:        toOTLPAttrs(sp.Attributes()),
				Status:            otlpStatus{Code: stCode, Message: sp.Status().Description},
			})
		}
		doc.ResourceSpans = append(doc.ResourceSpans, otlpResourceSpan{
			Resource:   otlpResource{Attributes: resAttrs},
			ScopeSpans: []otlpScopeSpan{{Spans: outSpans}},
		})
		b, mErr := json.MarshalIndent(doc, "", "  ")
		var wErr error
		if mErr == nil {
			wErr = writeFileAtomic(path, append(b, '\n'))
			if wErr == nil {
				e.flushed[tid] = true
			}
		}
		unlock()
		if wErr != nil {
			return wErr
		}
	}
	e.exportCount++
	every := e.pruneEvery
	if every <= 0 {
		every = pruneEveryExports
	}
	if !e.prunedInit || e.exportCount%every == 0 {
		e.pruneOldTracesLocked()
		e.prunedInit = true
	}
	return nil
}

func (e *localOTLPExporter) Shutdown(context.Context) error {
	return nil
}
