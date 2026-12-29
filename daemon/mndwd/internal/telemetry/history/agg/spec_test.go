package agg

import "testing"

func TestTierForStepNamesTheTierThatKeepsTheRows(t *testing.T) {
	for _, test := range []struct {
		step int64
		want Tier
		ok   bool
	}{
		{step: Step1m, want: Tier0, ok: true},
		{step: Step5m, want: Tier1, ok: true},
		{step: Step1h, want: Tier2, ok: true},
		{step: 24 * 60 * 60 * 1000, want: Tier2, ok: true},
		{step: 2 * Step1m, ok: false},
	} {
		got, ok := TierForStep(test.step)

		if ok != test.ok || (ok && got != test.want) {
			t.Fatalf("TierForStep(%d) = %v, %v; want %v, %v", test.step, got, ok, test.want, test.ok)
		}
	}
}
