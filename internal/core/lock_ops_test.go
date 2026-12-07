package core

import (
	"context"
	"testing"

	"berth/internal/lockprobe"
	"berth/internal/safety"
)

func TestUnlockFileHolderRejectsUnverifiedFastCWDTier(t *testing.T) {
	eng := &Engine{DataDir: t.TempDir()}
	id := safety.ProcessIdentity{PID: 999999, CreateTime: 1, Exe: "C:/dummy/node.exe"}
	tok := safety.ConfirmToken{Confirmed: true}

	fastOutcome := eng.unlockFileHolder(context.Background(), "C:/dummy/locked.txt", 999999, lockprobe.LockHolder{
		PID:       999999,
		MatchTier: "fast_cwd",
		AppType:   "other",
	}, id, tok)
	if fastOutcome.Status != "unverified_holder" || fastOutcome.OperationID != "" {
		t.Fatalf("fast_cwd holder should be rejected without starting journal, got %+v", fastOutcome)
	}

	missingOutcome := eng.unlockFileHolder(context.Background(), "C:/dummy/locked.txt", 999999, lockprobe.LockHolder{}, id, tok)
	if missingOutcome.Status != "not_holder" || missingOutcome.OperationID != "" {
		t.Fatalf("absent holder should return not_holder, got %+v", missingOutcome)
	}
}

func TestUnlockFileHoldersRequiresFullProcessIdentity(t *testing.T) {
	eng := &Engine{DataDir: t.TempDir()}
	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := eng.UnlockFileHolders(context.Background(), "C:/dummy/locked.txt", []safety.ProcessIdentity{{PID: 1234}}, tok); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("missing create_time/exe must fail ExitInvalid, got %v", err)
	}
	if _, err := eng.UnlockFileHolders(context.Background(), "C:/dummy/locked.txt", []safety.ProcessIdentity{{PID: 1234, CreateTime: 1, Exe: "relative.exe"}}, tok); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("relative exe must fail ExitInvalid, got %v", err)
	}
}
