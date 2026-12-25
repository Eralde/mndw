package pluginrepo

import "testing"

func TestRepositoryDefaultsPointToTheLiveRepository(t *testing.T) {
	const wantURL = "https://mndw-plugins.eralde.dev/"

	if DefaultURL != wantURL {
		t.Fatalf("DefaultURL = %q, want %q", DefaultURL, wantURL)
	}

	wantKeys := []string{
		"RWRJITeRG+8Hcyw5KjstNFZ8g4d99OZt/Et0PoNOBvZlzkLBI1lL5Fn3",
		"RWR18yp4qVXcak4mtx3bypfsDocj9YLq8RnbkjvoeJvSsJZcHU+c5SyS",
	}
	wantIDs := []string{"492137911bef0773", "75f32a78a955dc6a"}

	if len(DefaultKeys) != len(wantKeys) {
		t.Fatalf("DefaultKeys = %v, want %v", DefaultKeys, wantKeys)
	}

	for index, key := range DefaultKeys {
		if key != wantKeys[index] {
			t.Fatalf("DefaultKeys[%d] = %q, want %q", index, key, wantKeys[index])
		}

		id, keyErr := PublicKeyID(key)

		if keyErr != nil {
			t.Fatalf("DefaultKeys[%d] = %q: %v", index, key, keyErr)
		}

		if id != wantIDs[index] {
			t.Fatalf("DefaultKeys[%d] id = %q, want %q", index, id, wantIDs[index])
		}
	}
}
