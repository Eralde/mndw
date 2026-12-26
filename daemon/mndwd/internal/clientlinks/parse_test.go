package clientlinks

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// The link rule is shared with the host: both read this table (copied from contracts/clients/link-cases.json).
// The memory keeps only kind, node, port and band, so only those fields of an expected link are compared.
func TestLinkRuleMatchesSharedTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "link-cases.json"))
	if err != nil {
		t.Fatal(err)
	}

	var table struct {
		Cases []struct {
			Name     string         `json:"name"`
			Host     map[string]any `json:"host"`
			Expected struct {
				Kind string  `json:"kind"`
				Node *Node   `json:"node"`
				Port string  `json:"port"`
				Band *string `json:"band"`
			} `json:"expected"`
		} `json:"cases"`
	}

	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}

	if len(table.Cases) == 0 {
		t.Fatal("shared link table is empty")
	}

	for _, tc := range table.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			link, ok := linkOf(tc.Host)

			if tc.Expected.Kind == "unknown" {
				if ok {
					t.Fatalf("linkOf = %+v, want no link", link)
				}

				return
			}

			want := Link{Kind: tc.Expected.Kind, Node: *tc.Expected.Node, Port: tc.Expected.Port}

			if tc.Expected.Band != nil {
				want.Band = *tc.Expected.Band
			}

			if !ok || link != want {
				t.Fatalf("linkOf = %+v, %t; want %+v", link, ok, want)
			}
		})
	}
}

func TestParseDeviceListKeepsOnlyOnlineClientsWithALink(t *testing.T) {
	body := `[{"show":{"device-list":{"host":[
		"not an object",
		{"mac":"not-a-mac","active":true,"port":"1"},
		{"mac":"01:00:5e:00:00:01","active":true,"port":"1"},
		{"mac":"aa:bb:cc:dd:ee:01","active":true,"port":"1","system-mode":"extender"},
		{"mac":"aa:bb:cc:dd:ee:02","active":true,"port":"1","mws-backhaul":true},
		{"mac":"aa:bb:cc:dd:ee:03","active":false,"port":"1"},
		{"mac":"aa:bb:cc:dd:ee:04","active":true},
		{"mac":" AA-BB-CC-DD-EE-FE ","active":true,"ap":"WifiMaster1/AccessPoint0"}
	]}}}]`

	got, err := ParseDeviceList([]byte(body))
	if err != nil {
		t.Fatal(err)
	}

	want := []Observation{{
		MAC:  "aa:bb:cc:dd:ee:fe",
		Link: Link{Kind: KindWiFi, Node: Node{Kind: NodeController}, Band: "5"},
	}}

	if len(got) != 1 || got[0] != want[0] {
		t.Fatalf("observations = %+v, want %+v", got, want)
	}
}

func TestParseDeviceListRejectsOtherShapes(t *testing.T) {
	for name, body := range map[string]string{
		"hotspot shape without the batch": `{"host":[]}`,
		"empty batch":                     `[]`,
		"no host list":                    `[{"show":{"device-list":{}}}]`,
		"not json":                        `<html>`,
	} {
		if _, err := ParseDeviceList([]byte(body)); !errors.Is(err, ErrShape) {
			t.Errorf("%s: error = %v, want ErrShape", name, err)
		}
	}
}
