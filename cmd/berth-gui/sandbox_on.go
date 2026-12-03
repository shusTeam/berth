//go:build berth_sandbox

package main

import (
	"berth/internal/core"
	"berth/internal/sandbox"
	"berth/internal/sandboxcore"
)

const isSandboxBuild = true

func sandboxSetup() error { return sandbox.SetupDaemon() }

func engineOptions() (core.EngineOptions, error) { return sandboxcore.EngineOptions() }

func validateSandboxEngine(eng *core.Engine) error { return sandboxcore.ValidateEngine(eng) }
