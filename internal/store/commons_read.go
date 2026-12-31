package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

const (
	commonsDefaultLimit     = 50
	commonsMaxLimit         = 200
	commonsPreviewRunes     = 300
	commonsNoRowIDMaxRunes  = 16000
	commonsRowDetailMaxByte = 256 * 1024 // 256 KB per field on single-row detail fetch
)

// CommonsColumn describes a column of a table or view in the shared SQLite workspace.
type CommonsColumn struct {
	Name         string `json:"name"`
	Type         string `json:"type"`
	NotNull      bool   `json:"notNull"`
	PK           bool   `json:"pk"`
	DefaultValue string `json:"defaultValue,omitempty"`
}

// CommonsTableSummary describes a user-created table or view in the shared workspace.
type CommonsTableSummary struct {
	Name     string          `json:"name"`
	Type     string          `json:"type"` // "table" | "view"
	RowCount int64           `json:"rowCount"`
	Columns  []CommonsColumn `json:"columns"`
	DDL      string          `json:"ddl"`
	HasRowID bool            `json:"hasRowId"`
	Error    string          `json:"error,omitempty"`
}

// CommonsOverview summarizes the read-only state of the shared SQLite workspace.
type CommonsOverview struct {
	Exists    bool                  `json:"exists"`
	Path      string                `json:"path"`
	SizeBytes int64                 `json:"sizeBytes"`
	UpdatedAt string                `json:"updatedAt,omitempty"`
	Tables    []CommonsTableSummary `json:"tables"`
}

// CommonsCell holds a single typed cell value from a shared workspace query.
type CommonsCell struct {
	Value     any  `json:"value"`
	IsBlob    bool `json:"isBlob,omitempty"`
	BlobBytes int  `json:"blobBytes,omitempty"`
	Truncated bool `json:"truncated,omitempty"`
	CharCount int  `json:"charCount,omitempty"`
}

// CommonsRow represents one row returned by a table listing or single-row detail read.
type CommonsRow struct {
	RowKey string        `json:"rowKey"`
	Cells  []CommonsCell `json:"cells"`
}

// CommonsRowsOptions configures structured read-only browsing of a single table or view.
type CommonsRowsOptions struct {
	Query   string
	SortCol string
	SortDir string // "asc" | "desc"
	Limit   int
	Offset  int
}

// CommonsRowsPage is a paginated, read-only slice of rows from a table or view.
type CommonsRowsPage struct {
	Table     string          `json:"table"`
	Type      string          `json:"type"`
	HasRowID  bool            `json:"hasRowId"`
	Columns   []CommonsColumn `json:"columns"`
	Rows      []CommonsRow    `json:"rows"`
	TotalRows int64           `json:"totalRows"`
	TableRows int64           `json:"tableRows"`
	Limit     int             `json:"limit"`
	Offset    int             `json:"offset"`
}

// CommonsRowDetail holds the full, untruncated values for one row identified by rowid.
type CommonsRowDetail struct {
	Table   string          `json:"table"`
	RowKey  string          `json:"rowKey"`
	Columns []CommonsColumn `json:"columns"`
	Cells   []CommonsCell   `json:"cells"`
}

// CommonsFilePath returns the absolute directory and workspace.db path for the given dataPath.
func CommonsFilePath(dataPath string) (dir, path string, err error) {
	return commonsPaths(dataPath)
}

func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

func escapeLikePattern(q string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(q) + "%"
}

func openCommonsReadOnly(dataPath string) (*sql.DB, string, os.FileInfo, error) {
	if strings.TrimSpace(dataPath) == "" {
		return nil, "", nil, nil
	}
	_, path, err := commonsPaths(dataPath)
	if err != nil {
		return nil, "", nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, path, nil, nil
		}
		return nil, path, nil, err
	}
	if err = ensureDistinctCommons(dataPath, path); err != nil {
		return nil, path, info, err
	}
	if info.Size() == 0 {
		return nil, path, info, nil
	}

	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(path), 1500)
	if err != nil {
		return nil, path, info, err
	}
	return db, path, info, nil
}

func commonsDiskStats(path string, mainInfo os.FileInfo) (sizeBytes int64, modTime time.Time) {
	if mainInfo != nil {
		sizeBytes = mainInfo.Size()
		modTime = mainInfo.ModTime()
	}
	if walInfo, err := os.Stat(path + "-wal"); err == nil {
		sizeBytes += walInfo.Size()
		if walInfo.ModTime().After(modTime) {
			modTime = walInfo.ModTime()
		}
	}
	return sizeBytes, modTime
}

func readCommonsColumns(ctx context.Context, db *sql.DB, tableName string) ([]CommonsColumn, error) {
	rows, err := db.QueryContext(ctx, "PRAGMA table_info("+quoteIdent(tableName)+")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	cols := []CommonsColumn{}
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols = append(cols, CommonsColumn{
			Name:         name,
			Type:         strings.TrimSpace(colType),
			NotNull:      notNull != 0,
			PK:           pk != 0,
			DefaultValue: dflt.String,
		})
	}
	return cols, rows.Err()
}

func tableHasRowID(ctx context.Context, db *sql.DB, tableName, objType string) bool {
	if objType != "table" {
		return false
	}
	rows, err := db.QueryContext(ctx, "SELECT _rowid_ FROM "+quoteIdent(tableName)+" LIMIT 0")
	if err != nil {
		return false
	}
	_ = rows.Close()
	return true
}

func lookupCommonsObject(ctx context.Context, db *sql.DB, name string) (objType, ddl string, ok bool, err error) {
	err = db.QueryRowContext(ctx, `
		SELECT type, COALESCE(sql, '') FROM sqlite_schema
		WHERE type IN ('table', 'view')
		  AND name = ?
		  AND name NOT LIKE 'sqlite_%'
		LIMIT 1`, name).Scan(&objType, &ddl)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return objType, strings.TrimSpace(ddl), true, nil
}

// ReadCommonsOverview inspects the shared SQLite workspace in strictly read-only mode
// without creating the database or modifying any files.
func ReadCommonsOverview(ctx context.Context, dataPath string) (*CommonsOverview, error) {
	db, path, info, err := openCommonsReadOnly(dataPath)
	if err != nil {
		return nil, err
	}
	out := &CommonsOverview{
		Exists: false,
		Path:   path,
		Tables: []CommonsTableSummary{},
	}
	if db == nil {
		return out, nil
	}
	defer db.Close()

	sizeBytes, modTime := commonsDiskStats(path, info)
	out.Exists = true
	out.SizeBytes = sizeBytes
	if !modTime.IsZero() {
		out.UpdatedAt = modTime.UTC().Format(time.RFC3339)
	}

	rows, err := db.QueryContext(ctx, `
		SELECT name, type, COALESCE(sql, '')
		FROM sqlite_schema
		WHERE type IN ('table', 'view')
		  AND name NOT LIKE 'sqlite_%'
		ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`)
	if err != nil {
		return nil, err
	}
	type rawObj struct {
		name, typ, ddl string
	}
	var objs []rawObj
	for rows.Next() {
		var o rawObj
		if err := rows.Scan(&o.name, &o.typ, &o.ddl); err != nil {
			_ = rows.Close()
			return nil, err
		}
		objs = append(objs, o)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	for _, o := range objs {
		summary := CommonsTableSummary{
			Name:    o.name,
			Type:    o.typ,
			DDL:     strings.TrimSpace(o.ddl),
			Columns: []CommonsColumn{},
		}
		cols, colErr := readCommonsColumns(ctx, db, o.name)
		if colErr != nil {
			summary.RowCount = -1
			summary.Error = colErr.Error()
			out.Tables = append(out.Tables, summary)
			continue
		}
		summary.Columns = cols
		summary.HasRowID = tableHasRowID(ctx, db, o.name, o.typ)

		var count int64
		// perf:allow per-table COUNT(*) over dynamic user-created commons tables
		if countErr := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+quoteIdent(o.name)).Scan(&count); countErr != nil {
			summary.RowCount = -1
			summary.Error = countErr.Error()
		} else {
			summary.RowCount = count
		}
		out.Tables = append(out.Tables, summary)
	}

	return out, nil
}

func convertRawCell(raw any, maxRunes int) CommonsCell {
	switch v := raw.(type) {
	case nil:
		return CommonsCell{Value: nil}
	case []byte:
		return CommonsCell{
			Value:     nil,
			IsBlob:    true,
			BlobBytes: len(v),
		}
	case string:
		if maxRunes > 0 {
			runeCount := utf8.RuneCountInString(v)
			if runeCount > maxRunes {
				runes := []rune(v)
				return CommonsCell{
					Value:     string(runes[:maxRunes]),
					Truncated: true,
					CharCount: runeCount,
				}
			}
		}
		return CommonsCell{Value: v}
	case int64, float64, bool:
		return CommonsCell{Value: v}
	case time.Time:
		return CommonsCell{Value: v.UTC().Format(time.RFC3339)}
	default:
		s := fmt.Sprint(v)
		if maxRunes > 0 {
			runeCount := utf8.RuneCountInString(s)
			if runeCount > maxRunes {
				runes := []rune(s)
				return CommonsCell{
					Value:     string(runes[:maxRunes]),
					Truncated: true,
					CharCount: runeCount,
				}
			}
		}
		return CommonsCell{Value: s}
	}
}

func convertDetailCell(raw any) CommonsCell {
	switch v := raw.(type) {
	case nil:
		return CommonsCell{Value: nil}
	case []byte:
		return CommonsCell{
			Value:     nil,
			IsBlob:    true,
			BlobBytes: len(v),
		}
	case string:
		if len(v) > commonsRowDetailMaxByte {
			// Truncate safely on UTF-8 boundary.
			cut := v[:commonsRowDetailMaxByte]
			for len(cut) > 0 && !utf8.ValidString(cut) {
				cut = cut[:len(cut)-1]
			}
			return CommonsCell{
				Value:     cut,
				Truncated: true,
				CharCount: utf8.RuneCountInString(v),
			}
		}
		return CommonsCell{Value: v}
	default:
		return convertRawCell(raw, 0)
	}
}

// ReadCommonsTableRows reads a paginated, optionally filtered and sorted slice of rows
// from a whitelisted table or view in strictly read-only mode.
func ReadCommonsTableRows(ctx context.Context, dataPath, tableName string, opts CommonsRowsOptions) (*CommonsRowsPage, error) {
	tableName = strings.TrimSpace(tableName)
	if tableName == "" {
		return nil, ErrNotFound
	}
	db, _, _, err := openCommonsReadOnly(dataPath)
	if err != nil {
		return nil, err
	}
	if db == nil {
		return nil, ErrNotFound
	}
	defer db.Close()

	objType, _, ok, err := lookupCommonsObject(ctx, db, tableName)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrNotFound
	}
	cols, err := readCommonsColumns(ctx, db, tableName)
	if err != nil {
		return nil, err
	}
	hasRowID := tableHasRowID(ctx, db, tableName, objType)
	limit, offset := normalizeCommonsPaging(opts)

	whereClause, args := buildCommonsSearchClause(cols, opts.Query)
	qt := quoteIdent(tableName)
	tableRows, totalRows, err := countCommonsTableRows(ctx, db, qt, whereClause, args)
	if err != nil {
		return nil, err
	}

	selectParts := buildCommonsSelectParts(cols, hasRowID)
	if len(selectParts) == 0 {
		return &CommonsRowsPage{
			Table: tableName, Type: objType, HasRowID: hasRowID, Columns: cols,
			Rows: []CommonsRow{}, TotalRows: totalRows, TableRows: tableRows, Limit: limit, Offset: offset,
		}, nil
	}

	orderClause := buildCommonsOrderClause(cols, hasRowID, opts.SortCol, opts.SortDir)
	querySQL := "SELECT " + strings.Join(selectParts, ", ") + " FROM " + qt + whereClause + orderClause + " LIMIT ? OFFSET ?"
	queryArgs := append(append([]any{}, args...), limit, offset)
	outRows, err := scanCommonsTableRows(ctx, db, querySQL, queryArgs, len(cols), hasRowID, offset)
	if err != nil {
		return nil, err
	}

	return &CommonsRowsPage{
		Table:     tableName,
		Type:      objType,
		HasRowID:  hasRowID,
		Columns:   cols,
		Rows:      outRows,
		TotalRows: totalRows,
		TableRows: tableRows,
		Limit:     limit,
		Offset:    offset,
	}, nil
}

func normalizeCommonsPaging(opts CommonsRowsOptions) (int, int) {
	limit := opts.Limit
	if limit <= 0 {
		limit = commonsDefaultLimit
	}
	if limit > commonsMaxLimit {
		limit = commonsMaxLimit
	}
	offset := opts.Offset
	if offset < 0 {
		offset = 0
	}
	return limit, offset
}

func buildCommonsSearchClause(cols []CommonsColumn, query string) (string, []any) {
	q := strings.TrimSpace(query)
	if q == "" || len(cols) == 0 {
		return "", nil
	}
	pat, expr := escapeLikePattern(q), "CAST(%s AS TEXT)"
	if fn := sqliteutil.LowerFunc(q); fn != "lower" {
		pat, expr = escapeLikePattern(strings.ToLower(q)), fn+"(CAST(%s AS TEXT))"
	}
	parts := make([]string, 0, len(cols))
	args := make([]any, 0, len(cols))
	for _, c := range cols {
		qc := quoteIdent(c.Name)
		parts = append(parts, fmt.Sprintf("(typeof(%s) != 'blob' AND "+expr+" LIKE ? ESCAPE '\\')", qc, qc))
		args = append(args, pat)
	}
	return " WHERE " + strings.Join(parts, " OR "), args
}

func countCommonsTableRows(ctx context.Context, db *sql.DB, quotedTable, whereClause string, args []any) (int64, int64, error) {
	var tableRows int64
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+quotedTable).Scan(&tableRows); err != nil {
		return 0, 0, err
	}
	totalRows := tableRows
	if whereClause != "" {
		if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+quotedTable+whereClause, args...).Scan(&totalRows); err != nil {
			return 0, 0, err
		}
	}
	return tableRows, totalRows, nil
}

func buildCommonsSelectParts(cols []CommonsColumn, hasRowID bool) []string {
	selectParts := make([]string, 0, len(cols)+1)
	if hasRowID {
		selectParts = append(selectParts, "_rowid_")
	}
	for _, c := range cols {
		selectParts = append(selectParts, quoteIdent(c.Name))
	}
	return selectParts
}

func buildCommonsOrderClause(cols []CommonsColumn, hasRowID bool, sortCol, sortDir string) string {
	colSet := make(map[string]struct{}, len(cols))
	for _, c := range cols {
		colSet[c.Name] = struct{}{}
	}
	if sc := strings.TrimSpace(sortCol); sc != "" {
		if _, valid := colSet[sc]; valid {
			dir := "ASC"
			if strings.EqualFold(strings.TrimSpace(sortDir), "desc") {
				dir = "DESC"
			}
			order := " ORDER BY " + quoteIdent(sc) + " " + dir
			if hasRowID {
				order += ", _rowid_ " + dir
			}
			return order
		}
		return ""
	}
	if hasRowID {
		return " ORDER BY _rowid_ ASC"
	}
	return ""
}

func scanCommonsTableRows(ctx context.Context, db *sql.DB, querySQL string, queryArgs []any, colCount int, hasRowID bool, offset int) ([]CommonsRow, error) {
	sqlRows, err := db.QueryContext(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, err
	}
	defer sqlRows.Close()

	previewCap := commonsPreviewRunes
	if !hasRowID {
		previewCap = commonsNoRowIDMaxRunes
	}
	scanCount := colCount
	if hasRowID {
		scanCount++
	}
	outRows := []CommonsRow{}
	for rowIdx := 0; sqlRows.Next(); rowIdx++ {
		vals := make([]any, scanCount)
		dest := make([]any, scanCount)
		for i := range vals {
			dest[i] = &vals[i]
		}
		if err := sqlRows.Scan(dest...); err != nil {
			return nil, err
		}
		rowKey := fmt.Sprintf("offset:%d", offset+rowIdx)
		start := 0
		if hasRowID {
			rowKey = ""
			if id, ok := vals[0].(int64); ok {
				rowKey = strconv.FormatInt(id, 10)
			} else if vals[0] != nil {
				rowKey = fmt.Sprint(vals[0])
			}
			start = 1
		}
		cells := make([]CommonsCell, colCount)
		for i := 0; i < colCount; i++ {
			cells[i] = convertRawCell(vals[start+i], previewCap)
		}
		outRows = append(outRows, CommonsRow{RowKey: rowKey, Cells: cells})
	}
	return outRows, sqlRows.Err()
}

// ReadCommonsTableRow fetches the untruncated values of one row by SQLite _rowid_.
func ReadCommonsTableRow(ctx context.Context, dataPath, tableName string, rowID int64) (*CommonsRowDetail, error) {
	tableName = strings.TrimSpace(tableName)
	if tableName == "" {
		return nil, ErrNotFound
	}
	db, _, _, err := openCommonsReadOnly(dataPath)
	if err != nil {
		return nil, err
	}
	if db == nil {
		return nil, ErrNotFound
	}
	defer db.Close()

	objType, _, ok, err := lookupCommonsObject(ctx, db, tableName)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrNotFound
	}
	if !tableHasRowID(ctx, db, tableName, objType) {
		return nil, ErrNotFound
	}

	cols, err := readCommonsColumns(ctx, db, tableName)
	if err != nil {
		return nil, err
	}
	if len(cols) == 0 {
		return nil, ErrNotFound
	}

	selectParts := make([]string, len(cols))
	for i, c := range cols {
		selectParts[i] = quoteIdent(c.Name)
	}
	querySQL := "SELECT " + strings.Join(selectParts, ", ") + " FROM " + quoteIdent(tableName) + " WHERE _rowid_ = ? LIMIT 1"

	vals := make([]any, len(cols))
	dest := make([]any, len(cols))
	for i := range vals {
		dest[i] = &vals[i]
	}
	if err := db.QueryRowContext(ctx, querySQL, rowID).Scan(dest...); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}

	cells := make([]CommonsCell, len(cols))
	for i := range cols {
		cells[i] = convertDetailCell(vals[i])
	}
	return &CommonsRowDetail{
		Table:   tableName,
		RowKey:  strconv.FormatInt(rowID, 10),
		Columns: cols,
		Cells:   cells,
	}, nil
}
