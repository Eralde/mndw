package shared

import "testing"

func TestBudgetRefusal(t *testing.T) {
	// Two tenants fit in 2*128+64 = 320; a third needs 448.
	if got := budgetRefusal(1, 320); got != "" {
		t.Fatalf("second tenant refused: %q", got)
	}

	want := "descriptor budget: 3 tenants of 128 and a reserve of 64 exceed the limit 320"

	if got := budgetRefusal(2, 320); got != want {
		t.Fatalf("third tenant: %q, want %q", got, want)
	}

	if got := budgetRefusal(0, 191); got == "" {
		t.Fatal("one tenant fits in 191, which is below 128+64")
	}

	if got := budgetRefusal(0, 192); got != "" {
		t.Fatalf("one tenant refused at exactly 192: %q", got)
	}
}
