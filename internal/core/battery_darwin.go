//go:build darwin

package core

/*
#cgo LDFLAGS: -framework IOKit -framework CoreFoundation

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/ps/IOPowerSources.h>
#include <IOKit/ps/IOPSKeys.h>

static int berthDarwinBattery(double *pctOut, int *chargingOut) {
	if (!pctOut || !chargingOut) return 0;
	*pctOut = 0;
	*chargingOut = 0;

	CFTypeRef blob = IOPSCopyPowerSourcesInfo();
	if (!blob) return 0;
	CFArrayRef list = IOPSCopyPowerSourcesList(blob);
	if (!list) {
		CFRelease(blob);
		return 0;
	}

	int found = 0;
	CFIndex count = CFArrayGetCount(list);
	for (int pass = 0; pass < 2 && !found; pass++) {
		for (CFIndex i = 0; i < count; i++) {
			CFTypeRef ps = CFArrayGetValueAtIndex(list, i);
			CFDictionaryRef desc = IOPSGetPowerSourceDescription(blob, ps);
			if (!desc) continue;

			if (pass == 0) {
				CFTypeRef psType = CFDictionaryGetValue(desc, CFSTR(kIOPSTypeKey));
				if (!psType || CFGetTypeID(psType) != CFStringGetTypeID() ||
					CFStringCompare((CFStringRef)psType, CFSTR(kIOPSInternalBatteryType), 0) != kCFCompareEqualTo) {
					continue;
				}
			}

			CFTypeRef presentVal = CFDictionaryGetValue(desc, CFSTR(kIOPSIsPresentKey));
			if (presentVal && CFGetTypeID(presentVal) == CFBooleanGetTypeID() &&
				!CFBooleanGetValue((CFBooleanRef)presentVal)) {
				continue;
			}
			if (pass == 1 && (!presentVal || CFGetTypeID(presentVal) != CFBooleanGetTypeID() ||
				!CFBooleanGetValue((CFBooleanRef)presentVal))) {
				continue;
			}

			double maxCap = 0;
			double curCap = 0;
			CFTypeRef maxRef = CFDictionaryGetValue(desc, CFSTR(kIOPSMaxCapacityKey));
			CFTypeRef curRef = CFDictionaryGetValue(desc, CFSTR(kIOPSCurrentCapacityKey));
			if (!maxRef || CFGetTypeID(maxRef) != CFNumberGetTypeID() ||
				!CFNumberGetValue((CFNumberRef)maxRef, kCFNumberDoubleType, &maxCap) || maxCap <= 0) {
				continue;
			}
			if (!curRef || CFGetTypeID(curRef) != CFNumberGetTypeID() ||
				!CFNumberGetValue((CFNumberRef)curRef, kCFNumberDoubleType, &curCap)) {
				continue;
			}

			double pct = (curCap / maxCap) * 100.0;
			if (pct < 0) pct = 0;
			if (pct > 100) pct = 100;

			int charging = 0;
			CFTypeRef chgRef = CFDictionaryGetValue(desc, CFSTR(kIOPSIsChargingKey));
			if (chgRef && CFGetTypeID(chgRef) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)chgRef)) {
				charging = 1;
			} else {
				CFTypeRef stateRef = CFDictionaryGetValue(desc, CFSTR(kIOPSPowerSourceStateKey));
				if (stateRef && CFGetTypeID(stateRef) == CFStringGetTypeID() &&
					CFStringCompare((CFStringRef)stateRef, CFSTR(kIOPSACPowerValue), 0) == kCFCompareEqualTo) {
					charging = 1;
				}
			}

			*pctOut = pct;
			*chargingOut = charging;
			found = 1;
			break;
		}
	}

	CFRelease(list);
	CFRelease(blob);
	return found;
}
*/
import "C"

func readBattery() (*float64, bool) {
	var pct C.double
	var charging C.int
	if C.berthDarwinBattery(&pct, &charging) == 0 {
		return nil, false
	}
	v := float64(pct)
	return &v, charging != 0
}
