package desktop

import (
	"context"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/safety"
	"berth/internal/skills"
	bsync "berth/internal/sync"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) GetSyncWorkspace(fresh bool) (core.SyncWorkspaceView, error) {
	return s.engine.Sampler.GetSync(context.Background(), fresh)
}

func (s *Service) InspectGitHubAuth() bsync.GitHubDeviceAuth {
	return s.engine.Sync.InspectGitHubAuth(context.Background())
}

func (s *Service) ImportRules(filename, raw string) (err error) {
	ctx, span := s.startFlow(context.Background(), "导入环境规则配置")
	defer func() { telemetry.EndSpan(span, err) }()
	_, err = s.engine.Config.ImportRules(ctx, config.LayerManaged, filename, []byte(raw), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return err
}

func (s *Service) ExportSchema(kind string) (string, error) {
	raw, err := config.ExportJSONSchema(kind)
	return string(raw), err
}

func (s *Service) SyncInit(remote string) (st bsync.SyncStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "初始化跨端同步仓库")
	defer func() { telemetry.EndSpan(span, err) }()
	st, err = s.engine.Sync.Init(ctx, remote, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}

func (s *Service) PreviewSync(direction string) (bsync.SyncPreview, error) {
	return s.engine.Sync.PreviewSync(context.Background(), direction)
}

func (s *Service) StartSync(direction, digest string, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "执行跨端同步", attribute.String("sync.direction", direction))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.StartSync(ctx, direction, digest, safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) UndoSyncPull() (st bsync.SyncStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "撤销最近一次同步拉取")
	defer func() { telemetry.EndSpan(span, err) }()
	st, err = s.engine.Sync.UndoLastPull(ctx, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return st, err
}

func (s *Service) SetKeyringSecret(name, value string) (err error) {
	ctx, span := s.startFlow(context.Background(), "写入钥匙串凭据")
	defer func() { telemetry.EndSpan(span, err) }()
	err = s.engine.Sync.SetSecret(ctx, name, value, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return err
}

func (s *Service) StartRestore(confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "一键恢复同步配置与密钥")
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.StartRestore(ctx, safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) InjectSkill(targets []string, includePath bool) (st skills.SkillStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "注入 Agent 技能与 PATH")
	defer func() { telemetry.EndSpan(span, err) }()
	st, err = s.engine.Skills.Inject(ctx, targets, includePath, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}

func (s *Service) EjectSkill(targets []string) (st skills.SkillStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "移出已注入技能")
	defer func() { telemetry.EndSpan(span, err) }()
	st, err = s.engine.Skills.Eject(ctx, targets, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}
