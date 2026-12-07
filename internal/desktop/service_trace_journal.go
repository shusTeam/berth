package desktop

import (
	"context"

	"berth/internal/safety"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) GetTraceSpans(traceID string) ([]telemetry.TraceSpanView, error) {
	if s == nil || s.engine == nil || s.engine.Telemetry == nil {
		return []telemetry.TraceSpanView{}, nil
	}
	return s.engine.Telemetry.ReadTraceSpans(traceID)
}

func (s *Service) RollbackJournal(opID string) (je *safety.JournalEntry, err error) {
	ctx, span := s.startFlow(context.Background(), "按历史 Journal 逆序回滚", attribute.String("operation.id", opID))
	defer func() { telemetry.EndSpan(span, err) }()
	je, err = safety.RollbackJournal(ctx, s.engine.DataDir, opID, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return je, err
}

// ListJournals 返回最近的预写式 Journal 记录，供“历史与回滚”页直接读取，
// 不再依赖同步工作区视图的顺带加载。
func (s *Service) ListJournals() ([]safety.JournalEntry, error) {
	return safety.ListJournals(s.engine.DataDir, 30)
}
