package telemetry

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
	dataDir  string
	tp       *sdktrace.TracerProvider
	tracer   trace.Tracer
	fileExp  *localOTLPExporter
	auditMu  sync.Mutex
	auditOut string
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

func (m *Manager) StartFlow(ctx context.Context, flowName string, attrs ...attribute.KeyValue) (context.Context, trace.Span) {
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

func (m *Manager) TraceFilePath(traceID string) string {
	path := filepath.Join(m.dataDir, "logs", "traces", traceID+".json")
	if m != nil && m.tp != nil && m.fileExp != nil && traceID != "" && !m.fileExp.isFlushed(traceID) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = m.tp.ForceFlush(ctx)
		cancel()
	}
	return path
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
	for _, marker := range []string{"/internal/", "/cmd/", "/scripts/"} {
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
	mu      sync.Mutex
	dir     string
	order   []string
	flushed map[string]bool
}

const (
	traceLockWait  = 2 * time.Second
	traceLockStale = 5 * time.Second
)

func newLocalOTLPExporter(dir string) *localOTLPExporter {
	return &localOTLPExporter{
		dir:     dir,
		flushed: map[string]bool{},
	}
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
			if len(e.order) > 128 {
				evict := e.order[0]
				e.order = e.order[1:]
				delete(e.flushed, evict)
			}
		}
		unlock, lockErr := lockTraceFile(path + ".lock")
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
		if b, err := json.MarshalIndent(doc, "", "  "); err == nil {
			if writeFileAtomic(path, append(b, '\n')) == nil {
				e.flushed[tid] = true
			}
		}
		if lockErr == nil {
			unlock()
		}
	}
	return nil
}

func (e *localOTLPExporter) Shutdown(context.Context) error {
	return nil
}
