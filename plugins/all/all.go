// Package all imports every built-in plugin. Only cmd/ imports it, so the
// core and its tests run without any plugin.
package all

import (
	_ "berth/plugins/sensorsdarwin"
	_ "berth/plugins/sensorslhm"
	_ "berth/plugins/sensorsnvidia"
)
