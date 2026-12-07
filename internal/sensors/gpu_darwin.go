//go:build darwin

package sensors

/*
#cgo darwin LDFLAGS: -framework IOKit -framework CoreFoundation

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
	char name[128];
	double util_pct;
	int has_util;
	double vram_total_mb;
	int has_vram_total;
	double vram_used_mb;
	int has_vram_used;
} berth_gpu_info;

static void copy_cf_string_buf(CFTypeRef ref, char *dst, size_t dstLen) {
	if (!ref || !dst || dstLen == 0) return;
	dst[0] = '\0';
	CFTypeID tid = CFGetTypeID(ref);
	if (tid == CFStringGetTypeID()) {
		CFStringGetCString((CFStringRef)ref, dst, (CFIndex)dstLen, kCFStringEncodingUTF8);
		return;
	}
	if (tid == CFDataGetTypeID()) {
		CFIndex len = CFDataGetLength((CFDataRef)ref);
		if (len > 0) {
			CFIndex copyLen = len < (CFIndex)(dstLen - 1) ? len : (CFIndex)(dstLen - 1);
			CFDataGetBytes((CFDataRef)ref, CFRangeMake(0, copyLen), (UInt8 *)dst);
			dst[copyLen] = '\0';
		}
	}
}

static int read_cf_number_double(CFDictionaryRef dict, CFStringRef key, double *out) {
	if (!dict || !key || !out) return 0;
	CFTypeRef val = CFDictionaryGetValue(dict, key);
	if (!val || CFGetTypeID(val) != CFNumberGetTypeID()) return 0;
	double d = 0;
	if (!CFNumberGetValue((CFNumberRef)val, kCFNumberDoubleType, &d)) return 0;
	*out = d;
	return 1;
}

static int read_cf_uint64(CFDictionaryRef dict, CFStringRef key, unsigned long long *out) {
	if (!dict || !key || !out) return 0;
	CFTypeRef val = CFDictionaryGetValue(dict, key);
	if (!val || CFGetTypeID(val) != CFNumberGetTypeID()) return 0;
	long long s = 0;
	if (!CFNumberGetValue((CFNumberRef)val, kCFNumberSInt64Type, &s)) return 0;
	*out = (unsigned long long)s;
	return 1;
}

static int sample_ioaccelerator_gpus(berth_gpu_info *out, int max_out) {
	if (!out || max_out <= 0) return 0;
	CFMutableDictionaryRef matching = IOServiceMatching("IOAccelerator");
	if (!matching) return 0;
	io_iterator_t iter = 0;
	if (IOServiceGetMatchingServices(kIOMainPortDefault, matching, &iter) != KERN_SUCCESS) {
		return 0;
	}
	int count = 0;
	io_service_t svc = 0;
	while ((svc = IOIteratorNext(iter)) != 0 && count < max_out) {
		CFMutableDictionaryRef props = NULL;
		if (IORegistryEntryCreateCFProperties(svc, &props, kCFAllocatorDefault, 0) == KERN_SUCCESS && props) {
			berth_gpu_info info;
			memset(&info, 0, sizeof(info));

			CFTypeRef modelRef = CFDictionaryGetValue(props, CFSTR("model"));
			if (modelRef) {
				copy_cf_string_buf(modelRef, info.name, sizeof(info.name));
			}
			if (info.name[0] == '\0') {
				io_registry_entry_t parent = 0;
				if (IORegistryEntryGetParentEntry(svc, kIOServicePlane, &parent) == KERN_SUCCESS && parent != 0) {
					CFTypeRef pModel = IORegistryEntryCreateCFProperty(parent, CFSTR("model"), kCFAllocatorDefault, 0);
					if (pModel) {
						copy_cf_string_buf(pModel, info.name, sizeof(info.name));
						CFRelease(pModel);
					}
					IOObjectRelease(parent);
				}
			}
			if (info.name[0] == '\0') {
				CFTypeRef clsRef = CFDictionaryGetValue(props, CFSTR("IOClass"));
				if (clsRef) {
					copy_cf_string_buf(clsRef, info.name, sizeof(info.name));
				}
			}

			CFTypeRef perfRef = CFDictionaryGetValue(props, CFSTR("PerformanceStatistics"));
			if (perfRef && CFGetTypeID(perfRef) == CFDictionaryGetTypeID()) {
				CFDictionaryRef perf = (CFDictionaryRef)perfRef;
				double util = 0;
				if (read_cf_number_double(perf, CFSTR("Device Utilization %"), &util) ||
					read_cf_number_double(perf, CFSTR("Device Utilization % at cur p-state"), &util) ||
					read_cf_number_double(perf, CFSTR("Device Unit 0 Utilization %"), &util) ||
					read_cf_number_double(perf, CFSTR("Renderer Utilization %"), &util)) {
					if (util < 0) util = 0;
					if (util > 100) util = 100;
					info.util_pct = util;
					info.has_util = 1;
				}
				double vramMB = 0;
				unsigned long long bytes = 0;
				if (read_cf_number_double(perf, CFSTR("VRAM,totalMB"), &vramMB) && vramMB > 0) {
					info.vram_total_mb = vramMB;
					info.has_vram_total = 1;
				} else if (read_cf_uint64(perf, CFSTR("vramTotalBytes"), &bytes) && bytes > 0 && bytes < (1ULL << 46)) {
					info.vram_total_mb = (double)bytes / (1024.0 * 1024.0);
					info.has_vram_total = 1;
				}
				unsigned long long usedBytes = 0;
				if (read_cf_uint64(perf, CFSTR("vramUsedBytes"), &usedBytes) && usedBytes < (1ULL << 46)) {
					info.vram_used_mb = (double)usedBytes / (1024.0 * 1024.0);
					info.has_vram_used = 1;
				} else if (read_cf_uint64(perf, CFSTR("In use system memory"), &usedBytes) && usedBytes < (1ULL << 46)) {
					info.vram_used_mb = (double)usedBytes / (1024.0 * 1024.0);
					info.has_vram_used = 1;
				}
			}
			// Dual-GPU MacBooks (e.g. Intel + AMD Radeon) may sleep the discrete GPU and omit
			// PerformanceStatistics/Device Utilization %; keep the entry so GPU count/name are known.
			out[count++] = info;
			CFRelease(props);
		}
		IOObjectRelease(svc);
	}
	IOObjectRelease(iter);
	return count;
}
*/
import "C"

import (
	"context"
	"strings"
	"sync"
	"time"

	"berth/internal/monitor"
)

type DarwinGPU struct {
	mu     sync.RWMutex
	latest monitor.Sensors
}

func sampleDarwinGPU() monitor.Sensors {
	var raw [8]C.berth_gpu_info
	n := int(C.sample_ioaccelerator_gpus(&raw[0], 8))
	if n <= 0 {
		return monitor.Sensors{}
	}

	bestIdx := -1
	bestUtil := -1.0
	hasAnyUtil := false
	for i := 0; i < n; i++ {
		if raw[i].has_util == 0 {
			continue
		}
		hasAnyUtil = true
		u := float64(raw[i].util_pct)
		if u > bestUtil {
			bestUtil = u
			bestIdx = i
		}
	}
	if bestIdx < 0 {
		// All accelerators are sleeping (no utilization key reported); pick first known card and report 0%.
		bestIdx = 0
		bestUtil = 0
		hasAnyUtil = true
	}

	chosen := raw[bestIdx]
	name := strings.TrimSpace(C.GoString(&chosen.name[0]))
	var out monitor.Sensors
	out.GPUName = name
	if hasAnyUtil {
		u := bestUtil
		out.GPUPercent = &u
	}
	if chosen.has_vram_total != 0 && chosen.vram_total_mb > 0 {
		v := float64(chosen.vram_total_mb)
		out.GPUMemTotalMB = &v
	}
	if chosen.has_vram_used != 0 && chosen.vram_used_mb >= 0 {
		v := float64(chosen.vram_used_mb)
		out.GPUMemUsedMB = &v
	}
	return out
}

func (g *DarwinGPU) sample() {
	reading := sampleDarwinGPU()
	g.mu.Lock()
	g.latest = reading
	g.mu.Unlock()
}

// StartDarwinGPU polls IOKit IOAccelerator statistics without spawning subprocesses.
func StartDarwinGPU(ctx context.Context, every time.Duration) *DarwinGPU {
	if every < 2*time.Second {
		every = 2 * time.Second
	}
	g := &DarwinGPU{}
	go func() {
		ticker := time.NewTicker(every)
		defer ticker.Stop()
		g.sample()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				g.sample()
			}
		}
	}()
	return g
}

func (g *DarwinGPU) Read() monitor.Sensors {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.latest
}
