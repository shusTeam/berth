//go:build !berth_sandbox

package main

import (
	"berth/internal/core"
	"berth/internal/desktop"
	"berth/internal/ipc"
)

func sandboxIsEnabled() bool { return false }

func sandboxPrepareEnv() error { return nil }

func sandboxSetupDaemon() error { return nil }

func sandboxVerifyPeerDaemon(*ipc.Client, string) error { return nil }

const isSandboxBuild = false

func engineOptions() (core.EngineOptions, error) { return core.EngineOptions{}, nil }

func validateSandboxEngine(*core.Engine) error { return nil }

func registerSandboxHooks(*core.Engine, *desktop.Service) {}

func sandboxShutdown() {}
