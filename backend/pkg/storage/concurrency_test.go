package storage

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestStorageRejectsOperationsAfterClose(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "closed-storage")
	s, err := NewStorage(dir)
	if err != nil {
		t.Fatalf("NewStorage: %v", err)
	}
	day := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	if err := s.Store(makeLogs([]time.Time{day}, "app.log"), "app.log"); err != nil {
		t.Fatalf("Store before close: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Second Close is idempotent.
	if err := s.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	newDay := time.Date(2026, 10, 2, 12, 0, 0, 0, time.UTC)
	if _, err := s.StoreWithIDs(makeLogs([]time.Time{newDay}, "app.log"), "app.log"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("StoreWithIDs after Close = %v, want ErrStorageClosed", err)
	}
	if err := s.Store(nil, "app.log"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("empty Store after Close = %v, want ErrStorageClosed", err)
	}
	// Ensure no new shard directory was resurrected on disk after Close.
	matches, _ := filepath.Glob(filepath.Join(dir, "logs-2026-10-02.bleve"))
	if len(matches) != 0 {
		t.Fatalf("closed storage created shard on disk: %v", matches)
	}

	ctx := context.Background()
	opts := SearchOptions{StartDate: day.Add(-time.Hour), EndDate: day.Add(time.Hour), Limit: 10, SortBy: "timestamp", SortOrder: "desc"}
	if _, err := s.SearchPage(ctx, opts); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("SearchPage after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.ScanRows(ctx, opts, 100, func(map[string]interface{}) {}); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("ScanRows after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.Facets(ctx, opts); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Facets after Close = %v, want ErrStorageClosed", err)
	}
	if _, _, err := s.Search("", nil, nil, nil); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Search after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.List(); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("List after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.SourceStats("2026-10-01"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("SourceStats after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.GetDocCount("2026-10-01"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("GetDocCount after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.DeleteByIds([]string{"x"}); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("DeleteByIds after Close = %v, want ErrStorageClosed", err)
	}
	if _, _, err := s.DeleteBySource(ctx, "app.log", []string{"2026-10-01"}); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("DeleteBySource after Close = %v, want ErrStorageClosed", err)
	}
	if err := s.RemoveDay("2026-10-01"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("RemoveDay after Close = %v, want ErrStorageClosed", err)
	}
	if _, err := s.PruneOlderThan(24 * time.Hour); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("PruneOlderThan after Close = %v, want ErrStorageClosed", err)
	}
	if err := s.Clear(); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Clear after Close = %v, want ErrStorageClosed", err)
	}
}

func TestStorageRejectsInvalidTimestampWithoutPanic(t *testing.T) {
	s, _ := setupTestStorage(t)
	badRows := []map[string]interface{}{
		{"timestamp": "2026-10-01T00:00:00Z", "_raw": "not time.Time", "_src": "bad.log"},
	}
	if _, err := s.StoreWithIDs(badRows, "bad.log"); err == nil {
		t.Fatal("expected error when timestamp is not time.Time")
	}
	if id := BuildDocID(badRows[0], "bad.log", 7); id == "" {
		t.Fatal("BuildDocID returned empty string")
	}
	dates, err := s.List()
	if err != nil || len(dates) != 0 {
		t.Fatalf("expected 0 shards after failed StoreWithIDs, got %v (err=%v)", dates, err)
	}
}

func TestStorageMultiDayParallelStoreAndSubSecondScan(t *testing.T) {
	s, _ := setupTestStorage(t)
	base := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	const days = 12
	const perDay = 1100 // > 2 * scanSliceRows in total so multi-slice + shard bounds run
	total := days * perDay
	rows := make([]map[string]interface{}, 0, total)
	for i := 0; i < total; i++ {
		d := i % days
		within := i / days
		// Place rows at sub-second boundaries including .999999999s at end of day.
		ts := base.AddDate(0, 0, d).Add(time.Duration(within)*time.Second + 999_999_999*time.Nanosecond)
		rows = append(rows, map[string]interface{}{
			"timestamp": ts,
			"_raw":      fmt.Sprintf("msg %d", i),
			"_src":      "multi.log",
			"_seq":      int64(i),
			"message":   fmt.Sprintf("msg %d", i),
			"status":    "500",
		})
	}

	ids, err := s.StoreWithIDs(rows, "multi.log")
	if err != nil {
		t.Fatalf("StoreWithIDs: %v", err)
	}
	if len(ids) != total {
		t.Fatalf("len(ids)=%d, want %d", len(ids), total)
	}
	for i := range rows {
		if ids[i] != BuildDocID(rows[i], "multi.log", i) {
			t.Fatalf("ids[%d]=%q, want %q", i, ids[i], BuildDocID(rows[i], "multi.log", i))
		}
	}

	seen := make(map[string]struct{}, total)
	res, err := s.ScanRows(context.Background(), SearchOptions{
		Query:     "status:500",
		StartDate: base.Add(-time.Hour),
		EndDate:   base.AddDate(0, 0, days+1),
		SortBy:    "timestamp",
		SortOrder: "desc",
	}, total+100, func(row map[string]interface{}) {
		id, _ := row["_id"].(string)
		seen[id] = struct{}{}
	})
	if err != nil {
		t.Fatalf("ScanRows: %v", err)
	}
	if res.Rows != total || len(seen) != total || res.Truncated {
		t.Fatalf("ScanRows = %+v, distinct=%d; want %d exact rows", res, len(seen), total)
	}
}

func TestStoragePartialMultiDayStoreReportsCommittedDays(t *testing.T) {
	s, _ := setupTestStorage(t)
	dayA := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	dayB := time.Date(2026, 10, 2, 12, 0, 0, 0, time.UTC)
	failDate := dayB.Format("2006-01-02")
	commitDateHook = func(date string) error {
		if date == failDate {
			return errors.New("injected batch failure")
		}
		return nil
	}
	t.Cleanup(func() { commitDateHook = nil })

	rows := makeLogs([]time.Time{dayA, dayB}, "partial.log")
	ids, err := s.StoreWithIDs(rows, "partial.log")
	if err == nil || !strings.Contains(err.Error(), "committed days") || !strings.Contains(err.Error(), dayA.Format("2006-01-02")) {
		t.Fatalf("StoreWithIDs err = %v, want a partial-commit error naming %s", err, dayA.Format("2006-01-02"))
	}
	if ids == nil || len(ids) != 2 || ids[0] == "" || ids[1] != "" {
		t.Fatalf("ids = %#v, want the first day kept and the failed day empty", ids)
	}
	got, _, searchErr := s.Search("", &dayA, &dayB, []string{"partial.log"})
	if searchErr != nil {
		t.Fatal(searchErr)
	}
	if len(got) != 1 {
		t.Fatalf("indexed rows = %d, want only the committed day", len(got))
	}
}

func TestStorageConcurrentReadWritePruneRemoveCloseNoLeak(t *testing.T) {
	runtime.GC()
	time.Sleep(30 * time.Millisecond)
	baseGoroutines := runtime.NumGoroutine()

	dir := filepath.Join(t.TempDir(), "race-storage")
	s, err := NewStorage(dir)
	if err != nil {
		t.Fatalf("NewStorage: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	base := time.Date(2026, 10, 1, 10, 0, 0, 0, time.UTC)

	// Writers across multiple days
	for w := 0; w < 4; w++ {
		w := w
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				if ctx.Err() != nil {
					return
				}
				batch := make([]map[string]interface{}, 0, 25)
				for j := 0; j < 25; j++ {
					ts := base.AddDate(0, 0, (w+i+j)%5).Add(time.Duration(i*25+j) * time.Millisecond)
					batch = append(batch, map[string]interface{}{
						"timestamp": ts,
						"_raw":      fmt.Sprintf("w=%d i=%d j=%d error", w, i, j),
						"_src":      fmt.Sprintf("src-%d.log", w%2),
						"_seq":      int64(w*10000 + i*100 + j),
						"level":     "ERROR",
					})
				}
				_, _ = s.StoreWithIDs(batch, fmt.Sprintf("src-%d.log", w%2))
			}
		}()
	}

	// Readers (SearchPage, ScanRows, Facets, SourceStats)
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			opts := SearchOptions{
				Query:     "level:ERROR",
				StartDate: base.Add(-24 * time.Hour),
				EndDate:   base.AddDate(0, 0, 7),
				Limit:     20,
				SortBy:    "timestamp",
				SortOrder: "desc",
			}
			for i := 0; i < 30; i++ {
				if ctx.Err() != nil {
					return
				}
				_, _ = s.SearchPage(ctx, opts)
				_, _ = s.Facets(ctx, opts)
				_, _ = s.ScanRows(ctx, opts, 200, func(map[string]interface{}) {})
				_, _ = s.SourceStats(base.AddDate(0, 0, i%5).Format("2006-01-02"))
			}
		}()
	}

	// Destructive mutators (RemoveDay, DeleteBySource, PruneOlderThan)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 10; i++ {
			time.Sleep(15 * time.Millisecond)
			_, _, _ = s.DeleteBySource(ctx, "src-1.log", []string{"2026-10-02"})
			_ = s.RemoveDay("2026-10-05")
			_, _ = s.PruneOlderThan(36500 * 24 * time.Hour)
		}
	}()

	time.Sleep(180 * time.Millisecond)
	cancel()
	if err := s.Close(); err != nil {
		t.Fatalf("Close during concurrent ops: %v", err)
	}
	wg.Wait()

	// Allow Scorch/LevelDB background workers to exit after Close.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+4 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("goroutines did not return near baseline: before=%d after=%d", baseGoroutines, runtime.NumGoroutine())
}
