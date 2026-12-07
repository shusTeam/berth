package monitor

import (
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

var ringBase = time.Unix(1_800_000_000, 0) // aligned to every tier step

func newTestRing(t *testing.T, path string) (*RingStore, *fakeClock) {
	t.Helper()
	clock := &fakeClock{t: ringBase}
	r := NewRingStore()
	r.path = path
	r.now = clock.now
	return r, clock
}

func record(r *RingStore, clock *fakeClock, at time.Time, cpu float64) {
	clock.t = at
	r.Record(HistoryLocalKey, LocalVitalsSpec, at, cpu, 50, 1, 2, 3, 4)
}

func query(t *testing.T, r *RingStore, w Window) HistorySeries {
	t.Helper()
	view, err := r.Query(w, []string{HistoryLocalKey})
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Series) != 1 {
		t.Fatalf("series = %d, want 1", len(view.Series))
	}
	return view.Series[0]
}

func TestRingColdStartWithoutSnapshot(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "monitor-history.bin")
	r, err := OpenRingStore(path)
	if err != nil {
		t.Fatalf("missing snapshot must be a silent cold start: %v", err)
	}
	view, err := r.Query(Window10m, nil)
	if err != nil || len(view.Series) != 0 {
		t.Fatalf("cold store = %+v, %v", view, err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
		t.Fatalf("an untouched store must not write a file: %v", statErr)
	}
}

func TestRingSnapshotRoundTripKeepsValuesGapsAndCulprits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ring.bin")
	r, clock := newTestRing(t, path)
	for i := 0; i < 10; i++ {
		record(r, clock, ringBase.Add(time.Duration(i*2)*time.Second), float64(i))
	}
	cpu := 42.5
	r.AttachCulprits(HistoryLocalKey, clock.t, []Culprit{{ID: "node-dev-server-long-name", DCPUPct: &cpu}})
	r.RecordGap(HostHistoryKey("h1"), HostProbeSpec, clock.t)
	if err := r.Save(); err != nil {
		t.Fatal(err)
	}

	loaded, err := OpenRingStore(path)
	if err != nil {
		t.Fatal(err)
	}
	loaded.now = clock.now
	got := query(t, loaded, Window10m)
	want := query(t, r, Window10m)
	if len(got.Points) != 10 || len(got.Points) != len(want.Points) {
		t.Fatalf("points = %d, want 10", len(got.Points))
	}
	last := got.Points[len(got.Points)-1]
	if last.Value(LocalCPUPct) != 9 || len(last.Culprits) != 1 || last.Culprits[0].ID != "node-dev-server-" || *last.Culprits[0].DCPUPct != 42.5 || last.Culprits[0].DIOBps != nil {
		t.Fatalf("last point = %+v", last)
	}
	host, _ := loaded.Query(Window10m, []string{"host:*"})
	if len(host.Series) != 1 || len(host.Series[0].Points) != 1 || host.Series[0].Points[0].HasData() {
		t.Fatalf("explicit gap must survive as a null bucket: %+v", host)
	}
}

func TestRingDamagedOrTruncatedSnapshotIsDiscarded(t *testing.T) {
	dir := t.TempDir()
	src, clock := newTestRing(t, filepath.Join(dir, "good.bin"))
	for i := 0; i < 50; i++ {
		record(src, clock, ringBase.Add(time.Duration(i*2)*time.Second), 10)
	}
	if err := src.Save(); err != nil {
		t.Fatal(err)
	}
	good, err := os.ReadFile(filepath.Join(dir, "good.bin"))
	if err != nil {
		t.Fatal(err)
	}
	flipped := append([]byte(nil), good...)
	flipped[len(flipped)/2] ^= 0xff
	cases := map[string][]byte{
		"truncated":   good[:len(good)/2],
		"header-only": good[:ringHeaderLen],
		"flipped":     flipped,
		"garbage":     []byte("not a ring snapshot at all"),
		"empty":       {},
	}
	for name, data := range cases {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(dir, name+".bin")
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			r, err := OpenRingStore(path)
			if err == nil {
				t.Fatal("damaged snapshot must report why it was discarded")
			}
			view, _ := r.Query(Window24h, nil)
			if len(view.Series) != 0 {
				t.Fatalf("damaged snapshot must cold start, got %d series", len(view.Series))
			}
			r.now = clock.now
			r.Record(HistoryLocalKey, LocalVitalsSpec, clock.t, 1)
			if err := r.Save(); err != nil {
				t.Fatal(err)
			}
			if _, err := OpenRingStore(path); err != nil {
				t.Fatalf("next save must replace the damaged file: %v", err)
			}
		})
	}
}

func TestRingLidClosedGapWritesNullBuckets(t *testing.T) {
	r, clock := newTestRing(t, "")
	for i := 0; i < 5; i++ {
		record(r, clock, ringBase.Add(time.Duration(i*6)*time.Second), 20) // strip-only cadence is not a gap
	}
	resume := ringBase.Add(40 * time.Minute)
	record(r, clock, resume, 30)

	fine := query(t, r, Window10m)
	if len(fine.Points) != 1 || fine.Points[0].Value(LocalCPUPct) != 30 {
		t.Fatalf("10m after a 40m lid close = %+v", fine.Points)
	}
	hour := query(t, r, Window1h)
	var nulls, data int
	for _, p := range hour.Points {
		if p.HasData() {
			data++
		} else {
			nulls++
		}
	}
	if nulls != 1 || data != 3 {
		t.Fatalf("1h tier: data=%d nulls=%d, want 3 data buckets and 1 null gap marker: %+v", data, nulls, hour.Points)
	}
	if gap := hour.Points[len(hour.Points)-2]; gap.HasData() || gap.TS != ringBase.Unix()+30 {
		t.Fatalf("gap marker must sit right after the last sample: %+v", gap)
	}
	day := query(t, r, Window24h)
	if len(day.Points) != 3 || day.Points[1].HasData() {
		t.Fatalf("24h tier must break the line with a null bucket: %+v", day.Points)
	}
	recent := r.Recent(HistoryLocalKey, 60)
	if len(recent) != 1 || recent[0].Value(LocalCPUPct) != 30 {
		t.Fatalf("Recent must stop at the lid-close gap instead of joining old data: %+v", recent)
	}
}

func TestRingClockRollback(t *testing.T) {
	r, clock := newTestRing(t, "")
	for i := 0; i <= 50; i++ {
		record(r, clock, ringBase.Add(time.Duration(i*2)*time.Second), float64(i))
	}
	// Sub-step jitter folds into the newest bucket instead of purging.
	record(r, clock, ringBase.Add(99*time.Second), 100)
	clock.t = ringBase.Add(100 * time.Second)
	pts := query(t, r, Window10m).Points
	if len(pts) != 51 || pts[50].Value(LocalCPUPct) != 75 {
		t.Fatalf("jitter: %d points, last=%v", len(pts), pts[len(pts)-1].Value(LocalCPUPct))
	}

	// A real jump back drops the future buckets; the bucket holding the new
	// time keeps its earlier sample and averages in the new one.
	back := ringBase.Add(40 * time.Second)
	record(r, clock, back, 7)
	pts = query(t, r, Window10m).Points
	if len(pts) != 21 || pts[20].TS != back.Unix() || pts[20].Value(LocalCPUPct) != 13.5 {
		t.Fatalf("rollback: %d points, last=%+v", len(pts), pts[len(pts)-1])
	}
	for _, p := range pts {
		if p.TS > back.Unix() {
			t.Fatalf("future bucket %d survived rollback", p.TS)
		}
	}
	record(r, clock, back.Add(2*time.Second), 8)
	if got := query(t, r, Window10m).Points; len(got) != 22 {
		t.Fatalf("writes after rollback continue normally: %d", len(got))
	}
}

func TestRingWindowBoundaries(t *testing.T) {
	cases := []struct {
		window Window
		step   int64
		slots  int
	}{{Window10m, 2, 300}, {Window1h, 15, 240}, {Window24h, 300, 288}}
	for _, tc := range cases {
		t.Run(string(tc.window), func(t *testing.T) {
			r, clock := newTestRing(t, "")
			total := tc.slots + 20
			for i := 0; i < total; i++ {
				record(r, clock, ringBase.Add(time.Duration(int64(i)*tc.step)*time.Second), float64(i))
			}
			view, err := r.Query(tc.window, []string{HistoryLocalKey})
			if err != nil {
				t.Fatal(err)
			}
			pts := view.Series[0].Points
			if len(pts) != tc.slots {
				t.Fatalf("points = %d, want %d", len(pts), tc.slots)
			}
			if view.StepSec != tc.step || view.To != clock.t.Unix() || view.From != view.To-int64(tc.slots-1)*tc.step {
				t.Fatalf("bounds = %+v", view)
			}
			if pts[0].TS != view.From || pts[len(pts)-1].TS != view.To {
				t.Fatalf("first=%d last=%d bounds=[%d,%d]", pts[0].TS, pts[len(pts)-1].TS, view.From, view.To)
			}
			// One more step pushes the oldest bucket out of the window.
			clock.t = clock.t.Add(time.Duration(tc.step) * time.Second)
			if got := len(query(t, r, tc.window).Points); got != tc.slots-1 {
				t.Fatalf("after advancing one step: %d points, want %d", got, tc.slots-1)
			}
		})
	}
	if _, err := ParseWindow("5m"); err == nil {
		t.Fatal("unknown window must be rejected")
	}
	if _, err := NewRingStore().Query("2h", nil); err == nil {
		t.Fatal("Query must reject unknown windows")
	}
}

func TestRingCoarseTierAverages(t *testing.T) {
	r, clock := newTestRing(t, "")
	for i := 0; i < 15; i++ { // 0..28s → first 15s bucket holds 0..14s
		record(r, clock, ringBase.Add(time.Duration(i*2)*time.Second), float64(i))
	}
	hour := query(t, r, Window1h)
	if got := hour.Points[0].Value(LocalCPUPct); got != 3.5 { // mean of 0..7
		t.Fatalf("1h bucket mean = %v", got)
	}
}

func TestRingRecentExtendsIntoCoarseTiersWithoutDuplicates(t *testing.T) {
	r, clock := newTestRing(t, "")
	start := ringBase
	for at := start; !at.After(start.Add(30 * time.Minute)); at = at.Add(10 * time.Second) {
		record(r, clock, at, float64(at.Unix()-start.Unix()))
	}
	recent := r.Recent(HistoryLocalKey, 100)
	if len(recent) != 100 {
		t.Fatalf("recent = %d points, want 100", len(recent))
	}
	for i := 1; i < len(recent); i++ {
		if recent[i].TS <= recent[i-1].TS {
			t.Fatalf("points must be strictly ascending: %d then %d", recent[i-1].TS, recent[i].TS)
		}
	}
	fine := recent[len(recent)-60:]
	if fine[0].TS != start.Unix()+1210 || fine[1].TS-fine[0].TS != 10 {
		t.Fatalf("the newest 60 points come from the 10m tier at 10s cadence: %d, %d", fine[0].TS, fine[1].TS)
	}
	if coarse := recent[len(recent)-61]; coarse.TS%15 != 0 || coarse.TS+15 > fine[0].TS {
		t.Fatalf("older points come from whole 1h buckets before the 10m tier: %d", coarse.TS)
	}
	if last := recent[len(recent)-1]; last.Value(LocalCPUPct) != 1800 {
		t.Fatalf("newest = %+v", last)
	}
}

func TestRingNonFiniteValuesNeverReachJSON(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ring.bin")
	r, clock := newTestRing(t, path)
	record(r, clock, ringBase, 10)
	clock.t = ringBase.Add(2 * time.Second)
	r.Record(HistoryLocalKey, LocalVitalsSpec, clock.t, 1e39, math.Inf(1), math.MaxFloat32, math.MaxFloat32, 1, 1)
	huge := 1e39
	r.AttachCulprits(HistoryLocalKey, clock.t, []Culprit{{ID: "x", DCPUPct: &huge}})
	view, _ := r.Query(Window1h, nil)
	if _, err := json.Marshal(view); err != nil {
		t.Fatalf("query must stay JSON-encodable: %v", err)
	}
	if _, err := json.Marshal(r.Recent(HistoryLocalKey, 60)); err != nil {
		t.Fatalf("recent must stay JSON-encodable: %v", err)
	}
	if err := r.Save(); err != nil {
		t.Fatal(err)
	}

	// A tampered snapshot with a valid CRC but an Inf value is discarded.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	inf := math.Float32bits(float32(math.Inf(1)))
	tampered := false
	for i := ringHeaderLen; i+4 <= len(data)-ringTrailerLen; i++ {
		if math.Float32frombits(binary.LittleEndian.Uint32(data[i:])) == 10 {
			binary.LittleEndian.PutUint32(data[i:], inf)
			tampered = true
			break
		}
	}
	if !tampered {
		t.Fatal("probe value not found in snapshot")
	}
	payload := data[ringHeaderLen : len(data)-ringTrailerLen]
	binary.LittleEndian.PutUint32(data[len(data)-ringTrailerLen:], crc32.ChecksumIEEE(payload))
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := OpenRingStore(path)
	if err == nil {
		t.Fatal("snapshot holding ±Inf must be discarded")
	}
	if all, _ := loaded.Query(Window24h, nil); len(all.Series) != 0 {
		t.Fatalf("discarded snapshot must cold start: %+v", all)
	}
}

func TestRingOversizedSnapshotIsDiscardedWithoutReading(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ring.bin")
	if err := os.WriteFile(path, make([]byte, MaxRingSnapshotBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenRingStore(path); err == nil {
		t.Fatal("oversized snapshot must be discarded")
	}
}

// Fine tiers of hosts must never push out the 24h history of services.
func TestRingSnapshotBudgetKeepsEveryDayTierBeforeFineTiers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ring.bin")
	r, clock := newTestRing(t, path)
	end := ringBase.Add(24 * time.Hour)
	for at := ringBase; !at.After(end); at = at.Add(2 * time.Second) {
		if end.Sub(at) > time.Hour && at.Unix()%300 != 0 {
			continue
		}
		clock.t = at
		r.Record(HistoryLocalKey, LocalVitalsSpec, at, 1, 2, 3, 4, 5, 6)
		for h := 0; h < 11; h++ {
			r.Record(HostHistoryKey(string(rune('A'+h))), HostProbeSpec, at, 1, 2, 3, 4, 5)
		}
		for s := 0; s < 20; s++ {
			r.Record(ServiceHistoryKey("p", string(rune('a'+s))), ServiceMetricSpec, at, 1, 2)
		}
	}
	if err := r.Save(); err != nil {
		t.Fatal(err)
	}
	loaded, err := OpenRingStore(path)
	if err != nil {
		t.Fatal(err)
	}
	loaded.now = clock.now
	day, _ := loaded.Query(Window24h, nil)
	for _, s := range day.Series {
		if len(s.Points) != 288 {
			t.Fatalf("%s kept %d of 288 day buckets", s.Key, len(s.Points))
		}
	}
	if len(day.Series) != 32 {
		t.Fatalf("series = %d", len(day.Series))
	}
	if fine := query(t, loaded, Window10m); len(fine.Points) != 300 {
		t.Fatalf("local vitals keep their 10m tier: %d", len(fine.Points))
	}
}

func TestRingSnapshotStaysUnderSizeCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ring.bin")
	r, clock := newTestRing(t, path)
	cpu, io := 12.0, 4096.0
	end := ringBase.Add(24 * time.Hour)
	// Fill a full day for local vitals and many hosts/services at their finest cadence.
	for at := ringBase; !at.After(end); at = at.Add(2 * time.Second) {
		clock.t = at
		fine := end.Sub(at) <= time.Hour || at.Unix()%300 == 0
		if !fine {
			continue
		}
		r.Record(HistoryLocalKey, LocalVitalsSpec, at, 1, 2, 3, 4, 5, 6)
		r.AttachCulprits(HistoryLocalKey, at, []Culprit{{ID: "a", DCPUPct: &cpu, DIOBps: &io}, {ID: "b", DCPUPct: &cpu}, {ID: "c", DIOBps: &io}})
		for h := 0; h < 30; h++ {
			r.Record(HostHistoryKey(string(rune('A'+h))), HostProbeSpec, at, 1, 2, 3, 4, 5)
		}
		for s := 0; s < 40; s++ {
			r.Record(ServiceHistoryKey("p", string(rune('a'+s))), ServiceMetricSpec, at, 1, 2)
		}
	}
	if err := r.Save(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() >= 256*1024 {
		t.Fatalf("snapshot = %d bytes, must stay under 256KiB", info.Size())
	}
	loaded, err := OpenRingStore(path)
	if err != nil {
		t.Fatal(err)
	}
	loaded.now = clock.now
	day := query(t, loaded, Window24h)
	if len(day.Points) != 288 || len(day.Points[100].Culprits) != 3 {
		t.Fatalf("local 24h must survive the budget: %d points", len(day.Points))
	}
	fine := query(t, loaded, Window10m)
	if len(fine.Points) != 300 {
		t.Fatalf("local (highest priority) keeps its 10m tier: %d", len(fine.Points))
	}
	all, _ := loaded.Query(Window24h, nil)
	if len(all.Series) != 71 {
		t.Fatalf("every series header survives: %d", len(all.Series))
	}
}

func TestRingCulpritsKeepTopThreeAndDropStale(t *testing.T) {
	r, clock := newTestRing(t, "")
	record(r, clock, ringBase, 50)
	v := func(f float64) *float64 { return &f }
	r.AttachCulprits(HistoryLocalKey, ringBase, []Culprit{{ID: "low", DCPUPct: v(1)}, {ID: "mid", DCPUPct: v(5)}})
	r.AttachCulprits(HistoryLocalKey, ringBase, []Culprit{{ID: "top", DCPUPct: v(30)}, {ID: "mid", DCPUPct: v(9)}, {ID: "io", DIOBps: v(1e6)}})
	r.AttachCulprits(HistoryLocalKey, ringBase.Add(10*time.Minute), []Culprit{{ID: "late", DCPUPct: v(99)}})
	got := query(t, r, Window10m).Points[0].Culprits
	if len(got) != 3 || got[0].ID != "top" || got[1].ID != "mid" || *got[1].DCPUPct != 9 || got[2].ID != "low" {
		t.Fatalf("culprits = %+v", got)
	}
}

func TestRingFieldChangeResetsSeries(t *testing.T) {
	r, clock := newTestRing(t, "")
	record(r, clock, ringBase, 1)
	clock.t = ringBase.Add(2 * time.Second)
	r.Record(HistoryLocalKey, SeriesSpec{Fields: []string{"x"}, GapAfter: time.Second}, clock.t, 5)
	got := query(t, r, Window10m)
	if len(got.Fields) != 1 || len(got.Points) != 1 || got.Points[0].Value(0) != 5 {
		t.Fatalf("series = %+v", got)
	}
}
