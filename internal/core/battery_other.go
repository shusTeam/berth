//go:build !darwin && !windows

package core

func readBattery() (*float64, bool) {
	return nil, false
}
