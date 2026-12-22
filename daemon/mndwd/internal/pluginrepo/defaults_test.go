package pluginrepo

import "testing"

func TestRepositoryDefaultsRemainUnconfiguredUntilOwnerProvidesValues(t *testing.T) {
	if DefaultURL != "" {
		t.Fatalf("DefaultURL = %q, want empty until configured", DefaultURL)
	}
	if DefaultKeys != nil {
		t.Fatalf("DefaultKeys = %v, want nil until configured", DefaultKeys)
	}
}
