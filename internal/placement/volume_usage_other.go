//go:build !windows && !darwin

package placement

import "context"

func allocatedVolumeUsage(context.Context, UsageRoot, []string, map[fileIdentity]struct{}, int) (VolumeUsage, bool) {
	return VolumeUsage{}, false
}

func fastCategoryVolumeUsage(context.Context, UsageRoot, []string) (VolumeUsage, bool) {
	return VolumeUsage{}, false
}
