package events

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"mndwd/internal/rcisession/proxy"
)

//go:embed testdata/show-interface.KN-4310.sanitized.json
var kn4310ShowInterface []byte

const portLabelResponse = `{"show":{"GigabitEthernet0":{"id":"GigabitEthernet0","type":"Ethernet","port":[{"id":"GigabitEthernet0/0","type":"Port","label":"0"}]},"GigabitEthernet0/0":{"id":"GigabitEthernet0/0","type":"Port","label":"0","description":"WAN connection"},"GigabitEthernet1":{"id":"GigabitEthernet1","type":"Ethernet","description":"Broadband connection","port":[{"id":"GigabitEthernet1/0","type":"Port","label":"SFP"}]},"GigabitEthernet1/0":{"id":"GigabitEthernet1/0","type":"Port","label":"SFP"},"GigabitEthernet2":{"id":"GigabitEthernet2","type":"Switch","port":[{"id":"GigabitEthernet2/0","type":"Port","label":"1"},{"id":"GigabitEthernet2/1","type":"Port","label":"2"}]},"GigabitEthernet2/0":{"id":"GigabitEthernet2/0","type":"Port","label":"1"},"GigabitEthernet2/1":{"id":"GigabitEthernet2/1","type":"Port","label":"2"},"WifiMaster0":{"id":"WifiMaster0","type":"WifiMaster"}}}`

func TestPortLabelTableUsesPortLabelsAndOnlyUniqueParents(t *testing.T) {
	// This capture projection preserves the direct interface map and nested port shape, omitting identifying fields.
	knTable, err := ParsePortLabels(kn4310ShowInterface)
	if err != nil {
		t.Fatal(err)
	}

	table, err := ParsePortLabels([]byte(portLabelResponse))
	if err != nil {
		t.Fatal(err)
	}

	switchTable, err := ParsePortLabels([]byte(`{"show":{"G0":{"id":"G0","type":"Switch","port":{"1":{"id":"G0/0","type":"Port","label":"1"},"2":{"id":"G0/1","type":"Port"}}}}}`))
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		table PortLabelTable
		name  string
		iface string
		label string
		found bool
	}{
		{table: knTable, name: "KN-4310 direct port uses captured label", iface: "GigabitEthernet0/0", label: "1", found: true},
		{table: knTable, name: "KN-4310 single-port parent uses captured label", iface: "GigabitEthernet1", label: "0", found: true},
		{table: knTable, name: "KN-4310 switch parent is ambiguous", iface: "GigabitEthernet0"},
		{table: knTable, name: "KN-4310 XGigabit parent uses captured label", iface: "XGigabitEthernet0", label: "5", found: true},
		{table: knTable, name: "KN-4310 interface without ports has no label", iface: "WifiMaster0"},
		{table: table, name: "direct port uses own label 0", iface: "GigabitEthernet0/0", label: "0", found: true},
		{table: table, name: "one child uses child label", iface: "GigabitEthernet1", label: "SFP", found: true},
		{table: table, name: "several child switch is ambiguous", iface: "GigabitEthernet2"},
		{table: table, name: "interface without ports has no label", iface: "WifiMaster0"},
		{table: table, name: "SFP is kept as a label", iface: "GigabitEthernet1/0", label: "SFP", found: true},
		{table: switchTable, name: "unlabeled child still makes switch ambiguous", iface: "G0"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			label, found := test.table.LabelFor(test.iface)

			if label != test.label || found != test.found {
				t.Fatalf("LabelFor(%q) = %q, %v; want %q, %v", test.iface, label, found, test.label, test.found)
			}
		})
	}
}

func TestPortLabelReaderUsesDoFuncForTargetAndTimeout(t *testing.T) {
	var got proxy.Request
	var deadline time.Time
	reader := NewPortLabelReader(func(ctx context.Context, request proxy.Request) (proxy.Response, error) {
		got = request
		deadline, _ = ctx.Deadline()

		return proxy.Response{Status: http.StatusOK, Body: []byte(portLabelResponse)}, nil
	}, "node-test")

	if err := reader.Refresh(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}

	if got.Target != "node-test" || got.Method != http.MethodGet || got.Path != "rci/show/interface" {
		t.Fatalf("request = %#v", got)
	}

	if deadline.IsZero() {
		t.Fatal("request context has no timeout deadline")
	}
}

func TestPortLabelReaderRetriesFailedReadAfterTenSeconds(t *testing.T) {
	base := time.Date(2026, time.December, 26, 12, 0, 0, 0, time.UTC)
	requestCount := 0
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		requestCount++

		if requestCount == 1 {
			return proxy.Response{}, errors.New("temporary read failure")
		}

		return proxy.Response{Status: http.StatusOK, Body: []byte(portLabelResponse)}, nil
	}, "controller")

	if err := reader.RefreshIfDue(context.Background(), base); err == nil {
		t.Fatal("first read succeeded, want temporary failure")
	}

	if err := reader.RefreshIfDue(context.Background(), base.Add(9*time.Second)); err != nil {
		t.Fatal(err)
	}

	if requestCount != 1 {
		t.Fatalf("requests before retry interval = %d, want 1", requestCount)
	}

	if err := reader.RefreshIfDue(context.Background(), base.Add(10*time.Second)); err != nil {
		t.Fatal(err)
	}

	if requestCount != 2 || !reader.Loaded() {
		t.Fatalf("requests = %d, loaded = %v; want successful retry", requestCount, reader.Loaded())
	}

	if label, ok := reader.LabelFor("GigabitEthernet0/0"); !ok || label != "0" {
		t.Fatalf("LabelFor = %q, %v", label, ok)
	}
}

func TestPortLabelReaderReadsAgainAfterSessionReset(t *testing.T) {
	requestCount := 0
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		requestCount++

		return proxy.Response{Status: http.StatusOK, Body: []byte(portLabelResponse)}, nil
	}, "controller")
	base := time.Date(2026, time.December, 26, 12, 0, 0, 0, time.UTC)

	if err := reader.RefreshIfDue(context.Background(), base); err != nil {
		t.Fatal(err)
	}

	reader.Reset()

	if err := reader.RefreshIfDue(context.Background(), base.Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	if requestCount != 2 {
		t.Fatalf("requests after session reset = %d, want 2", requestCount)
	}
}

func TestPortLabelReaderKeepsLastGoodCacheUntilBackgroundRefreshFinishes(t *testing.T) {
	base := time.Date(2026, time.December, 26, 12, 0, 0, 0, time.UTC)
	requestCount := 0
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		requestCount++
		label := "0"

		if requestCount > 1 {
			label = "WAN"
		}

		body := []byte(`{"show":{"port":{"id":"GigabitEthernet0/0","type":"Port","label":"` + label + `"}}}`)

		return proxy.Response{Status: http.StatusOK, Body: body}, nil
	}, "controller")

	if err := reader.RefreshIfDue(context.Background(), base); err != nil {
		t.Fatal(err)
	}

	if label, ok := reader.LabelFor("GigabitEthernet0/0"); !ok || label != "0" {
		t.Fatalf("initial LabelFor = %q, %v; want old label", label, ok)
	}

	if err := reader.RefreshIfDue(context.Background(), base.Add(PortLabelReadInterval)); err != nil {
		t.Fatal(err)
	}

	if label, ok := reader.LabelFor("GigabitEthernet0/0"); !ok || label != "WAN" {
		t.Fatalf("refreshed LabelFor = %q, %v; want new label", label, ok)
	}

	if requestCount != 2 {
		t.Fatalf("refresh requests = %d, want 2", requestCount)
	}
}

func TestPortLabelReaderMapsLinuxNamesToDescriptionsAndCleansThem(t *testing.T) {
	description := strings.Repeat("界", 159) + "x\u202e\ny"
	body, err := json.Marshal(map[string]any{"interfaces": []any{
		map[string]any{"id": "GigabitEthernet1", "type": "Interface", "description": description},
	}})
	if err != nil {
		t.Fatal(err)
	}

	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		return proxy.Response{Status: http.StatusOK, Body: body}, nil
	}, "controller")

	if err := reader.Refresh(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}

	reader.RememberSystemName("ppp0", "GigabitEthernet1")

	for _, interfaceName := range []string{"GigabitEthernet1", "ppp0"} {
		label, found := reader.WANLabelFor(interfaceName)

		if !found || label != strings.Repeat("界", 159)+"x" {
			t.Errorf("WANLabelFor(%q) = %q, %v; want cleaned description", interfaceName, label, found)
		}
	}

	if _, found := reader.WANLabelFor("eth3"); found {
		t.Fatal("unknown Linux name resolved to a WAN description")
	}
}

func TestPortLabelReaderKeepsNewestBoundedSystemNamePairs(t *testing.T) {
	reader := NewPortLabelReader(nil, "controller")
	reader.loaded = true
	reader.table = PortLabelTable{descriptions: map[string]string{"id-1": "one", "id-2": "two"}}

	reader.RememberSystemName("ppp0", "id-1")
	reader.RememberSystemName("ppp0", "id-2")

	if label, found := reader.WANLabelFor("ppp0"); !found || label != "two" {
		t.Fatalf("newest pair label = %q, %v; want two", label, found)
	}

	reader.Reset()

	if _, found := reader.WANLabelFor("ppp0"); found {
		t.Fatal("WAN label survived the background-session reset")
	}

	reader.loaded = true
	reader.table = PortLabelTable{descriptions: map[string]string{"id-1": "one", "id-2": "two"}}

	if label, found := reader.WANLabelFor("ppp0"); !found || label != "two" {
		t.Fatalf("WAN label after device-table reload = %q, %v; want retained hook mapping to two", label, found)
	}

	for index := 0; index < maxInterfacePairs; index++ {
		reader.RememberSystemName(fmt.Sprintf("if-%d", index), "id-1")
	}

	reader.RememberSystemName("last", "id-2")

	if _, found := reader.WANLabelFor("ppp0"); found {
		t.Fatal("oldest system-name pair stayed after the table bound")
	}
}

func TestPortLabelReaderResolvesAccessPointsOnlyAfterLoad(t *testing.T) {
	body := []byte(`{"show":{"ap":{"id":"WifiMaster1/AccessPoint0","type":"AccessPoint","mac":"02:AA:00:00:00:01"},"port":{"id":"GigabitEthernet0/0","type":"Port","label":"0"}}}`)
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		return proxy.Response{Status: http.StatusOK, Body: body}, nil
	}, "controller")

	if iface, ok := reader.AccessPointForMAC("02:aa:00:00:00:01"); ok || iface != "" {
		t.Fatalf("access point before load = %q, %v", iface, ok)
	}

	if err := reader.Refresh(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}

	if iface, ok := reader.AccessPointForMAC("02:aa:00:00:00:01"); !ok || iface != "WifiMaster1/AccessPoint0" {
		t.Fatalf("access point after load = %q, %v", iface, ok)
	}

	reader.Reset()

	if iface, ok := reader.AccessPointForMAC("02:aa:00:00:00:01"); ok || iface != "" {
		t.Fatalf("access point after reset = %q, %v", iface, ok)
	}
}

func TestPortLabelTableDropsConflictingAccessPointMACs(t *testing.T) {
	table, err := ParsePortLabels([]byte(`{"show":{"a":{"id":"WifiMaster0/AccessPoint0","type":"AccessPoint","mac":"02:aa:00:00:00:02"},"b":{"id":"WifiMaster1/AccessPoint0","type":"AccessPoint","mac":"02:aa:00:00:00:02"},"port":{"id":"GigabitEthernet0/0","type":"Port","label":"0"}}}`))
	if err != nil {
		t.Fatal(err)
	}

	if iface, ok := table.AccessPointForMAC("02:aa:00:00:00:02"); ok {
		t.Fatalf("conflicting access point = %q, want none", iface)
	}
}

func TestPortLabelReaderRejectsSuccessfulAnswerWithoutLabels(t *testing.T) {
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		return proxy.Response{Status: http.StatusOK, Body: []byte(`{"show":{"interface":[]}}`)}, nil
	}, "controller")

	if err := reader.Refresh(context.Background(), time.Now()); err == nil {
		t.Fatal("read without any labels succeeded")
	}

	if reader.Loaded() {
		t.Fatal("read without labels marked table loaded")
	}
}
