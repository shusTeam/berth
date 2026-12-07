package strip

import (
	"image"
	"sync"
	"testing"

	"berth/internal/monitor"
)

func sampleCardModel() CardModel {
	tiles := []CardTile{
		{Key: "cpu", Label: "CPU", Value: "23%", Level: monitor.LevelOK, Ratio: 0.23},
		{Key: "gpu", Label: "GPU", Value: "34%", Level: monitor.LevelOK, Ratio: 0.34},
		{Key: "memory", Label: "内存", Value: "58%", Level: monitor.LevelOK, Ratio: 0.58},
		{Key: "sensors", Label: "温度", Value: "38°C", Level: monitor.LevelOK, Ratio: 0.38, Highlighted: true},
		{Key: "fan", Label: "风扇", Value: "未知", Level: monitor.LevelUnknown, Ratio: -1},
		{Key: "network", Label: "网络", Value: "↓20K ↑28K", Level: monitor.LevelOK, Ratio: -1, SparkKind: "net"},
		{Key: "disk", Label: "磁盘吞吐", Value: "2.1M/s", Level: monitor.LevelOK, Ratio: -1, SparkKind: "disk"},
		{Key: "ssd", Label: "系统盘", Value: "262 GB", Level: monitor.LevelOK, Ratio: 0.42},
		{Key: "services", Label: "服务", Value: "1 运行中", Level: monitor.LevelOK, Ratio: -1},
		{Key: "wild", Label: "未登记", Value: "15 个进程", Level: monitor.LevelWarn, Ratio: -1},
		{Key: "task", Label: "后台任务", Value: "空闲", Level: monitor.LevelDim, Ratio: -1},
		{Key: "agent", Label: "待确认", Value: "0 项", Level: monitor.LevelDim, Ratio: -1},
	}
	return CardModel{
		Title:     "需要留意",
		Summary:   "MEM 58% 38°C SSD 262G 非常长的设备监视副摘要文本测试截断效果",
		Level:     monitor.LevelWarn,
		Tiles:     tiles,
		NetSpark:  []float64{1024, 4096, 8192, 2048, 16384, 5120},
		DiskSpark: []float64{1024, 20480, 102400, 4096},
		TaskRows: []CardTaskRow{
			{Tone: monitor.LevelWarn, Text: "15 个未登记开发进程", ActionLabel: "归属", ActionTarget: "machine:gate"},
		},
		DevSectionTitle:       "活跃服务与开发端口",
		DevHeaderActionLabel:  "全部项目",
		DevHeaderActionTarget: "projects",
		DevRows: []CardDevRow{
			{Kind: "managed", Tone: monitor.LevelOK, Title: "berth · web", Port: 5173, WebPort: true, ProjectID: "berth", ServiceName: "web"},
			{Kind: "unregistered", Tone: monitor.LevelWarn, Title: "main.mjs · agy-powertools-very-long-name", Port: 2796, WebPort: true, ActionTarget: "machine:gate"},
			{Kind: "unregistered", Tone: monitor.LevelInfo, Title: "eslint.js apps packages · Xingtong", ActionTarget: "machine:gate"},
		},
	}
}

func TestCardHitsDoNotOverlapAndStayInBounds(t *testing.T) {
	for _, theme := range []Theme{Dark, Light} {
		for _, scale := range []float64{1.0, 1.5} {
			model := sampleCardModel()
			img, rects, targets := Card(model, 2, Options{Theme: theme, Scale: scale})
			if img.Bounds().Dx() <= 0 || img.Bounds().Dy() <= 0 {
				t.Fatalf("invalid card bounds: %v", img.Bounds())
			}
			if len(rects) != len(targets) || len(rects) < 17 {
				t.Fatalf("expected >=17 hit targets matching rects, got %d rects / %d targets", len(rects), len(targets))
			}
			for i, r := range rects {
				if r.Empty() || !r.In(img.Bounds()) {
					t.Fatalf("hit rect %d %v outside canvas %v", i, r, img.Bounds())
				}
				for j := i + 1; j < len(rects); j++ {
					if r.Overlaps(rects[j]) {
						t.Fatalf("hit rects %d (%v) and %d (%v) overlap", i, r, j, rects[j])
					}
				}
			}
		}
	}
}

func TestCardEmptyAndLoadModesAndConcurrentRender(t *testing.T) {
	empty := CardModel{
		Title:     "一切正常",
		Summary:   "CPU 4% · MEM 42%",
		Level:     monitor.LevelOK,
		Tiles:     sampleCardModel().Tiles,
		EmptyText: "当前安静 · 无活跃开发服务",
	}
	load := empty
	load.DevSectionTitle = "当前活跃负载"
	load.DevHeaderActionLabel = "进程"
	load.DevHeaderActionTarget = "machine:processes"
	load.DevRows = []CardDevRow{
		{Kind: "load", Title: "node · berth", Meta: "12.4%  320 MB", ActionTarget: "machine:processes"},
	}

	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for range 15 {
				img1, _, _ := Card(empty, -1, Options{Theme: Dark, Scale: 1})
				img2, _, _ := Card(load, 0, Options{Theme: Light, Scale: 1.25})
				if img1.Bounds().Dy() <= 0 || img2.Bounds().Dy() <= 0 {
					t.Error("empty card dimensions")
				}
			}
		})
	}
	wg.Wait()
}

func TestCardStopTargetCarriesServiceIdentity(t *testing.T) {
	_, _, targets := Card(sampleCardModel(), -1, Options{Theme: Dark, Scale: 1})
	var foundStop bool
	for _, tg := range targets {
		if tg.Kind == CardActionStopService && tg.ProjectID == "berth" && tg.Service == "web" {
			foundStop = true
		}
	}
	if !foundStop {
		t.Fatalf("expected CardActionStopService target for berth/web, got %+v", targets)
	}
}

var _ = image.Rect
