package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"berth/internal/monitor"
	"berth/internal/safety"
	bsync "berth/internal/sync"
)

func openHistoryTestEngine(t *testing.T, dataDir string) *Engine {
	t.Helper()
	home := t.TempDir()
	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: home, BinDir: home, SecretStore: bsync.NewMemorySecretStore()})
	if err != nil {
		t.Fatal(err)
	}
	return eng
}

// 本机体征写进 RingStore，经 monitor.history IPC 按窗口读出；退出落盘后重启仍能读回。
func TestMonitorHistoryIPCAndPersistAcrossRestart(t *testing.T) {
	dataDir := t.TempDir()
	eng := openHistoryTestEngine(t, dataDir)
	eng.Sampler.sampleVitalOnce()

	raw, _ := json.Marshal(map[string]any{"window": "1h", "keys": []string{monitor.HistoryLocalKey}})
	out, err := eng.HandleRPC(context.Background(), "monitor.history", raw)
	if err != nil {
		t.Fatal(err)
	}
	view := out.(monitor.HistoryView)
	if view.Window != monitor.Window1h || view.StepSec != 15 || len(view.Series) != 1 || len(view.Series[0].Points) == 0 {
		t.Fatalf("history view = %+v", view)
	}
	if fields := view.Series[0].Fields; len(fields) != len(monitor.LocalVitalsSpec.Fields) {
		t.Fatalf("fields = %v", fields)
	}
	if trends := eng.Sampler.recentTrends(); len(trends) == 0 {
		t.Fatal("embedded trends must project the RingStore")
	}

	bad, _ := json.Marshal(map[string]any{"window": "5m"})
	if _, err := eng.HandleRPC(context.Background(), "monitor.history", bad); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("unknown window must be an invalid-argument error, got %v", err)
	}
	if _, err := eng.MonitorHistory("10m", []string{" "}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("blank series key must be rejected, got %v", err)
	}

	// Processes sharing an ID add up before the top-3 cut.
	eng.Sampler.attachCPUCulprits([]string{"chrome.exe", "chrome.exe", "chrome.exe", "node", "git", "idle"}, []float64{10, 10, 10, 15, 1, 0})
	fine, _ := eng.MonitorHistory("10m", []string{monitor.HistoryLocalKey})
	pts := fine.Series[0].Points
	culprits := pts[len(pts)-1].Culprits
	if len(culprits) != 3 || culprits[0].ID != "chrome.exe" || *culprits[0].DCPUPct != 30 || culprits[1].ID != "node" || culprits[2].ID != "git" {
		t.Fatalf("culprits = %+v", culprits)
	}

	if err := eng.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dataDir, "state", "monitor-history.bin"))
	if err != nil || info.Size() == 0 || info.Size() >= 256*1024 {
		t.Fatalf("exit snapshot = %v, %v", info, err)
	}

	again := openHistoryTestEngine(t, dataDir)
	defer again.Close()
	restored, err := again.MonitorHistory("24h", []string{"local"})
	if err != nil || len(restored.Series) != 1 || len(restored.Series[0].Points) == 0 {
		t.Fatalf("restored history = %+v, %v", restored, err)
	}
}
