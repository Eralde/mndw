package mwsmembers

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseMembersConsumesSharedFixtures(t *testing.T) {
	entries, err := os.ReadDir("fixtures")
	if err != nil {
		t.Fatal(err)
	}

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") || entry.Name() == "eligibility-expectations.json" {
			continue
		}

		t.Run(entry.Name(), func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("fixtures", entry.Name()))
			if err != nil {
				t.Fatal(err)
			}

			var value any

			if err := json.Unmarshal(data, &value); err != nil {
				t.Fatal(err)
			}

			if _, ok := value.([]any); !ok {
				data = append([]byte{'['}, append(data, ']')...)
			}

			members, skipped, err := ParseMembers(data)
			if err != nil {
				t.Fatal(err)
			}

			if len(members) != 1 {
				t.Fatalf("members = %#v, want one member", members)
			}

			if len(skipped) != 0 {
				t.Fatalf("skipped = %#v, want none", skipped)
			}
		})
	}
}

func TestParseMembersMapsWiFiAndWiredBackhaul(t *testing.T) {
	members := parseMemberFieldsFixture(t)

	tests := []struct {
		name     string
		index    int
		parent   string
		linkType string
		has      bool
	}{
		{name: "Wi-Fi", index: 0, parent: "02:7d:4a:91:c3:10", linkType: "wifi", has: true},
		{name: "wired", index: 1, parent: "02:7d:4a:91:c3:21", linkType: "wired", has: true},
		{name: "wired by speed", index: 3, parent: "02:7d:4a:91:c3:21", linkType: "wired", has: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			member := members[test.index]

			if member.Parent != test.parent || member.LinkType != test.linkType || member.HasBackhaul != test.has {
				t.Fatalf("Parent = %q, LinkType = %q, HasBackhaul = %v; want %q, %q, %v", member.Parent, member.LinkType, member.HasBackhaul, test.parent, test.linkType, test.has)
			}
		})
	}
}

func TestParseMembersKeepsOfflineMemberWithoutBackhaul(t *testing.T) {
	member := parseMemberFieldsFixture(t)[4]

	if member.Online || member.Parent != "" || member.LinkType != "" || member.HasBackhaul {
		t.Fatalf("offline member = %#v; want no online state or backhaul", member)
	}
}

func TestParseMembersKeepsBackhaulPresenceWithoutKnownLink(t *testing.T) {
	members, _, err := ParseMembers([]byte(`[{"cid":"node-1","mac":"02:00:00:00:00:01","ip":"192.0.2.1","backhaul":{"uplink":"","cost":0},"system":{"uptime":""}}]`))
	if err != nil {
		t.Fatal(err)
	}

	member := members[0]

	if !member.Online || !member.HasBackhaul || member.LinkType != "" || member.HasSystemUptime {
		t.Fatalf("member = %#v; want listed with unknown backhaul and uptime", member)
	}
}

func TestParseMembersAllowsMissingSystem(t *testing.T) {
	member := parseMemberFieldsFixture(t)[2]

	if member.LinkType != "wifi" || member.HasSystemUptime || member.SystemUptime != 0 {
		t.Fatalf("member without system = %#v; want Wi-Fi link and no uptime", member)
	}
}

func TestParseMembersReadsSystemUptimeAsStringAndNumber(t *testing.T) {
	members := parseMemberFieldsFixture(t)

	for index, want := range []float64{30530, 1000} {
		member := members[index]

		if !member.HasSystemUptime || member.SystemUptime != want {
			t.Fatalf("member %d uptime = %v, present %v; want %v, present", index, member.SystemUptime, member.HasSystemUptime, want)
		}
	}
}

func parseMemberFieldsFixture(t *testing.T) []Member {
	t.Helper()

	data, err := os.ReadFile(filepath.Join("testdata", "member-fields.json"))
	if err != nil {
		t.Fatal(err)
	}

	members, _, err := ParseMembers(data)
	if err != nil {
		t.Fatal(err)
	}

	return members
}

func TestSharedFixtureEligibilityExpectations(t *testing.T) {
	type expectation struct {
		Eligible bool   `json:"eligible"`
		Reason   string `json:"reason,omitempty"`
	}

	data, err := os.ReadFile(filepath.Join("fixtures", "eligibility-expectations.json"))
	if err != nil {
		t.Fatal(err)
	}

	var expectations map[string]expectation

	if err := json.Unmarshal(data, &expectations); err != nil {
		t.Fatal(err)
	}

	for filename, expected := range expectations {
		t.Run(filename, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("fixtures", filename))
			if err != nil {
				t.Fatal(err)
			}

			var value any

			if err := json.Unmarshal(data, &value); err != nil {
				t.Fatal(err)
			}

			if members, ok := value.([]any); ok {
				if len(members) != 1 {
					t.Fatalf("fixture contains %d members", len(members))
				}

				data, err = json.Marshal(members)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				data = append([]byte{'['}, append(data, ']')...)
			}

			members, _, err := ParseMembers(data)
			if err != nil {
				t.Fatal(err)
			}

			member := members[0]
			eligible := member.FQDNCertificateValid && member.AuthTokenCapable() && member.FQDN != ""

			if eligible != expected.Eligible {
				t.Fatalf("eligible = %v, want %v", eligible, expected.Eligible)
			}

			if !eligible {
				reason := ""

				if strings.TrimSpace(member.FQDN) == "" {
					reason = "missing-fqdn"
				} else if !member.FQDNCertificateValid {
					reason = "certificate-invalid"
				} else if !member.AuthTokenCapable() {
					reason = "no-auth-token"
				}

				if reason != expected.Reason {
					t.Fatalf("reason = %q, want %q", reason, expected.Reason)
				}
			}
		})
	}
}

func TestMixedCapabilityObjectSurvivesParsing(t *testing.T) {
	members, _, err := ParseMembers([]byte(`[{"mac":"aa:bb:cc:dd:ee:ff","capabilities":{"security-level":{"level":"admin"},"auth-token":true}}]`))
	if err != nil {
		t.Fatal(err)
	}

	if string(members[0].Capabilities["security-level"]) != `{"level":"admin"}` {
		t.Fatalf("security-level = %s", members[0].Capabilities["security-level"])
	}
}

func TestAuthTokenCapableReadsOnlyBooleanCapability(t *testing.T) {
	tests := []struct {
		name  string
		value string
		want  bool
	}{
		{name: "true", value: `true`, want: true},
		{name: "false", value: `false`, want: false},
		{name: "string", value: `"true"`, want: false},
		{name: "null", value: `null`, want: false},
		{name: "object", value: `{}`, want: false},
		{name: "array", value: `[]`, want: false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			member, _, err := ParseMembers([]byte(`[{"mac":"aa:bb:cc:dd:ee:ff","capabilities":{"auth-token":` + test.value + `}}]`))
			if err != nil {
				t.Fatal(err)
			}

			if got := member[0].AuthTokenCapable(); got != test.want {
				t.Fatalf("AuthTokenCapable() = %v, want %v", got, test.want)
			}
		})
	}
}

func TestParseMembersPreservesFQDNAndRuntimeState(t *testing.T) {
	members, _, err := ParseMembers([]byte(`[{
		"cid":"node-1",
		"mac":"AA-BB-CC-DD-EE-FF",
		"known-host":"router",
		"ip":"192.0.2.1",
		"fqdn":"node-1.keenetic.io"
	}]`))
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 1 {
		t.Fatalf("members = %#v, want one member", members)
	}

	member := members[0]

	if member.FQDN != "node-1.keenetic.io" {
		t.Fatalf("FQDN = %q", member.FQDN)
	}

	if member.FQDNCertificateValid {
		t.Fatal("FQDNCertificateValid = true, want false")
	}

	if member.MAC != "aa:bb:cc:dd:ee:ff" {
		t.Fatalf("MAC = %q", member.MAC)
	}

	if member.Identity() != "node-1" {
		t.Fatalf("Identity() = %q", member.Identity())
	}

	if !member.Online {
		t.Fatal("Online = false, want true")
	}

	encoded, err := json.Marshal(member)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(encoded), "online") || strings.Contains(string(encoded), "lastPeer") {
		t.Fatalf("runtime fields serialized: %s", encoded)
	}
}

func TestParseMembersAllowsMissingFQDNAndUsesMACIdentity(t *testing.T) {
	members, _, err := ParseMembers([]byte(`[{"mac":"AA-BB-CC-DD-EE-11","ip":""}]`))
	if err != nil {
		t.Fatal(err)
	}

	if got, want := members[0].Identity(), "aa:bb:cc:dd:ee:11"; got != want {
		t.Fatalf("Identity() = %q, want %q", got, want)
	}

	if members[0].Online {
		t.Fatal("Online = true, want false")
	}

	if members[0].FQDN != "" {
		t.Fatalf("FQDN = %q, want empty", members[0].FQDN)
	}
}

func TestParseMembersSkipsMembersWithInvalidMACOrIdentity(t *testing.T) {
	tests := []struct {
		name     string
		data     string
		identity string
		want     string
	}{
		{name: "missing identity", data: `[{"model":"router"}]`, want: "member has no CID and no valid MAC"},
		{name: "empty CID and MAC", data: `[{"cid":"","mac":""}]`, want: "member has no CID and no valid MAC"},
		{name: "invalid MAC with CID", data: `[{"cid":"node-1","mac":"not-a-mac"}]`, identity: "node-1", want: "member has no valid MAC"},
		{name: "dot-pair MAC with CID", data: `[{"cid":"node-1","mac":"11.22.33.44.55.66"}]`, identity: "node-1", want: "member has no valid MAC"},
		{name: "invalid IP with CID", data: `[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:01","ip":"not-an-ip"}]`, identity: "node-1", want: "member has an invalid IP"},
		{name: "invalid IP with MAC identity", data: `[{"mac":"aa:bb:cc:dd:ee:02","ip":"999.999.999.999"}]`, identity: "aa:bb:cc:dd:ee:02", want: "member has an invalid IP"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			members, skipped, err := ParseMembers([]byte(test.data))
			if err != nil {
				t.Fatal(err)
			}

			if len(members) != 0 {
				t.Fatalf("members = %#v, want none kept", members)
			}

			if len(skipped) != 1 || skipped[0].Reason != test.want || skipped[0].Index != 0 || skipped[0].Identity != test.identity {
				t.Fatalf("skipped = %#v, want reason %q", skipped, test.want)
			}
		})
	}
}

func TestParseMembersKeepsValidMembersAndSkipsInvalidOnes(t *testing.T) {
	members, skipped, err := ParseMembers([]byte(`[
		{"cid":"node-1","mac":"AA-BB-CC-DD-EE-FF","ip":"192.0.2.1"},
		{"cid":"node-2","mac":"not-a-mac","ip":"192.0.2.2"},
		{"mac":"aa:bb:cc:dd:ee:33","ip":"192.0.2.3"},
		{"cid":"node-4","mac":"aa-bb-cc-dd-ee-44","ip":"192.0.2.4"},
		{"cid":"node-5","mac":"aa:bb:cc:dd:ee:55","ip":"not-an-ip"}
	]`))
	if err != nil {
		t.Fatal(err)
	}

	if len(members) != 3 {
		t.Fatalf("members = %#v, want three kept members", members)
	}

	if members[0].Identity() != "node-1" || members[1].Identity() != "aa:bb:cc:dd:ee:33" || members[2].Identity() != "node-4" {
		t.Fatalf("identities = %q, %q, %q", members[0].Identity(), members[1].Identity(), members[2].Identity())
	}

	if len(skipped) != 2 || skipped[0].Index != 1 || skipped[0].Identity != "node-2" || skipped[0].Reason != "member has no valid MAC" {
		t.Fatalf("skipped[0] = %#v, want node-2 with invalid MAC", skipped[0])
	}

	if skipped[1].Index != 4 || skipped[1].Identity != "node-5" || skipped[1].Reason != "member has an invalid IP" {
		t.Fatalf("skipped[1] = %#v, want node-5 with invalid IP", skipped[1])
	}
}

func TestParseMembersRejectsAmbiguousIdentity(t *testing.T) {
	tests := []struct {
		name string
		data string
	}{
		{name: "duplicate CID", data: `[{"cid":"node-1","mac":"aa:bb:cc:dd:ee:01"},{"cid":"node-1","mac":"aa:bb:cc:dd:ee:02"}]`},
		{name: "duplicate MAC", data: `[{"mac":"aa-bb-cc-dd-ee-ff"},{"mac":"AA:BB:CC:DD:EE:FF"}]`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, _, err := ParseMembers([]byte(test.data))
			if err == nil || err.Error() != "controller member identity is ambiguous" {
				t.Fatalf("ParseMembers() error = %v, want %q", err, "controller member identity is ambiguous")
			}
		})
	}
}

func TestParseMembersRejectsUnsupportedAndMalformedResponses(t *testing.T) {
	if _, _, err := ParseMembers([]byte(`{"status":[{"status":"error","message":"not supported"}]}`)); err == nil || err.Error() != "controller discovery unsupported: not supported" {
		t.Fatalf("unsupported response error = %v", err)
	}

	_, _, err := ParseMembers([]byte(`{"broken"`))
	var syntaxErr *json.SyntaxError

	if err == nil || !strings.HasPrefix(err.Error(), "invalid controller member response") || !errors.As(err, &syntaxErr) {
		t.Fatalf("malformed response error = %v, want it to wrap the JSON syntax error", err)
	}
}
