package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"journal.list":     (*Engine).rpcJournalList,
		"journal.rollback": (*Engine).rpcJournalRollback,
	})
}

func (e *Engine) rpcJournalList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return safety.ListJournals(e.DataDir, 30)
}

func (e *Engine) rpcJournalRollback(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		OpID    string              `json:"op_id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return safety.RollbackJournal(ctx, e.DataDir, p.OpID, p.Confirm)
}
