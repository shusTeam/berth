package monitor

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"math"
	"os"
	"sort"
	"time"

	"berth/internal/safety"
)

// Snapshot layout (little-endian):
//
//	header  : magic "BRRS" | version u16 | reserved u16 | payload length u32
//	payload : saved_at i64 | series count u16 | series headers | block count u16 | blocks
//	trailer : crc32(IEEE) of payload u32
//
// series header: key (u16 len + bytes) | priority i16 | gap_after_s u32 |
// last_at i64 | field count u8 | fields (u8 len + bytes)
// block: series index u16 | tier u8 | bucket count u16 | first at i64 | buckets
// bucket: steps since previous bucket uvarint (absent for the first) |
// value mask u8 | one f32 per set bit | culprit count u8 |
// culprits (id u8 len + bytes | d_cpu f32 | d_io f32)
//
// Blocks of the top priority level (local vitals) come first with every tier;
// all other series follow tier by tier (24h, then 1h, then 10m) and by priority
// inside a tier. A block that would push the file past MaxRingSnapshotBytes is
// skipped, so the vitals and then the 24h history of every series survive first.
const (
	ringMagic      = "BRRS"
	ringVersion    = 1
	ringHeaderLen  = 12
	ringTrailerLen = 4
)

var errRingSnapshot = errors.New("监视历史快照已损坏")

// Save atomically writes the snapshot if anything changed since the last save.
func (r *RingStore) Save() error {
	if r == nil || r.path == "" {
		return nil
	}
	r.Prune()
	r.mu.Lock()
	if !r.dirty {
		r.mu.Unlock()
		return nil
	}
	data := r.encodeLocked(r.now().Unix())
	r.dirty = false
	r.mu.Unlock()
	if err := safety.WriteFileAtomic(r.path, data, 0o600); err != nil {
		r.mu.Lock()
		r.dirty = true
		r.mu.Unlock()
		return err
	}
	return nil
}

// StartAutosave persists every interval until Close. Calling it twice is a no-op.
func (r *RingStore) StartAutosave(interval time.Duration) {
	if r == nil || r.path == "" || interval <= 0 {
		return
	}
	r.loopOnce.Do(func() {
		go func() {
			defer close(r.done)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-r.stop:
					return
				case <-ticker.C:
					_ = r.Save()
				}
			}
		}()
	})
}

// Close stops the autosave loop and writes the final snapshot.
func (r *RingStore) Close() error {
	if r == nil {
		return nil
	}
	var err error
	r.closeOnce.Do(func() {
		close(r.stop)
		// Without a running loop nobody closes done; claim the once here.
		r.loopOnce.Do(func() { close(r.done) })
		<-r.done
		err = r.Save()
	})
	return err
}

type ringWriter struct{ bytes.Buffer }

func (w *ringWriter) u8(v uint8)   { w.WriteByte(v) }
func (w *ringWriter) u16(v uint16) { _ = binary.Write(w, binary.LittleEndian, v) }
func (w *ringWriter) u32(v uint32) { _ = binary.Write(w, binary.LittleEndian, v) }
func (w *ringWriter) i64(v int64)  { _ = binary.Write(w, binary.LittleEndian, v) }
func (w *ringWriter) f32(v float32) {
	w.u32(math.Float32bits(v))
}
func (w *ringWriter) str8(s string) {
	w.u8(uint8(len(s)))
	w.WriteString(s)
}

func (r *RingStore) orderedSeriesLocked() []*ringSeries {
	list := make([]*ringSeries, 0, len(r.series))
	for _, s := range r.series {
		list = append(list, s)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].spec.Priority != list[j].spec.Priority {
			return list[i].spec.Priority > list[j].spec.Priority
		}
		if list[i].lastAt != list[j].lastAt {
			return list[i].lastAt > list[j].lastAt
		}
		return list[i].key < list[j].key
	})
	return list
}

func encodeBlock(s *ringSeries, seriesIndex, tier int, now int64) []byte {
	buckets := s.tierBuckets(tier, now)
	if len(buckets) == 0 {
		return nil
	}
	var w ringWriter
	w.u16(uint16(seriesIndex))
	w.u8(uint8(tier))
	w.u16(uint16(len(buckets)))
	w.i64(buckets[0].at)
	for j, b := range buckets {
		if j > 0 {
			w.Write(binary.AppendUvarint(nil, uint64((b.at-buckets[j-1].at)/ringTiers[tier].step)))
		}
		var mask uint8
		for i := range s.spec.Fields {
			if b.n[i] > 0 {
				mask |= 1 << i
			}
		}
		w.u8(mask)
		for i := range s.spec.Fields {
			if b.n[i] > 0 {
				w.f32(b.v[i])
			}
		}
		count := 0
		for _, c := range b.culprits {
			if !c.empty() {
				count++
			}
		}
		w.u8(uint8(count))
		for _, c := range b.culprits {
			if c.empty() {
				continue
			}
			w.str8(c.idString())
			w.f32(c.DCPU)
			w.f32(c.DIO)
		}
	}
	return w.Bytes()
}

func (r *RingStore) encodeLocked(now int64) []byte {
	const budget = MaxRingSnapshotBytes - ringHeaderLen - ringTrailerLen
	series := r.orderedSeriesLocked()
	var headers ringWriter
	kept := 0
	for _, s := range series {
		var h ringWriter
		h.u16(uint16(len(s.key)))
		h.WriteString(s.key)
		h.u16(uint16(int16(s.spec.Priority)))
		h.u32(uint32(s.spec.GapAfter / time.Second))
		h.i64(s.lastAt)
		h.u8(uint8(len(s.spec.Fields)))
		for _, f := range s.spec.Fields {
			h.str8(f)
		}
		if headers.Len()+h.Len() > budget/4 {
			break
		}
		headers.Write(h.Bytes())
		kept++
	}
	series = series[:kept]

	var payload ringWriter
	payload.i64(now)
	payload.u16(uint16(kept))
	payload.Write(headers.Bytes())
	blockCountAt := payload.Len()
	payload.u16(0)
	blocks := 0
	add := func(index, tier int) {
		block := encodeBlock(series[index], index, tier, now)
		if block != nil && payload.Len()+len(block) <= budget {
			payload.Write(block)
			blocks++
		}
	}
	// The top priority level (local vitals) keeps every tier; everything else
	// goes tier by tier, so no 10m/1h block ever displaces a 24h block.
	top := 0
	for top < len(series) && series[top].spec.Priority == series[0].spec.Priority {
		top++
	}
	for index := 0; index < top; index++ {
		for tier := len(ringTiers) - 1; tier >= 0; tier-- {
			add(index, tier)
		}
	}
	for tier := len(ringTiers) - 1; tier >= 0; tier-- {
		for index := top; index < len(series); index++ {
			add(index, tier)
		}
	}
	body := payload.Bytes()
	binary.LittleEndian.PutUint16(body[blockCountAt:], uint16(blocks))

	var out ringWriter
	out.WriteString(ringMagic)
	out.u16(ringVersion)
	out.u16(0)
	out.u32(uint32(len(body)))
	out.Write(body)
	out.u32(crc32.ChecksumIEEE(body))
	return out.Bytes()
}

type ringReader struct {
	b   []byte
	off int
	bad bool
}

func (r *ringReader) take(n int) []byte {
	if r.bad || n < 0 || r.off+n > len(r.b) {
		r.bad = true
		return make([]byte, max(n, 0))
	}
	out := r.b[r.off : r.off+n]
	r.off += n
	return out
}
func (r *ringReader) u8() uint8    { return r.take(1)[0] }
func (r *ringReader) u16() uint16  { return binary.LittleEndian.Uint16(r.take(2)) }
func (r *ringReader) u32() uint32  { return binary.LittleEndian.Uint32(r.take(4)) }
func (r *ringReader) i64() int64   { return int64(binary.LittleEndian.Uint64(r.take(8))) }
func (r *ringReader) f32() float32 { return math.Float32frombits(r.u32()) }
func (r *ringReader) uvarint() uint64 {
	if r.bad {
		return 0
	}
	v, n := binary.Uvarint(r.b[r.off:])
	if n <= 0 {
		r.bad = true
		return 0
	}
	r.off += n
	return v
}
func (r *ringReader) str8() string { return string(r.take(int(r.u8()))) }

func (r *RingStore) load(path string) error {
	if path == "" {
		return nil
	}
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("读取监视历史快照失败: %w", err)
	}
	if info.Size() > MaxRingSnapshotBytes {
		return fmt.Errorf("%w: 文件超出 256KiB 上限", errRingSnapshot)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("读取监视历史快照失败: %w", err)
	}
	series, err := decodeRingSnapshot(data)
	if err != nil {
		return err
	}
	r.mu.Lock()
	r.series = series
	r.mu.Unlock()
	return nil
}

func decodeRingSnapshot(data []byte) (map[string]*ringSeries, error) {
	if len(data) < ringHeaderLen+ringTrailerLen || len(data) > MaxRingSnapshotBytes || string(data[:4]) != ringMagic {
		return nil, errRingSnapshot
	}
	if binary.LittleEndian.Uint16(data[4:6]) != ringVersion {
		return nil, fmt.Errorf("%w: 版本不符", errRingSnapshot)
	}
	payloadLen := int(binary.LittleEndian.Uint32(data[8:12]))
	if ringHeaderLen+payloadLen+ringTrailerLen != len(data) {
		return nil, fmt.Errorf("%w: 文件被截断", errRingSnapshot)
	}
	payload := data[ringHeaderLen : ringHeaderLen+payloadLen]
	if crc32.ChecksumIEEE(payload) != binary.LittleEndian.Uint32(data[ringHeaderLen+payloadLen:]) {
		return nil, fmt.Errorf("%w: 校验和不符", errRingSnapshot)
	}
	rd := &ringReader{b: payload}
	_ = rd.i64() // saved_at
	count := int(rd.u16())
	if count > ringMaxSeries {
		return nil, errRingSnapshot
	}
	ordered := make([]*ringSeries, 0, count)
	out := make(map[string]*ringSeries, count)
	for i := 0; i < count && !rd.bad; i++ {
		key := string(rd.take(int(rd.u16())))
		spec := SeriesSpec{Priority: int(int16(rd.u16())), GapAfter: time.Duration(rd.u32()) * time.Second}
		lastAt := rd.i64()
		fields := int(rd.u8())
		for f := 0; f < fields && !rd.bad; f++ {
			spec.Fields = append(spec.Fields, rd.str8())
		}
		if rd.bad || !validSpec(key, spec) || out[key] != nil {
			return nil, errRingSnapshot
		}
		s := newRingSeries(key, spec)
		s.lastAt = lastAt
		ordered = append(ordered, s)
		out[key] = s
	}
	blocks := int(rd.u16())
	for i := 0; i < blocks && !rd.bad; i++ {
		index, tier, buckets := int(rd.u16()), int(rd.u8()), int(rd.u16())
		if index >= len(ordered) || tier >= len(ringTiers) {
			return nil, errRingSnapshot
		}
		s, spec := ordered[index], ringTiers[tier]
		at := rd.i64()
		for j := 0; j < buckets && !rd.bad; j++ {
			if j > 0 {
				steps := rd.uvarint()
				if steps == 0 || steps > uint64(spec.slots()) {
					return nil, errRingSnapshot
				}
				at += int64(steps) * spec.step
			}
			b := ringBucket{at: at}
			mask := rd.u8()
			if b.at == 0 || b.at%spec.step != 0 || int(mask)>>len(s.spec.Fields) != 0 {
				return nil, errRingSnapshot
			}
			for f := range s.spec.Fields {
				if mask&(1<<f) != 0 {
					b.v[f], b.n[f] = rd.f32(), 1
					if !validFloat32(b.v[f]) {
						return nil, fmt.Errorf("%w: 非有限数值", errRingSnapshot)
					}
				}
			}
			culprits := int(rd.u8())
			if culprits > CulpritSlots {
				return nil, errRingSnapshot
			}
			for c := 0; c < culprits && !rd.bad; c++ {
				id := rd.str8()
				if id == "" || len(id) > CulpritIDLen {
					return nil, errRingSnapshot
				}
				copy(b.culprits[c].ID[:], id)
				b.culprits[c].DCPU, b.culprits[c].DIO = rd.f32(), rd.f32()
				// NaN means "not measured"; ±Inf can only come from tampering.
				if math.IsInf(float64(b.culprits[c].DCPU), 0) || math.IsInf(float64(b.culprits[c].DIO), 0) {
					return nil, fmt.Errorf("%w: 非有限数值", errRingSnapshot)
				}
			}
			s.tiers[tier][slotOf(b.at, spec.step, spec.slots())] = b
		}
	}
	if rd.bad || rd.off != len(payload) {
		return nil, fmt.Errorf("%w: 结构不完整", errRingSnapshot)
	}
	return out, nil
}
