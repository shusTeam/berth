//go:build !berth_sandbox

package main

import "berth/internal/core"

func sandboxSetup() error { return nil }

func engineOptions() (core.EngineOptions, error) { return core.EngineOptions{}, nil }

func validateSandboxEngine(*core.Engine) error { return nil }
