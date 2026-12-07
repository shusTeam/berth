package skills

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type fakePathMutator struct {
	entries []string
}

func (f *fakePathMutator) raw() string { return strings.Join(f.entries, string(os.PathListSeparator)) }

func (f *fakePathMutator) HasEntry(dir string) (bool, error) {
	for _, e := range f.entries {
		if filepath.Clean(e) == filepath.Clean(dir) {
			return true, nil
		}
	}
	return false, nil
}

func (f *fakePathMutator) GetRaw() (string, error) { return f.raw(), nil }

func (f *fakePathMutator) AddEntry(dir string) (string, error) {
	before := f.raw()
	has, _ := f.HasEntry(dir)
	if !has {
		f.entries = append(f.entries, dir)
	}
	return before, nil
}

func (f *fakePathMutator) RemoveEntry(dir string) (string, error) {
	before := f.raw()
	kept := f.entries[:0]
	for _, e := range f.entries {
		if filepath.Clean(e) == filepath.Clean(dir) {
			continue
		}
		kept = append(kept, e)
	}
	f.entries = kept
	return before, nil
}

func (f *fakePathMutator) RestoreRaw(raw string) error {
	if raw == "" {
		f.entries = nil
		return nil
	}
	f.entries = strings.Split(raw, string(os.PathListSeparator))
	return nil
}

func newTestManager(t *testing.T) (*Manager, *fakePathMutator, string) {
	t.Helper()
	dataDir := t.TempDir()
	homeDir := t.TempDir()
	binDir := filepath.Join(t.TempDir(), "berth-bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(context.Background()) })
	pm := &fakePathMutator{entries: []string{`C:\Windows\System32`}}
	rules, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	return NewManager(dataDir, homeDir, binDir, tel, pm, rules), pm, binDir
}

func injectAll(t *testing.T, m *Manager) SkillStatus {
	t.Helper()
	st, err := m.Inject(context.Background(), nil, true, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("inject: %v", err)
	}
	return st
}

// TestSkillInjectFailHookRollsBackLinksAndPath 故障注入：skill inject 的 PATH 步骤失败时，
// 前面已建立的目录联接被逆序回滚，PATH 原样不变。
func TestSkillInjectFailHookRollsBackLinksAndPath(t *testing.T) {
	m, pm, binDir := newTestManager(t)

	injected := errors.New("注入故障: skill_path_add")
	safety.SetTxStepFailHook(func(kind, target string) error {
		if kind == "skill_path_add" {
			return injected
		}
		return nil
	})
	t.Cleanup(func() { safety.SetTxStepFailHook(nil) })

	_, err := m.Inject(context.Background(), nil, true, safety.ConfirmToken{Confirmed: true})
	if err == nil || !strings.Contains(err.Error(), injected.Error()) {
		t.Fatalf("应返回注入错误, got %v", err)
	}
	st, serr := m.Status()
	if serr != nil {
		t.Fatal(serr)
	}
	for _, target := range st.Targets {
		if target.State == "injected" {
			t.Fatalf("回滚后不应残留已注入联接: %s", target.TargetPath)
		}
	}
	if st.PathInjected {
		t.Fatal("回滚后 PATH 不应包含 Berth 目录")
	}
	if has, _ := pm.HasEntry(binDir); has {
		t.Fatal("fake PATH 不应残留 Berth 目录")
	}
	entries, lerr := safety.ListJournals(m.dataDir, 10)
	if lerr != nil || len(entries) != 1 || entries[0].Status != "rolled_back" {
		t.Fatalf("journal 应为 rolled_back: %+v err=%v", entries, lerr)
	}
}

// TestSkillEjectRemovesInjectedPathEntry 契约：eject 移除最后一个注入目标时，
// 对称撤销本工具注入的 PATH 条目。
func TestSkillEjectRemovesInjectedPathEntry(t *testing.T) {
	m, pm, binDir := newTestManager(t)
	st := injectAll(t, m)
	if !st.PathInjected {
		t.Fatal("注入后 PATH 应包含 Berth 目录")
	}
	if !m.hasPathMarker() {
		t.Fatal("注入后应写入 PATH 注入标记")
	}

	st, err := m.Eject(context.Background(), nil, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("eject: %v", err)
	}
	if st.PathInjected {
		t.Fatal("eject 后 PATH 不应再包含 Berth 目录")
	}
	if has, _ := pm.HasEntry(binDir); has {
		t.Fatal("fake PATH 中 Berth 目录应被移除")
	}
	if m.hasPathMarker() {
		t.Fatal("eject 后注入标记应清除")
	}
	for _, target := range st.Targets {
		if target.State == "injected" {
			t.Fatalf("eject 后不应残留注入联接: %s", target.TargetPath)
		}
	}
	// 用户原有的其他 PATH 条目不受影响
	if len(pm.entries) != 1 || pm.entries[0] != `C:\Windows\System32` {
		t.Fatalf("用户既有 PATH 条目应原样保留: %v", pm.entries)
	}
}

// TestSkillEjectKeepsPathWhileTargetsRemain 部分 eject 时仍有注入目标存活，PATH 条目保留。
func TestSkillEjectKeepsPathWhileTargetsRemain(t *testing.T) {
	m, pm, binDir := newTestManager(t)
	injectAll(t, m)

	st, err := m.Eject(context.Background(), []string{"claude"}, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("eject: %v", err)
	}
	if !st.PathInjected {
		t.Fatal("仍有其他注入目标时 PATH 条目应保留")
	}
	if has, _ := pm.HasEntry(binDir); !has {
		t.Fatal("fake PATH 中 Berth 目录应保留")
	}
	for _, target := range st.Targets {
		if target.ID == "claude" && target.State == "injected" {
			t.Fatal("claude 目标应被移出")
		}
		if target.ID != "claude" && target.State != "injected" {
			t.Fatalf("其余目标应保持注入: %s", target.ID)
		}
	}
}

// TestSkillEjectNeverTouchesUserAddedPathEntry 无注入标记时（用户自己加的同名条目），eject 绝不动 PATH。
func TestSkillEjectNeverTouchesUserAddedPathEntry(t *testing.T) {
	m, pm, binDir := newTestManager(t)
	// 只注入联接，不走 PATH 步骤；随后用户手动把 binDir 加进 PATH
	if _, err := m.Inject(context.Background(), nil, false, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("inject: %v", err)
	}
	if _, err := pm.AddEntry(binDir); err != nil {
		t.Fatal(err)
	}

	st, err := m.Eject(context.Background(), nil, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("eject: %v", err)
	}
	if !st.PathInjected {
		t.Fatal("用户自行加入的 PATH 条目不应被 eject 移除")
	}
	if has, _ := pm.HasEntry(binDir); !has {
		t.Fatal("用户自行加入的 PATH 条目应原样保留")
	}
}
