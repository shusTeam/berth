//go:build darwin

package sensors

/*
#cgo LDFLAGS: -framework IOKit -framework CoreFoundation
#include <IOKit/IOKitLib.h>
#include <string.h>

// SMC access adapted from DevStop's SMCReader.swift, itself adapted from
// Burrow SMC.swift (copyright (c) 2026 Henry Zhang, MIT License).
typedef struct { unsigned char major, minor, build, reserved; unsigned short release; } smc_version;
typedef struct { unsigned short version, length; unsigned int cpu, gpu, memory; } smc_limits;
typedef struct { unsigned int dataSize, dataType; unsigned char dataAttributes; } smc_info;
typedef struct {
	unsigned int key;
	smc_version version;
	smc_limits limits;
	smc_info info;
	unsigned char result, status, command;
	unsigned int data32;
	unsigned char bytes[32];
} smc_key_data;

_Static_assert(sizeof(smc_key_data) == 80, "AppleSMC SMCKeyData_t must be 80 bytes");

static size_t smc_struct_size(void) { return sizeof(smc_key_data); }

static io_connect_t smc_connection = 0;

static int smc_open(void) {
	if (smc_connection != 0) return 1;
	io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"));
	if (service == 0) return 0;
	kern_return_t result = IOServiceOpen(service, mach_task_self(), 0, &smc_connection);
	IOObjectRelease(service);
	return result == kIOReturnSuccess;
}

static int smc_call(smc_key_data *input, smc_key_data *output) {
	size_t size = sizeof(smc_key_data);
	return IOConnectCallStructMethod(smc_connection, 2, input, sizeof(smc_key_data), output, &size) == kIOReturnSuccess;
}

// smc_read fills bytes and type for key; returns the data size or 0.
static int smc_read(unsigned int key, unsigned char *bytes, unsigned int *type) {
	smc_key_data input, output;
	memset(&input, 0, sizeof(input));
	memset(&output, 0, sizeof(output));
	input.key = key;
	input.command = 9;
	if (!smc_call(&input, &output) || output.result != 0 || output.info.dataSize == 0) return 0;
	int size = (int)output.info.dataSize;
	*type = output.info.dataType;
	input.info.dataSize = output.info.dataSize;
	input.command = 5;
	if (!smc_call(&input, &output) || output.result != 0) return 0;
	memcpy(bytes, output.bytes, 32);
	return size > 32 ? 32 : size;
}

// smc_key_at returns the key at index, or 0.
static unsigned int smc_key_at(unsigned int index) {
	smc_key_data input, output;
	memset(&input, 0, sizeof(input));
	memset(&output, 0, sizeof(output));
	input.command = 8;
	input.data32 = index;
	if (!smc_call(&input, &output) || output.result != 0) return 0;
	return output.key;
}
*/
import "C"

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"sync"
	"time"
	"unsafe"

	"berth/internal/monitor"
)

func fourCC(key string) C.uint {
	return C.uint(binary.BigEndian.Uint32([]byte(key)))
}

func fourCCString(v uint32) string {
	var raw [4]byte
	binary.BigEndian.PutUint32(raw[:], v)
	return string(raw[:])
}

// smcValue decodes the SMC data types DevStop handles.
func smcValue(key C.uint) (float64, bool) {
	var bytes [32]C.uchar
	var kind C.uint
	if C.smc_read(key, &bytes[0], &kind) == 0 {
		return 0, false
	}
	b := *(*[32]byte)(unsafe.Pointer(&bytes[0]))
	switch fourCCString(uint32(kind)) {
	case "flt ":
		return float64(math.Float32frombits(binary.LittleEndian.Uint32(b[:4]))), true
	case "ui8 ":
		return float64(b[0]), true
	case "ui16":
		return float64(binary.BigEndian.Uint16(b[:2])), true
	case "ui32":
		return float64(binary.BigEndian.Uint32(b[:4])), true
	case "fpe2":
		return float64(int(b[0])<<6 + int(b[1])>>2), true
	case "sp78":
		return float64(int(int8(b[0]))*256+int(b[1])) / 256, true
	}
	return 0, false
}

type SMC struct {
	mu       sync.RWMutex
	latest   monitor.Sensors
	cpuKeys  []C.uint
	gpuKeys  []C.uint
	searched bool
}

func (s *SMC) discover() {
	if s.searched {
		return
	}
	s.searched = true
	count, ok := smcValue(fourCC("#KEY"))
	if !ok {
		return
	}
	for index := 0; index < int(count); index++ {
		key := C.smc_key_at(C.uint(index))
		name := fourCCString(uint32(key))
		if key == 0 || name[0] != 'T' {
			continue
		}
		if value, ok := smcValue(key); !ok || value < 10 || value > 105 {
			continue
		}
		switch name[:2] {
		case "Tg", "TG":
			s.gpuKeys = append(s.gpuKeys, key)
		case "Te", "TC", "Tp", "Tf":
			s.cpuKeys = append(s.cpuKeys, key)
		}
	}
}

func average(keys []C.uint) *float64 {
	total, count := 0.0, 0
	for _, key := range keys {
		if value, ok := smcValue(key); ok && value >= 10 && value <= 105 {
			total += value
			count++
		}
	}
	if count == 0 {
		return nil
	}
	mean := total / float64(count)
	return &mean
}

func (s *SMC) sample() {
	if C.smc_open() == 0 {
		return
	}
	s.discover()
	reading := monitor.Sensors{CPUTempC: average(s.cpuKeys), GPUTempC: average(s.gpuKeys)}
	if fans, ok := smcValue(fourCC("FNum")); ok && fans > 0 {
		for index := 0; index < int(fans); index++ {
			if rpm, ok := smcValue(fourCC(fmt.Sprintf("F%dAc", index))); ok && (reading.FanRPM == nil || rpm > *reading.FanRPM) {
				value := math.Round(rpm)
				reading.FanRPM = &value
			}
		}
	}
	s.mu.Lock()
	s.latest = reading
	s.mu.Unlock()
}

// StartSMC runs one synchronous initial sample then refreshes on its own slow timer; Read never blocks.
func StartSMC(ctx context.Context, every time.Duration) *SMC {
	if every < 5*time.Second {
		every = 5 * time.Second
	}
	s := &SMC{}
	s.sample()
	go func() {
		ticker := time.NewTicker(every)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.sample()
			}
		}
	}()
	return s
}

func smcStructSize() int {
	return int(C.smc_struct_size())
}

func (s *SMC) Read() monitor.Sensors {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.latest
}
