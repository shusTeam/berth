//go:build darwin

package desktop

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc
#cgo darwin LDFLAGS: -framework ApplicationServices -framework IOKit -framework Foundation

#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>

static void berthDarwinPowerState(int *lockedOut, int *saverOut) {
	@autoreleasepool {
		int locked = 0;
		CFDictionaryRef session = CGSessionCopyCurrentDictionary();
		if (session) {
			CFTypeRef val = CFDictionaryGetValue(session, CFSTR("CGSSessionScreenIsLocked"));
			if (val && CFGetTypeID(val) == CFBooleanGetTypeID()) {
				locked = CFBooleanGetValue((CFBooleanRef)val) ? 1 : 0;
			}
			CFRelease(session);
		}
		*lockedOut = locked;

		int saver = 0;
		if ([[NSProcessInfo processInfo] respondsToSelector:@selector(isLowPowerModeEnabled)] &&
			[[NSProcessInfo processInfo] isLowPowerModeEnabled]) {
			saver = 1;
		} else {
			CFTypeRef blob = IOPSCopyPowerSourcesInfo();
			if (blob) {
				CFStringRef type = IOPSGetProvidingPowerSourceType(blob);
				if (type && CFStringCompare(type, CFSTR(kIOPSBatteryPowerValue), 0) == kCFCompareEqualTo) {
					saver = 1;
				}
				CFRelease(blob);
			}
		}
		*saverOut = saver;
	}
}
*/
import "C"

import "berth/internal/core"

func powerState() core.PowerState {
	var locked, saver C.int
	C.berthDarwinPowerState(&locked, &saver)
	return core.PowerState{
		Locked: locked != 0,
		Saver:  saver != 0,
	}
}
