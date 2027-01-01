package scheduler

import (
	"fmt"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

// DefaultTimezone is the fallback IANA timezone when none is specified.
const DefaultTimezone = "Asia/Shanghai"

// CronExpr represents a parsed standard 5-field cron expression
// (minute, hour, day-of-month, month, day-of-week).
type CronExpr struct {
	Raw     string
	min     fieldMask
	hour    fieldMask
	dom     fieldMask
	month   fieldMask
	dow     fieldMask
	domWild bool
	dowWild bool
}

type fieldMask uint64

func (m fieldMask) has(v int) bool {
	if v < 0 || v >= 64 {
		return false
	}
	return (m & (fieldMask(1) << uint(v))) != 0
}

var monthNames = map[string]int{
	"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
	"jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}

var dowNames = map[string]int{
	"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
}

var presets = map[string]string{
	"@yearly":   "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
	"@monthly":  "0 0 1 * *",
	"@weekly":   "0 0 * * 0",
	"@daily":    "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@hourly":   "0 * * * *",
}

// ParseCron parses a standard 5-field cron string or @preset.
func ParseCron(raw string) (*CronExpr, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("cron expression is empty")
	}
	if expanded, ok := presets[strings.ToLower(trimmed)]; ok {
		trimmed = expanded
	}
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return nil, fmt.Errorf("expected 5 cron fields, got %d (%q)", len(fields), raw)
	}

	minMask, _, err := parseField(fields[0], 0, 59, nil, false)
	if err != nil {
		return nil, fmt.Errorf("minute field %q: %w", fields[0], err)
	}
	hourMask, _, err := parseField(fields[1], 0, 23, nil, false)
	if err != nil {
		return nil, fmt.Errorf("hour field %q: %w", fields[1], err)
	}
	domMask, domWild, err := parseField(fields[2], 1, 31, nil, false)
	if err != nil {
		return nil, fmt.Errorf("day-of-month field %q: %w", fields[2], err)
	}
	monthMask, _, err := parseField(fields[3], 1, 12, monthNames, false)
	if err != nil {
		return nil, fmt.Errorf("month field %q: %w", fields[3], err)
	}
	dowMask, dowWild, err := parseField(fields[4], 0, 7, dowNames, true)
	if err != nil {
		return nil, fmt.Errorf("day-of-week field %q: %w", fields[4], err)
	}

	return &CronExpr{
		Raw:     strings.TrimSpace(raw),
		min:     minMask,
		hour:    hourMask,
		dom:     domMask,
		month:   monthMask,
		dow:     dowMask,
		domWild: domWild,
		dowWild: dowWild,
	}, nil
}

func parseField(spec string, minVal, maxVal int, names map[string]int, wrapSevenToZero bool) (fieldMask, bool, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return 0, false, fmt.Errorf("empty field")
	}
	isWild := spec == "*"
	var mask fieldMask
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			return 0, false, fmt.Errorf("empty list element")
		}
		rangeSpec := part
		step := 1
		if slashIdx := strings.IndexByte(part, '/'); slashIdx >= 0 {
			rangeSpec = part[:slashIdx]
			stepStr := part[slashIdx+1:]
			n, err := strconv.Atoi(stepStr)
			if err != nil || n <= 0 {
				return 0, false, fmt.Errorf("invalid step %q", stepStr)
			}
			step = n
		}

		var start, end int
		if rangeSpec == "*" {
			start, end = minVal, maxVal
		} else if dashIdx := strings.IndexByte(rangeSpec, '-'); dashIdx >= 0 {
			lo, err := parseValue(rangeSpec[:dashIdx], minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			hi, err := parseValue(rangeSpec[dashIdx+1:], minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			if wrapSevenToZero && hi == 0 && lo > 0 {
				hi = 7
			}
			if lo > hi {
				return 0, false, fmt.Errorf("range start %d > end %d", lo, hi)
			}
			start, end = lo, hi
		} else {
			v, err := parseValue(rangeSpec, minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			start = v
			if step > 1 {
				end = maxVal
			} else {
				end = v
			}
		}

		for v := start; v <= end; v += step {
			bit := v
			if wrapSevenToZero && bit == 7 {
				bit = 0
			}
			mask |= fieldMask(1) << uint(bit)
		}
	}
	if mask == 0 {
		return 0, false, fmt.Errorf("matched no values")
	}
	return mask, isWild, nil
}

func parseValue(tok string, minVal, maxVal int, names map[string]int) (int, error) {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return 0, fmt.Errorf("empty value")
	}
	if names != nil {
		if v, ok := names[strings.ToLower(tok)]; ok {
			return v, nil
		}
	}
	v, err := strconv.Atoi(tok)
	if err != nil {
		return 0, fmt.Errorf("invalid integer %q", tok)
	}
	if v < minVal || v > maxVal {
		return 0, fmt.Errorf("value %d out of range [%d,%d]", v, minVal, maxVal)
	}
	return v, nil
}

func (c *CronExpr) matchesDay(t time.Time) bool {
	domMatch := c.dom.has(t.Day())
	dowMatch := c.dow.has(int(t.Weekday()))
	if c.domWild && c.dowWild {
		return true
	}
	if c.domWild {
		return dowMatch
	}
	if c.dowWild {
		return domMatch
	}
	// Standard Vixie cron: if both DOM and DOW are restricted, match either.
	return domMatch || dowMatch
}

// Next returns the next firing time strictly after `after` in `loc`.
// Returns zero time if no match is found within 5 years (e.g. Feb 31).
func (c *CronExpr) Next(after time.Time, loc *time.Location) time.Time {
	if loc == nil {
		loc = time.Local
	}
	t := after.In(loc).Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(5, 0, 0)

	for t.Before(limit) {
		var next time.Time
		switch {
		case !c.month.has(int(t.Month())):
			next = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, loc)
		case !c.matchesDay(t):
			next = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, loc)
		case !c.hour.has(t.Hour()):
			next = t.Add(time.Duration(60-t.Minute()) * time.Minute)
		case !c.min.has(t.Minute()):
			t = t.Add(time.Minute)
			continue
		default:
			return t
		}
		// Recheck at offset changes, including repeated midnights.
		if _, end := t.ZoneBounds(); end.After(t) && end.Before(next) {
			next = end
		}
		// A nonexistent midnight can resolve back into the current day.
		if !next.After(t) {
			next = t.Add(time.Minute)
		}
		t = next
	}
	return time.Time{}
}

// ValidateTimezone validates an IANA timezone name (empty defaults to Asia/Shanghai)
// and returns the normalized timezone name and loaded *time.Location.
func ValidateTimezone(name string) (string, *time.Location, error) {
	tz := strings.TrimSpace(name)
	if tz == "" {
		tz = DefaultTimezone
	}
	if strings.EqualFold(tz, "local") || strings.Contains(tz, "..") || strings.HasPrefix(tz, "/") || strings.Contains(tz, `\`) {
		return "", nil, fmt.Errorf("无效的时区 %q，请使用标准 IANA 时区名称（如 Asia/Shanghai、UTC）", name)
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return "", nil, fmt.Errorf("无效的时区 %q，请使用标准 IANA 时区名称（如 Asia/Shanghai、UTC）", name)
	}
	return tz, loc, nil
}

// LoadTimezone parses an IANA timezone name, falling back to Asia/Shanghai or Local.
// Use ValidateTimezone for API/user input validation.
func LoadTimezone(name string) *time.Location {
	if _, loc, err := ValidateTimezone(name); err == nil {
		return loc
	}
	if loc, err := time.LoadLocation(DefaultTimezone); err == nil {
		return loc
	}
	return time.Local
}
