package mwsmembers

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func FuzzParseMembers(f *testing.F) {
	f.Add([]byte(`[{"cid":"node-1","mac":"AA-BB-CC-DD-EE-FF","ip":"192.0.2.1"}]`))
	f.Add([]byte(`[{}]`))
	f.Add([]byte(`[{"cid":"duplicate"},{"cid":"duplicate"}]`))
	f.Add([]byte(`{"status":[{"status":"error","message":"not supported"}]}`))
	f.Add([]byte(`{"broken"`))

	entries, err := os.ReadDir("fixtures")
	if err != nil {
		f.Fatalf("read member fixtures: %v", err)
	}

	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" || entry.Name() == "eligibility-expectations.json" {
			continue
		}

		data, err := os.ReadFile(filepath.Join("fixtures", entry.Name()))
		if err != nil {
			f.Fatalf("read member fixture %q: %v", entry.Name(), err)
		}

		var value any

		if err := json.Unmarshal(data, &value); err != nil {
			f.Fatalf("decode member fixture %q: %v", entry.Name(), err)
		}

		if _, ok := value.([]any); !ok {
			data = append([]byte{'['}, append(data, ']')...)
		}

		f.Add(data)
	}

	f.Fuzz(func(t *testing.T, data []byte) {
		members, _, err := ParseMembers(data)
		if err != nil {
			if members != nil {
				t.Fatalf("ParseMembers returned members with error: %#v, %v", members, err)
			}

			return
		}

		seen := make(map[string]struct{}, len(members))

		for _, member := range members {
			identity := member.Identity()

			if identity == "" {
				t.Fatal("ParseMembers returned a member without identity")
			}

			if _, exists := seen[identity]; exists {
				t.Fatalf("ParseMembers returned duplicate identity %q", identity)
			}

			seen[identity] = struct{}{}

			mac, ok := NormalizeMAC(member.MAC)

			if !ok || mac != member.MAC {
				t.Fatalf("member MAC %q is not canonical", member.MAC)
			}

			if member.Online != (member.IP != "") {
				t.Fatalf("member online = %t for IP %q", member.Online, member.IP)
			}

			if member.IP != "" && net.ParseIP(member.IP) == nil {
				t.Fatalf("member IP %q is not valid", member.IP)
			}
		}
	})
}
