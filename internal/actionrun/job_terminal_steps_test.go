package actionrun

import (
	"context"
	"errors"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/telemetry"
)

// 失败或回滚终态的任务必须把步骤写回终态：进行中的步骤记为 failed，
// 未启动的步骤记为 skipped，不能停留在 running/pending。
func TestStartJobFailureWritesBackStepTerminalStates(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()
	m := New(dataDir, cfg, tel)

	run, err := m.StartJob(context.Background(), JobSpec{
		Category: "backup",
		ActionID: "project_delete",
		Title:    "删除项目 fixture",
		Steps:    []string{"第一步", "第二步", "第三步"},
	}, func(ctx context.Context, ctl *JobController) (any, string, bool, error) {
		ctl.Step(0, "succeeded", 40)
		ctl.Step(1, "running", 55)
		return nil, "", false, errors.New("模拟步骤失败并回滚")
	})
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for {
		cur, gErr := m.Get(run.ID)
		if gErr == nil && cur.Status != "running" {
			if cur.Status != "failed" {
				t.Fatalf("终态应为 failed，实际 %s", cur.Status)
			}
			if len(cur.Steps) != 3 {
				t.Fatalf("步骤数异常: %d", len(cur.Steps))
			}
			if cur.Steps[0].Status != "succeeded" {
				t.Errorf("已完成步骤应保持 succeeded，实际 %s", cur.Steps[0].Status)
			}
			if cur.Steps[1].Status != "failed" {
				t.Errorf("进行中的步骤应写回 failed，实际 %s", cur.Steps[1].Status)
			}
			if cur.Steps[2].Status != "skipped" {
				t.Errorf("未启动的步骤应写回 skipped，实际 %s", cur.Steps[2].Status)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("任务超时未结束")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// 成功路径不受影响：全部步骤 succeeded。
func TestStartJobSuccessMarksAllStepsSucceeded(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()
	m := New(dataDir, cfg, tel)

	run, err := m.StartJob(context.Background(), JobSpec{
		Category: "clean",
		ActionID: "recycle",
		Title:    "清理 fixture",
		Steps:    []string{"第一步", "第二步"},
	}, func(ctx context.Context, ctl *JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 50)
		return map[string]bool{"ok": true}, "", false, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		cur, gErr := m.Get(run.ID)
		if gErr == nil && cur.Status != "running" {
			if cur.Status != "succeeded" {
				t.Fatalf("终态应为 succeeded，实际 %s", cur.Status)
			}
			for i, st := range cur.Steps {
				if st.Status != "succeeded" {
					t.Errorf("步骤 %d 应为 succeeded，实际 %s", i, st.Status)
				}
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("任务超时未结束")
		}
		time.Sleep(50 * time.Millisecond)
	}
}
