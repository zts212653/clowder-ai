package updater

import "testing"

func TestHasLowMandatoryLabel(t *testing.T) {
	tests := []struct {
		name string
		sddl string
		want bool
	}{
		{name: "empty", sddl: "", want: false},
		{name: "empty sacl", sddl: "S:", want: false},
		{name: "medium alias", sddl: "S:(ML;OICI;NW;;;ME)", want: false},
		{name: "medium sid", sddl: "S:(ML;;NW;;;S-1-16-8192)", want: false},
		{name: "high alias", sddl: "S:(ML;;NW;;;HI)", want: false},
		{name: "high sid", sddl: "S:(ML;;NW;;;S-1-16-12288)", want: false},
		{name: "system alias", sddl: "S:(ML;;NW;;;SI)", want: false},
		{name: "low alias", sddl: "S:(ML;OICI;NW;;;LW)", want: true},
		{name: "low lowercase", sddl: "s:ai(ml;id;nw;;;lw)", want: true},
		{name: "low sid", sddl: "S:(ML;;NW;;;S-1-16-4096)", want: true},
		{name: "low plus sid", sddl: "S:(ML;;NW;;;S-1-16-4097)", want: true},
		{name: "untrusted alias", sddl: "S:(ML;;NW;;;UN)", want: true},
		{name: "untrusted sid", sddl: "S:(ML;;NW;;;S-1-16-0)", want: true},
		{name: "inherited low", sddl: "S:(ML;ID;NW;;;LW)", want: true},
		{
			name: "full sddl with owner dacl and sacl",
			sddl: "O:S-1-5-21-1-2-3G:DUD:AI(A;;FA;;;SY)S:AI(AU;SAFA;FA;;;WD)(ML;OICI;NW;;;LW)",
			want: true,
		},
		{
			name: "non-ML sacl ace ignored",
			sddl: "S:(AU;SAFA;FA;;;LW)(ML;;NW;;;ME)",
			want: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := hasLowMandatoryLabel(tc.sddl); got != tc.want {
				t.Fatalf("hasLowMandatoryLabel(%q) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
}

func TestHasCappingMandatoryLabel(t *testing.T) {
	tests := []struct {
		name string
		sddl string
		want bool
	}{
		{name: "empty", sddl: "", want: false},
		{name: "empty sacl", sddl: "S:", want: false},
		{name: "medium alias", sddl: "S:(ML;OICI;NW;;;ME)", want: true},
		{name: "medium sid", sddl: "S:(ML;;NW;;;S-1-16-8192)", want: true},
		{name: "inherited medium", sddl: "S:(ML;ID;NW;;;ME)", want: true},
		{name: "low alias", sddl: "S:(ML;OICI;NW;;;LW)", want: true},
		{name: "untrusted alias", sddl: "S:(ML;;NW;;;UN)", want: true},
		{name: "high alias", sddl: "S:(ML;;NW;;;HI)", want: false},
		{name: "high sid", sddl: "S:(ML;;NW;;;S-1-16-12288)", want: false},
		{name: "system alias", sddl: "S:(ML;;NW;;;SI)", want: false},
		{
			name: "non-ML sacl ace ignored",
			sddl: "S:(AU;SAFA;FA;;;ME)(ML;;NW;;;HI)",
			want: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := hasCappingMandatoryLabel(tc.sddl); got != tc.want {
				t.Fatalf("hasCappingMandatoryLabel(%q) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
}
