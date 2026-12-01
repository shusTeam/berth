package sync

import (
	"context"
	"errors"
	"os/exec"
	"testing"
	"time"

	"berth/internal/safety"
)

func stubGH(t *testing.T, lookErr error, run func(args ...string) ([]byte, error)) {
	t.Helper()
	oldLook, oldRun := ghLookPath, ghRun
	ghLookPath = func(string) (string, error) {
		if lookErr != nil {
			return "", lookErr
		}
		return "gh", nil
	}
	ghRun = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		return run(args...)
	}
	t.Cleanup(func() { ghLookPath, ghRun = oldLook, oldRun })
}

func ghReason(t *testing.T, err error) string {
	t.Helper()
	var ce *safety.CodedError
	if !errors.As(err, &ce) {
		t.Fatalf("期望带分类的错误，实际: %v", err)
	}
	return ce.Reason
}

func TestListReposClassifiesFailures(t *testing.T) {
	m := &Manager{}
	ctx := context.Background()
	cases := []struct {
		name   string
		look   error
		run    func(args ...string) ([]byte, error)
		reason string
	}{
		{"gh 不存在", exec.ErrNotFound, nil, GHMissing},
		{"gh 执行失败", nil, func(...string) ([]byte, error) { return nil, errors.New("boom") }, GHFailed},
		{"gh 未登录", nil, func(...string) ([]byte, error) {
			return nil, &exec.ExitError{Stderr: []byte("To get started with GitHub CLI, please run:  gh auth login")}
		}, GHUnauthenticated},
		{"gh 超时", nil, func(...string) ([]byte, error) { return nil, context.DeadlineExceeded }, GHTimeout},
		{"JSON 解析失败", nil, func(...string) ([]byte, error) { return []byte("not json"), nil }, GHParse},
	}
	for _, tc := range cases {
		t.Run("远端仓库/"+tc.name, func(t *testing.T) {
			stubGH(t, tc.look, tc.run)
			repos, err := m.ListManagedRepos(ctx, "", 10)
			if err == nil || repos != nil {
				t.Fatalf("失败时应返回错误且不返回列表，得到 repos=%v err=%v", repos, err)
			}
			if got := ghReason(t, err); got != tc.reason {
				t.Fatalf("分类 = %s，期望 %s", got, tc.reason)
			}
		})
		t.Run("星标仓库/"+tc.name, func(t *testing.T) {
			stubGH(t, tc.look, tc.run)
			repos, err := m.ListStarredRepos(ctx, 10)
			if err == nil || repos != nil {
				t.Fatalf("失败时应返回错误且不返回列表，得到 repos=%v err=%v", repos, err)
			}
			if got := ghReason(t, err); got != tc.reason {
				t.Fatalf("分类 = %s，期望 %s", got, tc.reason)
			}
		})
	}
}

func TestListReposSuccessMayBeEmpty(t *testing.T) {
	m := &Manager{}
	stubGH(t, nil, func(...string) ([]byte, error) { return []byte("[]"), nil })
	managed, err := m.ListManagedRepos(context.Background(), "", 10)
	if err != nil || managed == nil || len(managed) != 0 {
		t.Fatalf("成功且为空应返回空列表而非错误: %v %v", managed, err)
	}
	starred, err := m.ListStarredRepos(context.Background(), 10)
	if err != nil || starred == nil || len(starred) != 0 {
		t.Fatalf("成功且为空应返回空列表而非错误: %v %v", starred, err)
	}
}

func TestGHOutputReportsDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	time.Sleep(2 * time.Millisecond)
	_, err := ghOutput(ctx, "gh-binary-that-does-not-exist", "version")
	if err == nil {
		t.Fatal("期望出错")
	}
	if got := ghReason(t, classifyGHRunError(err, "读取")); got != GHTimeout && got != GHFailed {
		t.Fatalf("未预期的分类 %s", got)
	}
}

func TestGetRepoReadmeDecodeCacheAnd404(t *testing.T) {
	m := &Manager{}
	calls := 0
	stubGH(t, nil, func(args ...string) ([]byte, error) {
		calls++
		if len(args) > 0 && args[len(args)-1] == "repos/acme/noreadme/readme" {
			return nil, &exec.ExitError{Stderr: []byte("gh: Not Found (HTTP 404)")}
		}
		return []byte(`{"path":"README.md","html_url":"https://github.com/acme/demo/blob/main/README.md","encoding":"base64","content":"IyBEZW1vCgpoZWxsbw==\n"}`), nil
	})

	ctx := context.Background()
	r1, err := m.GetRepoReadme(ctx, "acme/demo")
	if err != nil {
		t.Fatalf("GetRepoReadme 失败: %v", err)
	}
	if r1.Path != "README.md" || r1.Content != "# Demo\n\nhello" || r1.Missing {
		t.Fatalf("README 内容异常: %+v", r1)
	}
	r2, err := m.GetRepoReadme(ctx, "acme/demo")
	if err != nil || r2.Content != r1.Content || calls != 1 {
		t.Fatalf("期望命中缓存只调用 1 次，实际 calls=%d err=%v", calls, err)
	}

	missing, err := m.GetRepoReadme(ctx, "acme/noreadme")
	if err != nil || !missing.Missing || missing.Content != "" {
		t.Fatalf("404 应返回 Missing=true 而非错误，实际 %+v err=%v", missing, err)
	}
}

func TestMutateRemoteRepoDeleteScopeAndJournal(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	m := &Manager{dataDir: dataDir}

	authPushed := make(chan GitHubDeviceAuth, 4)
	m.SetOnAuthChange(func(a GitHubDeviceAuth) {
		select {
		case authPushed <- a:
		default:
		}
	})

	// 1) 确认名不匹配时直接阻断
	stubGH(t, nil, func(...string) ([]byte, error) { return []byte("ok"), nil })
	if err := m.MutateRemoteRepo(ctx, "shusfun/demo", "delete", "shusfun/other", safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("确认名称不一致时应拦截")
	}

	// 2) 缺少 delete_repo 权限时归类为 GHMissingDeleteScope 并推送最新授权态
	stubGH(t, nil, func(args ...string) ([]byte, error) {
		if len(args) >= 2 && args[0] == "repo" && args[1] == "delete" {
			return nil, &exec.ExitError{Stderr: []byte(`To delete this repository, you need the "delete_repo" scope. To request it, run: gh auth refresh -h github.com -s delete_repo`)}
		}
		if len(args) >= 2 && args[0] == "api" && args[len(args)-1] == "user" {
			return []byte(`{"login":"shusfun"}`), nil
		}
		if len(args) >= 2 && args[0] == "auth" && args[1] == "status" {
			return []byte("Token scopes: 'repo', 'read:org'"), nil
		}
		return []byte(`{"private":true}`), nil
	})
	err := m.MutateRemoteRepo(ctx, "shusfun/demo", "delete", "shusfun/demo", safety.ConfirmToken{Confirmed: true})
	if err == nil {
		t.Fatal("缺少 delete_repo 权限应返回错误")
	}
	if got := ghReason(t, err); got != GHMissingDeleteScope {
		t.Fatalf("期望 %s，实际 %s (%v)", GHMissingDeleteScope, got, err)
	}
	select {
	case pushed := <-authPushed:
		if pushed.HasDeleteScope {
			t.Fatalf("回查授权态应标记 HasDeleteScope=false，实际 %+v", pushed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("缺少删除权限后应异步触发 pushAuth")
	}

	// 3) 授权充足时成功删除、写入预写式 Journal 并清掉 README 缓存
	m.cacheReadme("shusfun/demo", GitHubRepoReadme{Repo: "shusfun/demo", Content: "# hi"}, time.Now())
	var deletedArgs []string
	stubGH(t, nil, func(args ...string) ([]byte, error) {
		deletedArgs = append([]string(nil), args...)
		return []byte("deleted"), nil
	})
	if err := m.MutateRemoteRepo(ctx, "shusfun/demo", "delete", "shusfun/demo", safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("删除远端仓库失败: %v", err)
	}
	if len(deletedArgs) != 4 || deletedArgs[0] != "repo" || deletedArgs[1] != "delete" || deletedArgs[2] != "shusfun/demo" || deletedArgs[3] != "--yes" {
		t.Fatalf("gh repo delete 参数异常: %v", deletedArgs)
	}
	if _, cached := m.readmeCache["shusfun/demo"]; cached {
		t.Fatal("删除后应淘汰 README 缓存")
	}
	journals, jErr := safety.ListJournals(dataDir, 10)
	if jErr != nil || len(journals) != 2 || journals[0].Status != "committed" || journals[1].Status != "rolled_back" {
		t.Fatalf("期望写入 committed 与 rolled_back 两条 Journal，实际 err=%v journals=%+v", jErr, journals)
	}
}
