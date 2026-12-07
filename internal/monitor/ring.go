package monitor

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// RingStore is the one in-memory history buffer every sampler writes to:
// local vitals, remote host probes and managed service metrics. Each series
// keeps three fixed-size rings (10m / 1h / 24h) whose buckets carry a
// timestamp, per-field values (null when nothing was sampled) and up to three
// inline culprit slots. Nothing goes to SQLite; Save writes one bounded binary
// snapshot that OpenRingStore reads back (see docs/decisions/0053).
type RingStore struct {
	mu     sync.RWMutex
	series map[string]*ringSeries
	dirty  bool
	path   string
	now    func() time.Time

	loopOnce  sync.Once
	closeOnce sync.Once
	stop      chan struct{}
	done      chan struct{}
}

// Window names one of the three history tiers.
type Window string

const (
	Window10m Window = "10m"
	Window1h  Window = "1h"
	Window24h Window = "24h"
)

const (
	// RingMaxFields bounds the value columns of one series.
	RingMaxFields = 6
	// CulpritSlots is the number of inline culprit slots per bucket.
	CulpritSlots = 3
	// CulpritIDLen is the byte length of a culprit short ID.
	CulpritIDLen = 16
	// RingSnapshotInterval is how often the store persists while running.
	RingSnapshotInterval = 15 * time.Minute
	// MaxRingSnapshotBytes keeps the snapshot file strictly below 256 KiB.
	MaxRingSnapshotBytes = 256*1024 - 1
	ringMaxSeries        = 256
	ringMaxKeyLen        = 512
	ringMaxFieldNameLen  = 32
)

type ringTierSpec struct {
	window Window
	span   int64 // seconds
	step   int64 // seconds
}

func (t ringTierSpec) slots() int64 { return t.span / t.step }

var ringTiers = [3]ringTierSpec{
	{window: Window10m, span: 600, step: 2},
	{window: Window1h, span: 3600, step: 15},
	{window: Window24h, span: 86400, step: 300},
}

// ParseWindow accepts exactly 10m, 1h or 24h.
func ParseWindow(raw string) (Window, error) {
	for _, tier := range ringTiers {
		if string(tier.window) == raw {
			return tier.window, nil
		}
	}
	return "", fmt.Errorf("历史窗口只支持 10m、1h、24h，收到 %q", raw)
}

func tierIndex(w Window) (int, bool) {
	for index, tier := range ringTiers {
		if tier.window == w {
			return index, true
		}
	}
	return 0, false
}

// SeriesSpec declares the columns of a series and how long a silence must last
// before the store writes an explicit null bucket (lid closed, host down).
type SeriesSpec struct {
	Fields   []string
	GapAfter time.Duration
	// Priority decides which series keep their fine tiers when the snapshot
	// budget runs out; higher survives first.
	Priority int
}

// CulpritSlot is the fixed-size inline attribution stored in every bucket.
// NaN in DCPU or DIO means the sampler did not measure it.
type CulpritSlot struct {
	ID   [CulpritIDLen]byte
	DCPU float32
	DIO  float32
}

func (c CulpritSlot) empty() bool { return c.ID[0] == 0 }

func (c CulpritSlot) idString() string {
	end := 0
	for end < len(c.ID) && c.ID[end] != 0 {
		end++
	}
	return string(c.ID[:end])
}

// Culprit is the public form of a culprit slot: who moved CPU or IO in the bucket.
type Culprit struct {
	ID      string   `json:"id"`
	DCPUPct *float64 `json:"d_cpu_pct"`
	DIOBps  *float64 `json:"d_io_bps"`
}

// HistoryPoint is one bucket. A nil value means no sample (gap).
type HistoryPoint struct {
	TS       int64      `json:"ts"`
	Values   []*float64 `json:"values"`
	Culprits []Culprit  `json:"culprits,omitempty"`
}

// HasData reports whether any field holds a value.
func (p HistoryPoint) HasData() bool {
	for _, v := range p.Values {
		if v != nil {
			return true
		}
	}
	return false
}

// Value returns field index or 0 when it is null.
func (p HistoryPoint) Value(index int) float64 {
	if index < 0 || index >= len(p.Values) || p.Values[index] == nil {
		return 0
	}
	return *p.Values[index]
}

type HistorySeries struct {
	Key    string         `json:"key"`
	Fields []string       `json:"fields"`
	Points []HistoryPoint `json:"points"`
}

// HistoryView is what IPC, desktop and CLI return for a window query.
type HistoryView struct {
	Window  Window          `json:"window"`
	StepSec int64           `json:"step_s"`
	From    int64           `json:"from"`
	To      int64           `json:"to"`
	Series  []HistorySeries `json:"series"`
}

type ringBucket struct {
	at       int64 // bucket start, unix seconds; 0 = never written
	n        [RingMaxFields]uint16
	v        [RingMaxFields]float32
	culprits [CulpritSlots]CulpritSlot
}

type ringSeries struct {
	key    string
	spec   SeriesSpec
	lastAt int64
	tiers  [len(ringTiers)][]ringBucket
}

// NewRingStore returns a store that lives only in memory.
func NewRingStore() *RingStore {
	return &RingStore{series: map[string]*ringSeries{}, now: time.Now, stop: make(chan struct{}), done: make(chan struct{})}
}

// OpenRingStore loads the snapshot at path. The store is always usable: a
// missing file is a cold start, and a damaged or truncated one is discarded
// (the returned error only explains why).
func OpenRingStore(path string) (*RingStore, error) {
	r := NewRingStore()
	r.path = path
	err := r.load(path)
	return r, err
}

func floorStep(t, step int64) int64 {
	if t >= 0 {
		return t - t%step
	}
	return t - ((t%step)+step)%step
}

func slotOf(at, step, slots int64) int64 {
	idx := (at / step) % slots
	if idx < 0 {
		idx += slots
	}
	return idx
}

func validFloat(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// validFloat32 checks the stored width: values beyond ±3.4e38 overflow to ±Inf.
func validFloat32(v float32) bool { return validFloat(float64(v)) }

func sameFields(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func newRingSeries(key string, spec SeriesSpec) *ringSeries {
	s := &ringSeries{key: key, spec: SeriesSpec{Fields: append([]string(nil), spec.Fields...), GapAfter: spec.GapAfter, Priority: spec.Priority}}
	for index, tier := range ringTiers {
		s.tiers[index] = make([]ringBucket, tier.slots())
	}
	return s
}

func validSpec(key string, spec SeriesSpec) bool {
	if key == "" || len(key) > ringMaxKeyLen || len(spec.Fields) == 0 || len(spec.Fields) > RingMaxFields {
		return false
	}
	for _, f := range spec.Fields {
		if f == "" || len(f) > ringMaxFieldNameLen {
			return false
		}
	}
	return true
}

func (r *RingStore) ensureSeriesLocked(key string, spec SeriesSpec) *ringSeries {
	s := r.series[key]
	if s != nil && sameFields(s.spec.Fields, spec.Fields) {
		s.spec.GapAfter, s.spec.Priority = spec.GapAfter, spec.Priority
		return s
	}
	if s == nil && len(r.series) >= ringMaxSeries {
		r.evictOldestLocked()
	}
	s = newRingSeries(key, spec)
	r.series[key] = s
	return s
}

func (r *RingStore) evictOldestLocked() {
	var oldest *ringSeries
	for _, s := range r.series {
		if oldest == nil || s.lastAt < oldest.lastAt {
			oldest = s
		}
	}
	if oldest != nil {
		delete(r.series, oldest.key)
	}
}

// Record writes one sample. NaN or ±Inf values are stored as null; extra
// values beyond the declared fields are ignored.
func (r *RingStore) Record(key string, spec SeriesSpec, at time.Time, values ...float64) {
	if values == nil {
		values = []float64{}
	}
	r.write(key, spec, at, values)
}

// RecordGap writes an explicit null bucket, e.g. while a host is unreachable.
func (r *RingStore) RecordGap(key string, spec SeriesSpec, at time.Time) {
	r.write(key, spec, at, nil)
}

func (r *RingStore) write(key string, spec SeriesSpec, at time.Time, values []float64) {
	if r == nil || !validSpec(key, spec) {
		return
	}
	t := at.Unix()
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.ensureSeriesLocked(key, spec)
	if s.lastAt != 0 && t < s.lastAt {
		if s.lastAt-t <= ringTiers[0].step {
			// Sub-step jitter (NTP slew): fold into the newest bucket.
			t = s.lastAt
		} else {
			// The clock went back: everything after t is now "future" data.
			s.purgeAfter(t)
		}
	}
	if s.lastAt != 0 && t > s.lastAt {
		gapAfter := int64(spec.GapAfter / time.Second)
		if gapAfter < 1 {
			gapAfter = 1
		}
		if t-s.lastAt > gapAfter {
			for index, tier := range ringTiers {
				gapStart := floorStep(s.lastAt, tier.step) + tier.step
				current := floorStep(t, tier.step)
				// A marker that already fell out of this tier's window would only
				// clobber a live slot, so skip it.
				if gapStart < current && gapStart > current-tier.span {
					s.put(index, gapStart, nil)
				}
			}
		}
	}
	for index, tier := range ringTiers {
		s.put(index, floorStep(t, tier.step), values)
	}
	s.lastAt = t
	r.dirty = true
}

func (s *ringSeries) put(tier int, start int64, values []float64) {
	spec := ringTiers[tier]
	b := &s.tiers[tier][slotOf(start, spec.step, spec.slots())]
	if b.at != start {
		*b = ringBucket{at: start}
	}
	for i, v := range values {
		if i >= len(s.spec.Fields) || i >= RingMaxFields {
			break
		}
		f := float32(v)
		if !validFloat32(f) || b.n[i] == math.MaxUint16 {
			continue
		}
		next := b.v[i] + (f-b.v[i])/float32(b.n[i]+1)
		if !validFloat32(next) {
			continue
		}
		b.n[i]++
		b.v[i] = next
	}
}

func (s *ringSeries) purgeAfter(t int64) {
	for index, tier := range ringTiers {
		limit := floorStep(t, tier.step)
		for i := range s.tiers[index] {
			if s.tiers[index][i].at > limit {
				s.tiers[index][i] = ringBucket{}
			}
		}
	}
	s.lastAt = t
}

func culpritSlotOf(c Culprit) (CulpritSlot, bool) {
	id := strings.TrimSpace(c.ID)
	if id == "" {
		return CulpritSlot{}, false
	}
	for len(id) > CulpritIDLen {
		_, size := utf8.DecodeLastRuneInString(id)
		id = id[:len(id)-size]
	}
	var slot CulpritSlot
	copy(slot.ID[:], id)
	slot.DCPU, slot.DIO = float32(math.NaN()), float32(math.NaN())
	if c.DCPUPct != nil && validFloat32(float32(*c.DCPUPct)) {
		slot.DCPU = float32(*c.DCPUPct)
	}
	if c.DIOBps != nil && validFloat32(float32(*c.DIOBps)) {
		slot.DIO = float32(*c.DIOBps)
	}
	return slot, true
}

func nanMax(a, b float32) float32 {
	if math.IsNaN(float64(a)) {
		return b
	}
	if math.IsNaN(float64(b)) {
		return a
	}
	return max(a, b)
}

func rankValue(v float32) float32 {
	if math.IsNaN(float64(v)) {
		return -1
	}
	return v
}

func mergeCulprits(current [CulpritSlots]CulpritSlot, incoming []CulpritSlot) [CulpritSlots]CulpritSlot {
	pool := make([]CulpritSlot, 0, CulpritSlots+len(incoming))
	for _, c := range current {
		if !c.empty() {
			pool = append(pool, c)
		}
	}
	for _, in := range incoming {
		merged := false
		for i := range pool {
			if pool[i].ID == in.ID {
				pool[i].DCPU = nanMax(pool[i].DCPU, in.DCPU)
				pool[i].DIO = nanMax(pool[i].DIO, in.DIO)
				merged = true
				break
			}
		}
		if !merged {
			pool = append(pool, in)
		}
	}
	sort.SliceStable(pool, func(i, j int) bool {
		if a, b := rankValue(pool[i].DCPU), rankValue(pool[j].DCPU); a != b {
			return a > b
		}
		return rankValue(pool[i].DIO) > rankValue(pool[j].DIO)
	})
	var out [CulpritSlots]CulpritSlot
	copy(out[:], pool)
	return out
}

// AttachCulprits records who moved CPU/IO into the newest bucket of the series.
// Culprits sampled long after the last value (or before it) are dropped.
func (r *RingStore) AttachCulprits(key string, at time.Time, culprits []Culprit) {
	if r == nil || len(culprits) == 0 {
		return
	}
	incoming := make([]CulpritSlot, 0, len(culprits))
	for _, c := range culprits {
		if slot, ok := culpritSlotOf(c); ok {
			incoming = append(incoming, slot)
		}
	}
	if len(incoming) == 0 {
		return
	}
	t := at.Unix()
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.series[key]
	if s == nil || s.lastAt == 0 {
		return
	}
	gapAfter := int64(s.spec.GapAfter / time.Second)
	if t < s.lastAt-ringTiers[0].step || t-s.lastAt > max(gapAfter, ringTiers[0].step) {
		return
	}
	for index, tier := range ringTiers {
		start := floorStep(s.lastAt, tier.step)
		b := &s.tiers[index][slotOf(start, tier.step, tier.slots())]
		if b.at != start {
			continue
		}
		b.culprits = mergeCulprits(b.culprits, incoming)
	}
	r.dirty = true
}

func optionalFloat(v float32) *float64 {
	if math.IsNaN(float64(v)) {
		return nil
	}
	out := float64(v)
	return &out
}

func (s *ringSeries) point(b *ringBucket) HistoryPoint {
	p := HistoryPoint{TS: b.at, Values: make([]*float64, len(s.spec.Fields))}
	for i := range s.spec.Fields {
		if b.n[i] > 0 {
			v := float64(b.v[i])
			p.Values[i] = &v
		}
	}
	for _, c := range b.culprits {
		if c.empty() {
			continue
		}
		p.Culprits = append(p.Culprits, Culprit{ID: c.idString(), DCPUPct: optionalFloat(c.DCPU), DIOBps: optionalFloat(c.DIO)})
	}
	return p
}

func windowBounds(tier ringTierSpec, now int64) (from, to int64) {
	to = floorStep(now, tier.step)
	return to - tier.span + tier.step, to
}

// tierBuckets returns the written buckets of one tier inside its window, oldest first.
func (s *ringSeries) tierBuckets(tier int, now int64) []*ringBucket {
	from, to := windowBounds(ringTiers[tier], now)
	buckets := make([]*ringBucket, 0, 64)
	for i := range s.tiers[tier] {
		b := &s.tiers[tier][i]
		if b.at != 0 && b.at >= from && b.at <= to {
			buckets = append(buckets, b)
		}
	}
	sort.Slice(buckets, func(i, j int) bool { return buckets[i].at < buckets[j].at })
	return buckets
}

func (b *ringBucket) hasData() bool {
	for _, n := range b.n {
		if n > 0 {
			return true
		}
	}
	return false
}

func (s *ringSeries) tierPoints(tier int, now int64) []HistoryPoint {
	buckets := s.tierBuckets(tier, now)
	out := make([]HistoryPoint, 0, len(buckets))
	for _, b := range buckets {
		out = append(out, s.point(b))
	}
	return out
}

func keyMatches(key string, patterns []string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, p := range patterns {
		if prefix, ok := strings.CutSuffix(p, "*"); ok {
			if strings.HasPrefix(key, prefix) {
				return true
			}
		} else if key == p {
			return true
		}
	}
	return false
}

// Query returns the window for every series matching keys (exact keys, or a
// prefix ending in "*"; empty means all). Only written buckets are returned;
// null values mark gaps, so callers never see sampling cadence as a gap.
func (r *RingStore) Query(window Window, keys []string) (HistoryView, error) {
	index, ok := tierIndex(window)
	if !ok {
		return HistoryView{}, fmt.Errorf("历史窗口只支持 10m、1h、24h，收到 %q", window)
	}
	tier := ringTiers[index]
	view := HistoryView{Window: window, StepSec: tier.step, Series: []HistorySeries{}}
	if r == nil {
		return view, nil
	}
	now := r.now().Unix()
	view.From, view.To = windowBounds(tier, now)
	r.mu.RLock()
	defer r.mu.RUnlock()
	names := make([]string, 0, len(r.series))
	for key := range r.series {
		if keyMatches(key, keys) {
			names = append(names, key)
		}
	}
	sort.Strings(names)
	for _, key := range names {
		s := r.series[key]
		view.Series = append(view.Series, HistorySeries{Key: key, Fields: append([]string(nil), s.spec.Fields...), Points: s.tierPoints(index, now)})
	}
	return view, nil
}

// Recent returns up to n points that carry data, newest last: the latest
// continuous run of the series. It reads the 10m tier first, extends into the
// coarser tiers for older history and stops at the first null (gap) bucket, so
// embedded sparklines never join live samples to data from before a lid close
// or a restart.
func (r *RingStore) Recent(key string, n int) []HistoryPoint {
	if r == nil || n <= 0 {
		return nil
	}
	now := r.now().Unix()
	r.mu.RLock()
	defer r.mu.RUnlock()
	s := r.series[key]
	if s == nil {
		return nil
	}
	newestFirst := make([]HistoryPoint, 0, n)
	cutoff := int64(math.MaxInt64)
walk:
	for index, tier := range ringTiers {
		buckets := s.tierBuckets(index, now)
		for i := len(buckets) - 1; i >= 0; i-- {
			b := buckets[i]
			if b.at+tier.step > cutoff {
				continue
			}
			if !b.hasData() {
				break walk
			}
			newestFirst = append(newestFirst, s.point(b))
			if len(newestFirst) >= n {
				break walk
			}
		}
		if len(newestFirst) > 0 {
			cutoff = newestFirst[len(newestFirst)-1].TS
		}
	}
	out := make([]HistoryPoint, len(newestFirst))
	for i, p := range newestFirst {
		out[len(out)-1-i] = p
	}
	return out
}

// Prune drops series that have been silent for longer than the widest window.
func (r *RingStore) Prune() {
	if r == nil {
		return
	}
	cutoff := r.now().Unix() - ringTiers[len(ringTiers)-1].span
	r.mu.Lock()
	defer r.mu.Unlock()
	for key, s := range r.series {
		if s.lastAt < cutoff {
			delete(r.series, key)
			r.dirty = true
		}
	}
}
