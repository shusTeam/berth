package desktop

import (
	"sort"
	"strings"

	"berth/internal/core"
)

func normalizeDemandSessionKey(sessionKey string) string {
	trimmed := strings.TrimSpace(sessionKey)
	if trimmed == "" {
		return "main"
	}
	return trimmed
}

func (s *Service) setWindowVisibility(sessionKey string, visible bool, popoverVisible *bool) {
	key := normalizeDemandSessionKey(sessionKey)
	s.demandSyncMu.Lock()
	if s.windowDemands == nil {
		s.windowDemands = make(map[string]windowSamplingEntry)
	}
	entry := s.windowDemands[key]
	if entry.activeWorkspace == "" && key == "main" && s.engine != nil && s.engine.Sampler != nil {
		entry.activeWorkspace = s.engine.Sampler.Demand().ActiveWorkspace
	}
	entry.windowVisible = visible
	s.windowDemands[key] = entry
	if popoverVisible != nil {
		s.popoverVisible = *popoverVisible
	}
	priorVisible, nextVisible := s.commitSamplingDemandLocked()
	s.demandSyncMu.Unlock()
	if priorVisible != nextVisible {
		s.applyStrips(s.appearance())
	}
}

func (s *Service) clearWindowSamplingDemand(sessionKey string) {
	key := normalizeDemandSessionKey(sessionKey)
	s.demandSyncMu.Lock()
	if s.windowDemands != nil {
		delete(s.windowDemands, key)
	}
	priorVisible, nextVisible := s.commitSamplingDemandLocked()
	s.demandSyncMu.Unlock()
	if priorVisible != nextVisible {
		s.applyStrips(s.appearance())
	}
}

func (s *Service) setPopoverVisible(visible bool) bool {
	s.demandSyncMu.Lock()
	prev := s.popoverVisible
	s.popoverVisible = visible
	s.commitSamplingDemandLocked()
	s.demandSyncMu.Unlock()
	return prev
}

func (s *Service) isPopoverVisible() bool {
	s.demandSyncMu.Lock()
	vis := s.popoverVisible
	s.demandSyncMu.Unlock()
	return vis
}

func (s *Service) setStatusBarVisible(visible bool) {
	s.demandSyncMu.Lock()
	s.statusBarVisible = visible
	s.commitSamplingDemandLocked()
	s.demandSyncMu.Unlock()
}

func (s *Service) isWindowVisibleDemand() bool {
	if s.engine == nil || s.engine.Sampler == nil {
		return false
	}
	s.demandSyncMu.Lock()
	vis := s.engine.Sampler.Demand().WindowVisible
	s.demandSyncMu.Unlock()
	return vis
}

func (s *Service) commitSamplingDemandLocked() (bool, bool) {
	if s.engine == nil || s.engine.Sampler == nil {
		return false, false
	}
	prior := s.engine.Sampler.Demand()
	var next core.SamplingDemand
	if s.windowDemands == nil {
		next = prior
		next.PopoverVisible = s.popoverVisible
		next.StatusBarVisible = s.statusBarVisible
	} else {
		visible, primaryWS, workspaces, paused := s.computeUnionDemandLocked()
		next = core.SamplingDemand{
			StatusBarVisible: s.statusBarVisible,
			WindowVisible:    visible,
			PopoverVisible:   s.popoverVisible,
			ActiveWorkspace:  primaryWS,
			ActiveWorkspaces: workspaces,
			ProcessPaused:    paused,
		}
	}
	s.engine.Sampler.SetDemand(next)
	return prior.WindowVisible, next.WindowVisible
}

func (s *Service) computeUnionDemandLocked() (bool, string, []string, bool) {
	if len(s.windowDemands) == 0 {
		return false, "", nil, false
	}
	var workspaces []string
	seenWS := make(map[string]struct{})
	addWS := func(ws string) {
		ws = strings.TrimSpace(ws)
		if ws == "" {
			return
		}
		if _, ok := seenWS[ws]; ok {
			return
		}
		seenWS[ws] = struct{}{}
		workspaces = append(workspaces, ws)
	}

	anyVisible := false
	hasVisibleMachine := false
	allVisibleMachinePaused := true
	mainEntry, hasMain := s.windowDemands["main"]

	for _, entry := range s.windowDemands {
		if !entry.windowVisible {
			continue
		}
		anyVisible = true
		addWS(entry.activeWorkspace)
		if entry.activeWorkspace == "machine" {
			hasVisibleMachine = true
			if !entry.processPaused {
				allVisibleMachinePaused = false
			}
		}
	}

	if !anyVisible {
		if hasMain {
			return false, mainEntry.activeWorkspace, nil, mainEntry.processPaused
		}
		for _, entry := range s.windowDemands {
			return false, entry.activeWorkspace, nil, entry.processPaused
		}
		return false, "", nil, false
	}

	sort.Strings(workspaces)
	primaryWS := ""
	if hasMain && mainEntry.windowVisible && strings.TrimSpace(mainEntry.activeWorkspace) != "" {
		primaryWS = strings.TrimSpace(mainEntry.activeWorkspace)
	} else if len(workspaces) > 0 {
		primaryWS = workspaces[0]
	}

	paused := false
	if hasVisibleMachine {
		paused = allVisibleMachinePaused
	} else if len(s.windowDemands) == 1 && hasMain {
		paused = mainEntry.processPaused
	}
	return true, primaryWS, workspaces, paused
}

// SetWindowSamplingDemand records one window's visibility/workspace demand and updates the union demand.
func (s *Service) SetWindowSamplingDemand(sessionKey string, windowVisible bool, activeWorkspace string, processPaused bool) {
	key := normalizeDemandSessionKey(sessionKey)
	if sessionID, isTool := strings.CutPrefix(key, "tool/"); isTool {
		s.mu.RLock()
		hasApp := s.app != nil
		s.mu.RUnlock()
		if hasApp && currentToolWindow(sessionID) == nil {
			s.clearWindowSamplingDemand(key)
			return
		}
	}
	s.demandSyncMu.Lock()
	if s.windowDemands == nil {
		s.windowDemands = make(map[string]windowSamplingEntry)
	}
	s.windowDemands[key] = windowSamplingEntry{
		windowVisible:   windowVisible,
		activeWorkspace: strings.TrimSpace(activeWorkspace),
		processPaused:   processPaused,
	}
	priorVisible, nextVisible := s.commitSamplingDemandLocked()
	s.demandSyncMu.Unlock()
	if priorVisible != nextVisible {
		s.applyStrips(s.appearance())
	}
}

func (s *Service) SetSamplingDemand(windowVisible bool, activeWorkspace string, processPaused bool) {
	s.SetWindowSamplingDemand("main", windowVisible, activeWorkspace, processPaused)
}
