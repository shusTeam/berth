//go:build !windows && !darwin

package desktop

func (s *Service) startMonitorStrips()      {}
func (s *Service) closeMonitorStrips()      {}
func (s *Service) applyStrips(Appearance)   {}
func (s *Service) StripStatus() StripStatus { return StripStatus{} }
func (s *Service) refreshLocalizedSurfaces() {}
