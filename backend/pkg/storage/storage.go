package storage

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"logsonic/pkg/types"

	"github.com/blevesearch/bleve/v2"
	"github.com/blevesearch/bleve/v2/index/upsidedown/store/goleveldb"
	"github.com/blevesearch/bleve/v2/mapping"
	bolt "go.etcd.io/bbolt"
)

// ErrStorageClosed is returned when an operation is attempted on a closed Storage.
var ErrStorageClosed = errors.New("storage is closed")

// Storage handles log data persistence using Bleve with time-based sharding
type Storage struct {
	baseDir    string
	memoryOnly bool                   // Query cache for TemplateStorage; never creates persistent Bleve files.
	mu         sync.RWMutex           // protects indices map and guards active index handles from Close/Clear/RemoveDay
	indices    map[string]bleve.Index // Map of date -> index
	writerLock *bolt.DB
	closed     bool
}

func (s *Storage) isClosed() bool {
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	return closed
}

// StorageInterface defines the methods implemented by *Storage.
type StorageInterface interface {
	Store(logs []map[string]interface{}, source string) error
	StoreWithIDs(logs []map[string]interface{}, source string) ([]string, error)
	Search(query string, startDate, endDate *time.Time, sources []string) ([]map[string]interface{}, time.Duration, error)
	SearchPage(ctx context.Context, options SearchOptions) (SearchPageResult, error)
	Facets(ctx context.Context, options SearchOptions) (*types.FacetsResponse, error)
	List() ([]string, error)
	SourceStats(date string) ([]SourceDayStats, error)
	LegacySourceShard(date string) bool
	Clear() error
	BaseDir() string
	GetDocCount(date string) (uint64, error)
	DeleteByIds(ids []string) (int, error)
	DeleteBySource(ctx context.Context, source string, dates []string) (rows int, daysTouched []string, err error)
	RemoveDay(date string) error
	IndexDirSize(date string) (int64, error)
	PruneOlderThan(maxAge time.Duration) (int, error)
}

// NewStorage initializes a new Storage instance
func NewStorage(baseDir string) (_ *Storage, err error) {
	// Canonicalize the path to prevent directory traversal via symlinks or
	// relative segments before we create or open anything under it.
	absDir, err := filepath.Abs(baseDir)
	if err != nil {
		return nil, fmt.Errorf("failed to resolve storage path: %w", err)
	}
	baseDir = absDir

	lock, err := openStorageLock(baseDir)
	if err != nil {
		return nil, err
	}

	storage := &Storage{
		baseDir:    baseDir,
		indices:    make(map[string]bleve.Index),
		writerLock: lock,
	}
	defer func() {
		if err != nil {
			_ = storage.Close()
		}
	}()
	if _, statErr := os.Stat(filepath.Join(baseDir, templateDirectory)); statErr == nil {
		return nil, errors.New("storage contains template data; use storage-engine auto/template or a separate directory")
	} else if !os.IsNotExist(statErr) {
		return nil, statErr
	}

	// Attempt to load existing indices
	pattern := filepath.Join(baseDir, "logs-*.bleve")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil, fmt.Errorf("failed to list existing indices: %w", err)
	}

	// Load each existing index
	for _, indexPath := range matches {
		// Extract date from filename
		base := filepath.Base(indexPath)
		date := base[5 : len(base)-6] // Extract date from "logs-2024-01-01.bleve"

		// Open the existing index
		index, err := bleve.Open(indexPath)
		if err != nil {
			continue // Skip this index if it can't be opened
		}

		// Add to indices map
		storage.indices[date] = index
	}

	return storage, nil
}

// Close cleanly shuts down all open Bleve indices. Should be called on
// server shutdown or at the end of tests to prevent goroutine leaks.
func (s *Storage) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true

	var firstErr error
	for date, index := range s.indices {
		if err := index.Close(); err != nil && firstErr == nil {
			firstErr = fmt.Errorf("failed to close index %s: %w", date, err)
		}
		delete(s.indices, date)
	}
	if s.writerLock != nil {
		firstErr = errors.Join(firstErr, s.writerLock.Close())
		s.writerLock = nil
	}
	return firstErr
}

// buildIndexMapping returns the standard Bleve index mapping used for all shards.
func buildIndexMapping() mapping.IndexMapping {
	indexMapping := bleve.NewIndexMapping()
	logMapping := bleve.NewDocumentMapping()

	dateField := bleve.NewDateTimeFieldMapping()
	dateField.Store = true
	// Timestamp postings enable bounded date-range queries and facets. Older
	// shards created with Index=false remain readable through SearchPage's
	// compatibility aggregation path.
	dateField.Index = true
	dateField.IncludeInAll = false
	logMapping.AddFieldMappingsAt("timestamp", dateField)

	textField := bleve.NewTextFieldMapping()
	textField.Store = true
	textField.Analyzer = "standard"
	textField.IncludeTermVectors = false
	textField.IncludeInAll = false
	// Doc values build a columnar copy of every term, used only for sorting
	// and faceting at the Bleve layer. LogSonic sorts results in Go and never
	// facets, so the _raw doc-values payload is dead weight — disable it.
	textField.DocValues = false
	logMapping.AddFieldMappingsAt("_raw", textField)

	// _src is the source name the catalog (pkg/catalog) and the per-source
	// filter key on. It is an identifier, not prose: the standard analyzer
	// would split "app.log.1" into ["app.log", "1"] and lowercase "My App",
	// so a _src facet returned tokens and a _src:app.log filter also matched
	// app.log.1. Keyword analysis stores the whole value as one term, and
	// DocValues lets scorch facet on it (SourceStats). Shards created before
	// this mapping keep the tokenized field; SourceStats detects them through
	// the shard's own mapping and reads stored fields instead.
	srcField := bleve.NewTextFieldMapping()
	srcField.Analyzer = "keyword"
	srcField.Store = true
	srcField.Index = true
	srcField.IncludeInAll = false
	srcField.IncludeTermVectors = false
	srcField.DocValues = true
	logMapping.AddFieldMappingsAt("_src", srcField)

	// _seq is internal ordering metadata (the sort tie-breaker). Persist it
	// so it round-trips for sorting, but keep it out of the field index.
	seqField := bleve.NewNumericFieldMapping()
	seqField.Store = true
	seqField.Index = false
	seqField.IncludeInAll = false
	logMapping.AddFieldMappingsAt("_seq", seqField)

	// The default _all composite re-indexed _raw plus every parsed field,
	// causing several copies of the same content on disk. Search replaces it
	// with an all-fields query at runtime, so disable the stored composite.
	logMapping.AddSubDocumentMapping("_all", bleve.NewDocumentDisabledMapping())
	indexMapping.DefaultField = "_raw"
	indexMapping.DefaultMapping = logMapping
	indexMapping.DefaultAnalyzer = "standard"
	indexMapping.IndexDynamic = true
	indexMapping.StoreDynamic = true
	indexMapping.DocValuesDynamic = false
	return indexMapping
}

// kvConfig is the LevelDB configuration shared by all Bleve shards.
var kvConfig = map[string]interface{}{
	"create_if_missing":         true,
	"error_if_exists":           false,
	"block_size":                32768,
	"write_buffer_size":         16777216,
	"lru_cache_capacity":        33554432,
	"bloom_filter_bits_per_key": 15,
	"compression":               "snappy",
}

// getOrCreateIndex returns the Bleve index for the given date, creating it if
// it does not exist yet.  s.mu is held for the duration of index creation to
// prevent concurrent goroutines from initialising the same shard twice.
func (s *Storage) getOrCreateIndex(date string) (bleve.Index, error) {
	// Fast path: index already open.
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return nil, ErrStorageClosed
	}
	index, exists := s.indices[date]
	s.mu.RUnlock()
	if exists {
		return index, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrStorageClosed
	}

	// Re-check inside write lock (another goroutine may have created it).
	if index, exists = s.indices[date]; exists {
		return index, nil
	}

	indexPath := filepath.Join(s.baseDir, fmt.Sprintf("logs-%s.bleve", date))
	var err error

	if s.memoryOnly {
		index, err = bleve.NewUsing("", buildIndexMapping(), "scorch", bleve.Config.DefaultMemKVStore, nil)
	} else if _, statErr := os.Stat(indexPath); os.IsNotExist(statErr) {
		indexConfig := map[string]interface{}{"store": kvConfig}
		index, err = bleve.NewUsing(indexPath, buildIndexMapping(), "scorch", goleveldb.Name, indexConfig)
	} else {
		index, err = bleve.Open(indexPath)
	}
	if err != nil {
		return nil, fmt.Errorf("failed to initialize index for date %s: %w", date, err)
	}

	s.indices[date] = index
	return index, nil
}

// BuildDocID returns the Bleve document ID used for a row. It is shared by
// StoreWithIDs and live publishing so callers do not duplicate ID semantics.
//
// The seq is zero-padded because the ID is also the sort tie-breaker: _seq
// is stored but not indexed (no doc values), so SearchPage's SortField on
// it falls through to Bleve's final SortDocID, and IDs compare as strings.
// Unpadded, twelve rows at one timestamp came back 1, 10, 11, 12, 2, 3, …
// (found by now-12's O2). Twelve digits keep string order equal to numeric
// order up to 10^12 rows per session; rows written before this change keep
// their old IDs and their old tie order.
func BuildDocID(log map[string]interface{}, source string, fallbackSeq int) string {
	seqID := int64(fallbackSeq)
	if v, ok := log["_seq"].(int64); ok {
		seqID = v
	}
	var unixNano int64
	if ts, ok := log["timestamp"].(time.Time); ok {
		unixNano = ts.UnixNano()
	}
	return fmt.Sprintf("%d-%s-%012d", unixNano, source, seqID)
}

// Store saves the parsed log data to appropriate daily indices.
func (s *Storage) Store(logs []map[string]interface{}, source string) error {
	_, err := s.StoreWithIDs(logs, source)
	return err
}

type datedLog struct {
	index int
	log   map[string]interface{}
}

// commitDateHook, when set, can fail one day before its batch is written.
// Storage tests use it to check a partial multi-day store.
var commitDateHook func(date string) error

func commitDateShardBatch(index bleve.Index, date string, dateLogs []datedLog, source string, docIDs []string) error {
	if commitDateHook != nil {
		if err := commitDateHook(date); err != nil {
			return err
		}
	}
	mapping := index.Mapping()
	batch := index.NewBatch()
	for _, entry := range dateLogs {
		log := entry.log
		logCopy := make(map[string]interface{}, len(log))
		for k, v := range log {
			logCopy[k] = v
			if k == "timestamp" || strings.HasPrefix(k, "_") {
				continue
			}
			str, ok := v.(string)
			if !ok {
				continue
			}
			if intVal, err := strconv.ParseInt(str, 10, 64); err == nil {
				logCopy[k] = intVal
				continue
			}
			if floatVal, err := strconv.ParseFloat(str, 64); err == nil {
				logCopy[k] = floatVal
			}
		}
		// Disambiguate by the session-global `_seq` when present:
		// the batch index resets every ingest chunk, so two lines from
		// different chunks that share a timestamp + source would otherwise
		// produce the same docID and silently overwrite each other. `_seq`
		// is monotonic across the whole session, so it keeps every line a
		// distinct document. Falls back to the original input index for
		// callers (tests) that don't stamp `_seq`.
		docID := BuildDocID(log, source, entry.index)
		docIDs[entry.index] = docID
		doc, err := buildOptimizedDocument(mapping, docID, logCopy)
		if err != nil {
			return fmt.Errorf("failed to index log entry: %w", err)
		}
		if err := batch.IndexAdvanced(doc); err != nil {
			return fmt.Errorf("failed to add log entry to batch: %w", err)
		}
	}
	if err := index.Batch(batch); err != nil {
		return fmt.Errorf("failed to commit batch for date %s: %w", date, err)
	}
	return nil
}

// StoreWithIDs saves parsed log data and returns the generated document IDs in
// the same order as the input rows.
func (s *Storage) StoreWithIDs(logs []map[string]interface{}, source string) ([]string, error) {
	if s.isClosed() {
		return nil, ErrStorageClosed
	}
	docIDs := make([]string, len(logs))
	if len(logs) == 0 {
		return docIDs, nil
	}

	// Group logs by date and validate timestamps before writing any shard.
	logsByDate := make(map[string][]datedLog)
	for i, log := range logs {
		ts, ok := log["timestamp"].(time.Time)
		if !ok {
			return nil, fmt.Errorf("row %d has no time.Time timestamp", i)
		}
		date := ts.Format("2006-01-02")
		logsByDate[date] = append(logsByDate[date], datedLog{index: i, log: log})
	}

	dates := make([]string, 0, len(logsByDate))
	for date := range logsByDate {
		dates = append(dates, date)
	}
	sort.Strings(dates)

	// Ensure all target shards exist before acquiring the read lease so
	// Close/Clear/PruneOlderThan/RemoveDay cannot close a shard mid-Batch.
	for {
		for _, date := range dates {
			if _, err := s.getOrCreateIndex(date); err != nil {
				return nil, fmt.Errorf("failed to get index for date %s: %w", date, err)
			}
		}
		s.mu.RLock()
		if s.closed {
			s.mu.RUnlock()
			return nil, ErrStorageClosed
		}
		allOpen := true
		for _, date := range dates {
			if _, ok := s.indices[date]; !ok {
				allOpen = false
				break
			}
		}
		if allOpen {
			break
		}
		s.mu.RUnlock()
	}
	defer s.mu.RUnlock()

	if len(dates) == 1 {
		date := dates[0]
		if err := commitDateShardBatch(s.indices[date], date, logsByDate[date], source, docIDs); err != nil {
			return nil, err
		}
		return docIDs, nil
	}

	workers := min(len(dates), max(2, runtime.NumCPU()))
	workCh := make(chan string, len(dates))
	for _, date := range dates {
		workCh <- date
	}
	close(workCh)

	// A failed day must not be reported as "nothing stored" while other days
	// of the same call are already indexed. Days not yet started are skipped;
	// a day already inside Batch still commits. The returned IDs name only
	// the rows that landed.
	workCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var wg sync.WaitGroup
	var errMu sync.Mutex
	var firstErr error
	var committed []string
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for date := range workCh {
				if workCtx.Err() != nil {
					return
				}
				if err := commitDateShardBatch(s.indices[date], date, logsByDate[date], source, docIDs); err != nil {
					for _, entry := range logsByDate[date] {
						docIDs[entry.index] = ""
					}
					errMu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					errMu.Unlock()
					cancel()
					return
				}
				errMu.Lock()
				committed = append(committed, date)
				errMu.Unlock()
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		sort.Strings(committed)
		return docIDs, fmt.Errorf("committed days [%s] before failure: %w", strings.Join(committed, ", "), firstErr)
	}
	return docIDs, nil
}

// Clear removes all indices
func (s *Storage) Clear() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrStorageClosed
	}

	// Close all open indices first
	for date, index := range s.indices {
		if err := index.Close(); err != nil {
			return fmt.Errorf("failed to close index for date %s: %w", date, err)
		}
		delete(s.indices, date)
	}

	// Remove all .bleve directories in baseDir
	pattern := filepath.Join(s.baseDir, "logs-*.bleve")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return fmt.Errorf("failed to list indices: %w", err)
	}

	for _, indexPath := range matches {
		if err := os.RemoveAll(indexPath); err != nil {
			return fmt.Errorf("failed to remove index directory %s: %w", indexPath, err)
		}
	}

	return nil
}

// PruneOlderThan deletes every per-day index whose date is older than maxAge,
// returning the number of indices removed. A non-positive maxAge is a no-op
// (retention disabled), so callers can pass the configured window unconditionally.
// Each index dir is named "logs-2006-01-02.bleve"; dates that don't parse are
// skipped rather than treated as expired, so a stray directory is never deleted.
func (s *Storage) PruneOlderThan(maxAge time.Duration) (int, error) {
	if maxAge <= 0 {
		if s.isClosed() {
			return 0, ErrStorageClosed
		}
		return 0, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, ErrStorageClosed
	}

	cutoff := time.Now().Add(-maxAge)
	pattern := filepath.Join(s.baseDir, "logs-*.bleve")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return 0, fmt.Errorf("failed to list indices: %w", err)
	}

	removed := 0
	for _, indexPath := range matches {
		base := filepath.Base(indexPath)
		if len(base) < 12 { // "logs-".."\.bleve" guard
			continue
		}
		date := base[5 : len(base)-6]
		t, err := time.Parse("2006-01-02", date)
		if err != nil {
			continue // not a dated index dir — leave it alone
		}
		if !t.Before(cutoff) {
			continue
		}

		// Close the open handle (if any) before removing the directory.
		if index, ok := s.indices[date]; ok {
			if err := index.Close(); err != nil {
				return removed, fmt.Errorf("failed to close index %s: %w", date, err)
			}
			delete(s.indices, date)
		}
		if err := os.RemoveAll(indexPath); err != nil {
			return removed, fmt.Errorf("failed to remove index directory %s: %w", indexPath, err)
		}
		removed++
	}

	return removed, nil
}

// List returns all available dates that have indices
func (s *Storage) List() ([]string, error) {
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return nil, ErrStorageClosed
	}
	if s.memoryOnly {
		defer s.mu.RUnlock()
		dates := make([]string, 0, len(s.indices))
		for date := range s.indices {
			dates = append(dates, date)
		}
		sort.Strings(dates)
		return dates, nil
	}
	s.mu.RUnlock()

	// Get all .bleve directories in baseDir
	pattern := filepath.Join(s.baseDir, "logs-*.bleve")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil, fmt.Errorf("failed to list indices: %w", err)
	}

	// Extract dates from directory names
	dates := make([]string, 0, len(matches))
	for _, match := range matches {
		base := filepath.Base(match)
		// Extract date from "logs-2006-01-02.bleve"
		if date := base[5 : len(base)-6]; len(date) == 10 {
			dates = append(dates, date)
		}
	}

	return dates, nil
}

// IndexDirSize is the on-disk size of one day-index directory (the sum of
// its files), for the per-day table on GET /storage. A missing day is 0.
func (s *Storage) IndexDirSize(date string) (int64, error) {
	if s.isClosed() {
		return 0, ErrStorageClosed
	}
	var total int64
	root := filepath.Join(s.baseDir, "logs-"+date+".bleve")
	err := filepath.Walk(root, func(_ string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			if os.IsNotExist(walkErr) {
				return nil
			}
			return walkErr
		}
		if !info.IsDir() {
			total += info.Size()
		}
		return nil
	})
	return total, err
}

// BaseDir returns the base directory for storage
func (s *Storage) BaseDir() string {
	return s.baseDir
}

// GetDocCount returns the number of documents in the index for a specific date
func (s *Storage) GetDocCount(date string) (uint64, error) {
	if _, err := s.getOrCreateIndex(date); err != nil {
		return 0, fmt.Errorf("failed to get index for date %s: %w", date, err)
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return 0, ErrStorageClosed
	}
	index, ok := s.indices[date]
	if !ok {
		return 0, nil
	}
	return index.DocCount()
}

// DeleteByIds removes logs with matching document IDs from storage
func (s *Storage) DeleteByIds(ids []string) (int, error) {
	if s.isClosed() {
		return 0, ErrStorageClosed
	}
	if len(ids) == 0 {
		return 0, nil
	}

	// Track how many logs were deleted
	deletedCount := 0

	// Convert ids array to a map for faster lookups
	idMap := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		idMap[id] = struct{}{}
	}
	if len(idMap) == 0 {
		return 0, nil
	}

	// Get all available dates
	dates, err := s.List()
	if err != nil {
		return 0, fmt.Errorf("failed to list available dates: %w", err)
	}

	// For each date index, check for matching document IDs
	for _, date := range dates {
		if _, err := s.getOrCreateIndex(date); err != nil {
			return deletedCount, fmt.Errorf("failed to get index for date %s: %w", date, err)
		}
		batchDeletes, batchErr := func() (int, error) {
			s.mu.RLock()
			defer s.mu.RUnlock()
			if s.closed {
				return 0, ErrStorageClosed
			}
			index, ok := s.indices[date]
			if !ok {
				return 0, nil
			}
			batch := index.NewBatch()
			count := 0
			for id := range idMap {
				doc, err := index.Document(id)
				if err != nil {
					return 0, fmt.Errorf("failed to read document %s from index %s: %w", id, date, err)
				}
				if doc == nil {
					continue
				}
				batch.Delete(id)
				count++
			}
			if batch.Size() > 0 {
				if err := index.Batch(batch); err != nil {
					return 0, fmt.Errorf("error deleting documents from index %s: %w", date, err)
				}
				return count, nil
			}
			return 0, nil
		}()
		if batchErr != nil {
			return deletedCount, batchErr
		}
		deletedCount += batchDeletes
	}

	return deletedCount, nil
}
