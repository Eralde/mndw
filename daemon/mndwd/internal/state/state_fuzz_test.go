package state

import (
	"bytes"
	"encoding/json"
	"testing"
)

func FuzzStateUnmarshal(f *testing.F) {
	f.Add([]byte(`{"version":1,"plugins":{},"audit":[]}`))
	f.Add([]byte(`{"version":1,"plugins":{},"permissionGrants":{"demo":{"persistent-rci-session:read":true}},"audit":[]}`))
	f.Add([]byte(`{"version":1,"plugins":{},"capabilityGrants":{"demo":{"persistent-rci-session:read":true}},"permissionGrants":{"ignored":{"legacy":true}},"audit":[]}`))
	f.Add([]byte(`{"version":1,"plugins":{"demo":{"name":"demo","source":"upload","type":"widget","version":"1.0.0","label":"Demo","approval":"approved","enabled":true,"manifest":{},"installedAt":"2026-01-01T00:00:00Z"}},"audit":[]}`))
	f.Add([]byte("not json"))
	f.Add([]byte("null"))

	f.Fuzz(func(t *testing.T, data []byte) {
		var decoded State

		if err := json.Unmarshal(data, &decoded); err != nil {
			return
		}

		canonical, err := json.Marshal(decoded)
		if err != nil {
			t.Fatalf("marshal decoded state: %v", err)
		}

		var roundTripped State

		if err := json.Unmarshal(canonical, &roundTripped); err != nil {
			t.Fatalf("unmarshal canonical state: %v", err)
		}

		reencoded, err := json.Marshal(roundTripped)
		if err != nil {
			t.Fatalf("marshal round-tripped state: %v", err)
		}

		if !bytes.Equal(reencoded, canonical) {
			t.Fatalf("state JSON is not canonical after decoding: first %s, second %s", canonical, reencoded)
		}
	})
}
