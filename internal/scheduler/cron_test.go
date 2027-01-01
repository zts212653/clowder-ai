package scheduler

import (
	"errors"
	"testing"
	"time"
)

func TestParseCronAndNext(t *testing.T) {
	t.Parallel()
	sh, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}

	// Daily at 03:00
	c, err := ParseCron("0 3 * * *")
	if err != nil {
		t.Fatal(err)
	}
	got := c.Next(time.Date(2026, 12, 15, 2, 59, 59, 0, sh), sh)
	want := time.Date(2026, 12, 15, 3, 0, 0, 0, sh)
	if !got.Equal(want) {
		t.Fatalf("daily before: got %v want %v", got, want)
	}
	// Strictly after 03:00:00 -> next day
	got = c.Next(want, sh)
	wantNext := time.Date(2026, 12, 16, 3, 0, 0, 0, sh)
	if !got.Equal(wantNext) {
		t.Fatalf("daily exact: got %v want %v", got, wantNext)
	}

	// Non-divisible step */7 in minutes + every 2 hours
	c2, err := ParseCron("*/7 */2 * * *")
	if err != nil {
		t.Fatal(err)
	}
	got2 := c2.Next(time.Date(2026, 12, 15, 1, 59, 0, 0, sh), sh)
	want2 := time.Date(2026, 12, 15, 2, 0, 0, 0, sh)
	if !got2.Equal(want2) {
		t.Fatalf("step 1: got %v want %v", got2, want2)
	}
	got2b := c2.Next(time.Date(2026, 12, 15, 2, 55, 0, 0, sh), sh)
	want2b := time.Date(2026, 12, 15, 2, 56, 0, 0, sh)
	if !got2b.Equal(want2b) {
		t.Fatalf("step 56: got %v want %v", got2b, want2b)
	}

	// Weekday range MON-FRI + Sunday 7 alias
	c3, err := ParseCron("30 9 * * MON-FRI,7")
	if err != nil {
		t.Fatal(err)
	}
	// 2026-12-19 is Saturday -> skips to Sunday 2026-12-20
	sat := time.Date(2026, 12, 19, 10, 0, 0, 0, sh)
	got3 := c3.Next(sat, sh)
	want3 := time.Date(2026, 12, 20, 9, 30, 0, 0, sh)
	if !got3.Equal(want3) {
		t.Fatalf("dow sun: got %v want %v", got3, want3)
	}

	// Leap year Feb 29
	c4, err := ParseCron("0 0 29 2 *")
	if err != nil {
		t.Fatal(err)
	}
	got4 := c4.Next(time.Date(2026, 12, 15, 0, 0, 0, 0, sh), sh)
	want4 := time.Date(2028, 2, 29, 0, 0, 0, 0, sh)
	if !got4.Equal(want4) {
		t.Fatalf("leap year: got %v want %v", got4, want4)
	}

	// Impossible date Feb 31 -> zero time, no infinite loop
	c5, err := ParseCron("0 0 31 2 *")
	if err != nil {
		t.Fatal(err)
	}
	if got5 := c5.Next(time.Date(2026, 12, 15, 0, 0, 0, 0, sh), sh); !got5.IsZero() {
		t.Fatalf("expected zero time for Feb 31, got %v", got5)
	}

	// Presets
	if _, err := ParseCron("@daily"); err != nil {
		t.Fatalf("@daily: %v", err)
	}

	// Invalid expressions
	for _, bad := range []string{
		"", "* * *", "60 * * * *", "0 25 * * *", "0 0 * 13 *", "0 0 * * */0",
		"0 0 10-5 * *", "50-0 * * * *", "0 22-0 * * *", "0 9 * * FRI-MON", "0 9 * * 7-1",
	} {
		if _, err := ParseCron(bad); err == nil {
			t.Errorf("expected error for invalid cron %q", bad)
		}
	}
}

func TestParseCronSundayRanges(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		expr string
		want []time.Weekday
	}{
		{"0 9 * * SAT-SUN", []time.Weekday{time.Sunday, time.Saturday}},
		{"0 9 * * sat-sun", []time.Weekday{time.Sunday, time.Saturday}},
		{"0 9 * * 6-0", []time.Weekday{time.Sunday, time.Saturday}},
		{"0 9 * * FRI-SUN", []time.Weekday{time.Sunday, time.Friday, time.Saturday}},
		{"0 9 * * 5-0", []time.Weekday{time.Sunday, time.Friday, time.Saturday}},
		{"0 9 * * MON-SUN", []time.Weekday{time.Sunday, time.Monday, time.Tuesday, time.Wednesday, time.Thursday, time.Friday, time.Saturday}},
		{"0 9 * * 1-0", []time.Weekday{time.Sunday, time.Monday, time.Tuesday, time.Wednesday, time.Thursday, time.Friday, time.Saturday}},
		{"0 9 * * MON-SUN/2", []time.Weekday{time.Sunday, time.Monday, time.Wednesday, time.Friday}},
		{"0 9 * * FRI-SUN/2", []time.Weekday{time.Sunday, time.Friday}},
		{"0 9 * * SAT-SUN/2", []time.Weekday{time.Saturday}},
		{"0 9 * * SUN-SUN", []time.Weekday{time.Sunday}},
		{"0 9 * * 7-0", []time.Weekday{time.Sunday}},
		{"0 9 * * 7-SUN", []time.Weekday{time.Sunday}},
		{"0 9 * * SUN-7", []time.Weekday{time.Sunday, time.Monday, time.Tuesday, time.Wednesday, time.Thursday, time.Friday, time.Saturday}},
		{"0 9 * * SUN-FRI", []time.Weekday{time.Sunday, time.Monday, time.Tuesday, time.Wednesday, time.Thursday, time.Friday}},
	} {
		c, err := ParseCron(tc.expr)
		if err != nil {
			t.Fatalf("ParseCron(%q) unexpected error: %v", tc.expr, err)
		}
		var wantMask fieldMask
		for _, wd := range tc.want {
			wantMask |= fieldMask(1) << uint(wd)
		}
		if c.dow != wantMask {
			t.Errorf("ParseCron(%q) dow mask = %07b, want %07b", tc.expr, c.dow, wantMask)
		}
	}

	// Verify Next firing sequence for SAT-SUN: Fri -> Sat -> Sun -> next Sat.
	c, err := ParseCron("0 9 * * SAT-SUN")
	if err != nil {
		t.Fatal(err)
	}
	cur := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC) // Friday
	for _, want := range []time.Time{
		time.Date(2026, 12, 19, 9, 0, 0, 0, time.UTC), // Saturday
		time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC), // Sunday
		time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC), // next Saturday
	} {
		cur = c.Next(cur, time.UTC)
		if !cur.Equal(want) {
			t.Fatalf("SAT-SUN Next = %v (%s), want %v (%s)", cur, cur.Weekday(), want, want.Weekday())
		}
	}
}

func TestValidateTimezoneAndComputeNextRun(t *testing.T) {
	t.Parallel()
	// Empty defaults to Asia/Shanghai
	tz, loc, err := ValidateTimezone("")
	if err != nil || tz != DefaultTimezone || loc == nil {
		t.Fatalf("empty timezone: tz=%q loc=%v err=%v", tz, loc, err)
	}
	tz, loc, err = ValidateTimezone("   ")
	if err != nil || tz != DefaultTimezone || loc == nil {
		t.Fatalf("whitespace timezone: tz=%q loc=%v err=%v", tz, loc, err)
	}

	// Standard IANA timezones
	for _, good := range []string{"UTC", "Asia/Shanghai", "America/New_York", "Europe/London"} {
		gotTZ, gotLoc, err := ValidateTimezone(good)
		if err != nil || gotTZ != good || gotLoc == nil {
			t.Fatalf("expected valid timezone %q, got tz=%q loc=%v err=%v", good, gotTZ, gotLoc, err)
		}
	}

	// Invalid / non-IANA timezones rejected
	for _, bad := range []string{"Mars/Phobos", "UTC+8", "GMT+8", "Local", "local", "../UTC", "/UTC"} {
		if _, _, err := ValidateTimezone(bad); err == nil {
			t.Errorf("expected ValidateTimezone(%q) to fail", bad)
		}
		if _, err := ComputeNextRun("0 3 * * *", bad, time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)); err == nil {
			t.Errorf("expected ComputeNextRun with invalid timezone %q to fail", bad)
		}
	}

	// Verify UTC vs Asia/Shanghai difference
	after := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	nextSH, err := ComputeNextRun("0 3 * * *", "Asia/Shanghai", after)
	if err != nil {
		t.Fatal(err)
	}
	wantSH := time.Date(2026, 12, 22, 19, 0, 0, 0, time.UTC)
	if !nextSH.Equal(wantSH) {
		t.Fatalf("Asia/Shanghai nextRunAt: got %v want %v", nextSH.UTC(), wantSH)
	}
	nextUTC, err := ComputeNextRun("0 3 * * *", "UTC", after)
	if err != nil {
		t.Fatal(err)
	}
	wantUTC := time.Date(2026, 12, 23, 3, 0, 0, 0, time.UTC)
	if !nextUTC.Equal(wantUTC) {
		t.Fatalf("UTC nextRunAt: got %v want %v", nextUTC.UTC(), wantUTC)
	}

	// LoadTimezone remains safe fallback for legacy DB records
	if fallback := LoadTimezone("Mars/Phobos"); fallback == nil {
		t.Fatal("expected LoadTimezone fallback to be non-nil")
	}
}

func TestNextAcrossClockChanges(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ zone, expr, after, want string }{
		{"America/New_York", "0 3 * * *", "2027-11-07 04:59", "2027-11-07 08:00"},
		{"America/New_York", "30 1 * * *", "2027-11-07 05:30", "2027-11-07 06:30"},
		{"Australia/Lord_Howe", "45 1 * * *", "2027-04-03 14:45", "2027-04-03 15:15"},
		{"America/New_York", "0 2 * * *", "2027-03-14 06:59", "2027-03-15 06:00"},
		{"America/Havana", "0 1 14 3 *", "2027-03-14 03:00", "2027-03-14 05:00"},
		{"Asia/Kolkata", "0 9 * * *", "2027-01-01 03:20", "2027-01-01 03:30"},
		{"Asia/Kathmandu", "0 9 * * *", "2027-01-01 03:10", "2027-01-01 03:15"},
		{"UTC", "0 0 29 2 *", "2027-01-01 00:00", "2028-02-29 00:00"},
		{"UTC", "0 0 31 2 *", "2027-01-01 00:00", "0001-01-01 00:00"},
	} {
		t.Run(tc.zone+"/"+tc.expr, func(t *testing.T) {
			loc, err := time.LoadLocation(tc.zone)
			if err != nil {
				t.Fatal(err)
			}
			c, err := ParseCron(tc.expr)
			if err != nil {
				t.Fatal(err)
			}
			utc := func(s string) time.Time {
				v, err := time.Parse("2006-01-02 15:04", s)
				if err != nil {
					t.Fatal(err)
				}
				return v
			}
			after, want := utc(tc.after), utc(tc.want)
			result := make(chan time.Time, 1)
			go func() { result <- c.Next(after, loc) }()
			select {
			case got := <-result:
				if !got.Equal(want) {
					t.Fatalf("got %v, want %v", got.UTC(), want)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("Next did not terminate")
			}
			if want.IsZero() {
				if _, err := ComputeNextRun(tc.expr, tc.zone, after); !errors.Is(err, ErrNoNextRun) {
					t.Fatalf("expected ErrNoNextRun, got %v", err)
				}
			}
		})
	}
}
