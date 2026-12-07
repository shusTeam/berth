//go:build !windows && !darwin

package desktop

import "github.com/wailsapp/wails/v3/pkg/application"

func (s *Service) startMonitorStrips()                              {}
func (s *Service) closeMonitorStrips()                              {}
func (s *Service) applyStrips(Appearance)                           {}
func (s *Service) StripStatus() StripStatus                         { return StripStatus{} }
func (s *Service) ResetFloatPosition() error                        { return nil }
func (s *Service) hasNativeCard() bool                              { return false }
func (s *Service) toggleNativeCard(*application.Rect, bool, string) {}
func (s *Service) hideNativeCard()                                  {}
func (s *Service) refreshNativeCard()                               {}
func (s *Service) refreshLocalizedSurfaces()                        {}
