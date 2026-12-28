package mwsevents

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"log/slog"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/mwsmembers"
	"mndwd/internal/rcisession/proxy"
)

//go:embed testdata/client-log-sequence.json
var clientLogSequence []byte

const (
	clientMAC     = "02:40:00:00:00:01"
	controllerAP  = "02:10:00:00:00:01"
	buddyAP       = "02:10:00:00:00:02"
	heroAP        = "02:10:00:00:00:03"
	buddyRadioAP  = "02:10:00:00:00:12"
	heroRadioAP   = "02:10:00:00:00:13"
	controllerIF  = "WifiMaster1/AccessPoint0"
	buddyIF       = "WifiMaster1/AccessPoint0"
	heroIF        = "WifiMaster0/AccessPoint0"
	unknownAP     = "02:10:00:00:00:09"
	clientLogTime = "Jan  2 12:00:00"
)

func newClientLogTestSource(logger *slog.Logger) *clientLogSource {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	accessPoints := NewAPMap()

	accessPoints.SetMembers([]mwsmembers.Member{
		{CID: "buddy-6", MAC: buddyAP, Name: "Buddy 6"},
		{CID: "hero-4g", MAC: heroAP, Name: "Hero 4G+"},
	})
	accessPoints.SetControllerAccessPoints(testAccessPointReader(controllerIF, controllerAP))
	accessPoints.SetNodeAccessPoints("buddy-6", testAccessPointReader(buddyIF, buddyRadioAP))
	accessPoints.SetNodeAccessPoints("hero-4g", testAccessPointReader(heroIF, heroRadioAP))

	return &clientLogSource{
		cfg:     ClientLogConfig{APMap: accessPoints, Logger: logger, Location: time.UTC, Now: time.Now},
		rawByID: make(map[int]rawClientLogRecord),
		unknown: make(map[string]struct{}),
	}
}

func testAccessPointReader(iface, mac string) *events.PortLabelReader {
	reader := events.NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		body := []byte(`{"show":{"ap":{"id":"` + iface + `","type":"AccessPoint","mac":"` + mac + `"},"port":{"id":"GigabitEthernet0/0","type":"Port","label":"0"}}}`)

		return proxy.Response{Status: http.StatusOK, Body: body}, nil
	}, "test")

	if err := reader.Refresh(context.Background(), time.Now()); err != nil {
		panic(err)
	}

	return reader
}

func TestClientLogRecordTables(t *testing.T) {
	band24 := stringPointer("2.4GHz")
	band5 := stringPointer("5GHz")
	buddy := APLocation{Node: stringPointer("buddy-6"), NodeName: stringPointer("Buddy 6")}
	hero := APLocation{Node: stringPointer("hero-4g"), NodeName: stringPointer("Hero 4G+")}
	controller := APLocation{Iface: stringPointer(controllerIF)}
	source := newClientLogTestSource(nil)

	rows := []struct {
		name    string
		raw     rawClientLogRecord
		topic   contractEvents.Topic
		payload any
	}{
		{name: "AP only joins", raw: rawClientLogRecord{MAC: clientMAC, AP: buddyAP, Band: json.RawMessage(`1`)},
			topic:   contractEvents.TopicWifiClientJoin,
			payload: contractEvents.WifiClientJoinPayload{MAC: clientMAC, Band: band5, Node: buddy.Node, NodeName: buddy.NodeName}},
		{name: "extender radio joins with interface", raw: rawClientLogRecord{MAC: clientMAC, AP: buddyRadioAP, Band: json.RawMessage(`1`)},
			topic:   contractEvents.TopicWifiClientJoin,
			payload: contractEvents.WifiClientJoinPayload{MAC: clientMAC, Iface: stringPointer(buddyIF), Band: band5, Node: buddy.Node, NodeName: buddy.NodeName}},
		{name: "left object only leaves", raw: rawClientLogRecord{MAC: clientMAC, Left: json.RawMessage(`{"ap":"` + controllerAP + `","band":1}`)},
			topic:   contractEvents.TopicWifiClientLeave,
			payload: contractEvents.WifiClientLeavePayload{MAC: clientMAC, Iface: controller.Iface, Band: band5}},
		{name: "left string uses top-level band", raw: rawClientLogRecord{MAC: clientMAC, Left: json.RawMessage(`"` + controllerAP + `"`), Band: json.RawMessage(`0`)},
			topic:   contractEvents.TopicWifiClientLeave,
			payload: contractEvents.WifiClientLeavePayload{MAC: clientMAC, Iface: controller.Iface, Band: band24}},
		{name: "different nodes move", raw: rawClientLogRecord{MAC: clientMAC,
			Left: json.RawMessage(`{"ap":"` + buddyAP + `","band":1}`), AP: heroAP, Band: json.RawMessage(`0`)},
			topic: contractEvents.TopicWifiClientMove,
			payload: contractEvents.WifiClientMovePayload{MAC: clientMAC, Band: band24, Node: hero.Node, NodeName: hero.NodeName,
				FromBand: band5, FromNode: buddy.Node, FromNodeName: buddy.NodeName}},
		{name: "same node other band moves", raw: rawClientLogRecord{MAC: clientMAC,
			Left: json.RawMessage(`{"ap":"` + buddyRadioAP + `","band":0}`), AP: buddyRadioAP, Band: json.RawMessage(`1`)},
			topic: contractEvents.TopicWifiClientMove,
			payload: contractEvents.WifiClientMovePayload{MAC: clientMAC, Iface: stringPointer(buddyIF), Band: band5, Node: buddy.Node, NodeName: buddy.NodeName,
				FromIface: stringPointer(buddyIF), FromBand: band24, FromNode: buddy.Node, FromNodeName: buddy.NodeName}},
		{name: "same node same band is ignored", raw: rawClientLogRecord{MAC: clientMAC,
			Left: json.RawMessage(`{"ap":"` + buddyAP + `","band":1}`), AP: buddyAP, Band: json.RawMessage(`1`)}},
		{name: "other band has no band", raw: rawClientLogRecord{MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`2`)},
			topic:   contractEvents.TopicWifiClientJoin,
			payload: contractEvents.WifiClientJoinPayload{MAC: clientMAC, Iface: controller.Iface}},
	}

	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			source.rawByID = map[int]rawClientLogRecord{1: row.raw}
			got := source.extract(events.ParsedLogRecord{ID: 1, Timestamp: time.Now()})

			if row.topic == "" {
				if got != nil {
					t.Fatalf("event = %#v; want none", got)
				}

				return
			}

			if got == nil || got.Topic != row.topic || !reflect.DeepEqual(got.Payload, row.payload) {
				t.Fatalf("event = %#v; want topic %q payload %#v", got, row.topic, row.payload)
			}
		})
	}
}

func TestClientLogUnknownSidesOnlyPublishTheKnownSide(t *testing.T) {
	source := newClientLogTestSource(nil)
	rows := []struct {
		name             string
		left, next       clientSide
		hasLeft, hasNext bool
		want             contractEvents.Topic
		wantNode         string
	}{
		{name: "unknown join", next: clientSide{ap: unknownAP}, hasNext: true},
		{name: "both sides unknown", left: clientSide{ap: unknownAP}, next: clientSide{ap: "02:10:00:00:00:08"}, hasLeft: true, hasNext: true},
		{name: "unknown old side joins at known new node", left: clientSide{ap: unknownAP}, next: clientSide{ap: heroAP}, hasLeft: true, hasNext: true, want: contractEvents.TopicWifiClientJoin, wantNode: "hero-4g"},
		{name: "unknown new side leaves from known old node", left: clientSide{ap: buddyAP}, next: clientSide{ap: unknownAP}, hasLeft: true, hasNext: true, want: contractEvents.TopicWifiClientLeave, wantNode: "buddy-6"},
	}

	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			got := source.event(clientMAC, row.left, row.hasLeft, row.next, row.hasNext)

			if row.want == "" && got != nil || row.want != "" && (got == nil || got.Topic != row.want) {
				t.Fatalf("event = %#v; want topic %q", got, row.want)
			}

			if got != nil && row.wantNode != "" {
				payload, err := json.Marshal(got.Payload)
				if err != nil {
					t.Fatal(err)
				}

				var actual struct {
					Node *string `json:"node"`
				}

				if err := json.Unmarshal(payload, &actual); err != nil || actual.Node == nil || *actual.Node != row.wantNode {
					t.Fatalf("payload node = %#v, %v; want %q", actual.Node, err, row.wantNode)
				}
			}
		})
	}
}

func TestClientLogUnknownAPIsLoggedOnceWithoutClientMAC(t *testing.T) {
	var output bytes.Buffer
	source := newClientLogTestSource(slog.New(slog.NewTextHandler(&output, &slog.HandlerOptions{Level: slog.LevelDebug})))

	source.event(clientMAC, clientSide{}, false, clientSide{ap: unknownAP}, true)
	source.event("02:40:00:00:00:02", clientSide{}, false, clientSide{ap: unknownAP}, true)

	if strings.Count(output.String(), "access point is unknown") != 1 || strings.Contains(output.String(), clientMAC) {
		t.Fatalf("unknown AP log = %q", output.String())
	}
}

func TestAPMapResolvesNodeLookupControllerAndMemberFallback(t *testing.T) {
	accessPoints := newClientLogTestSource(nil).cfg.APMap

	if got, ok := accessPoints.Resolve(buddyAP); !ok || got.Node == nil || *got.Node != "buddy-6" || got.NodeName == nil || *got.NodeName != "Buddy 6" || got.Iface != nil {
		t.Fatalf("member mapping = %#v, %v", got, ok)
	}

	if got, ok := accessPoints.Resolve(buddyRadioAP); !ok || got.Node == nil || *got.Node != "buddy-6" || got.NodeName == nil || *got.NodeName != "Buddy 6" || got.Iface == nil || *got.Iface != buddyIF {
		t.Fatalf("node lookup mapping = %#v, %v", got, ok)
	}

	if got, ok := accessPoints.Resolve(controllerAP); !ok || got.Node != nil || got.Iface == nil || *got.Iface != controllerIF {
		t.Fatalf("controller mapping = %#v, %v", got, ok)
	}

	accessPoints.SetNodeAccessPoints("buddy-6", nil)

	if got, ok := accessPoints.Resolve(buddyRadioAP); ok {
		t.Fatalf("removed node lookup = %#v", got)
	}
}

func TestClientLogStartUsesMaxLinesAndHealthReportsRecoveryTime(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	now := base
	requests := make([]proxy.Request, 0, 5)
	health := make([]ClientLogHealthTestValue, 0, 3)
	call := 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return now }
	source.cfg.OnHealth = func(status string, at time.Time) {
		health = append(health, ClientLogHealthTestValue{status: status, at: at})
	}
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		requests = append(requests, request)
		call++

		if call == 1 {
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{}}`)}, nil
		}

		if call < 5 {
			return proxy.Response{Status: http.StatusInternalServerError}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
			"1": {Timestamp: "Jan  2 12:00:04", MAC: clientMAC, AP: buddyAP, Band: json.RawMessage(`1`)},
			"2": {Timestamp: "Jan  2 12:00:06", MAC: clientMAC, AP: buddyAP, Band: json.RawMessage(`1`)},
		})}, nil
	}

	if _, err := source.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	if requests[0].Method != http.MethodPost || string(requests[0].Body) != `{"max-lines":100}` {
		t.Fatalf("start request = %#v", requests[0])
	}

	for index := 1; index <= 3; index++ {
		now = base.Add(time.Duration(index) * time.Second)

		if _, err := source.Next(context.Background()); err == nil {
			t.Fatal("failed MWS read succeeded")
		}
	}

	now = base.Add(5 * time.Second)

	if _, err := source.Next(context.Background()); err != nil {
		t.Fatal(err)
	}

	if len(health) != 3 || health[0].status != ClientLogHealthy || health[1].status != ClientLogFailed || health[2].status != ClientLogHealthy || !health[2].at.Equal(now) {
		t.Fatalf("health changes = %#v", health)
	}

	if got := source.extract(events.ParsedLogRecord{ID: 1, Timestamp: base.Add(4 * time.Second)}); got != nil {
		t.Fatalf("old recovery record produced %#v", got)
	}

	if got := source.extract(events.ParsedLogRecord{ID: 2, Timestamp: base.Add(6 * time.Second)}); got == nil || got.Topic != contractEvents.TopicWifiClientJoin {
		t.Fatalf("new recovery record = %#v", got)
	}
}

type ClientLogHealthTestValue struct {
	status string
	at     time.Time
}

func TestClientLogFirstWindowIsSilentAndProcessRestartDoesNotRepeat(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	requests := make([]proxy.Request, 0, 4)
	getCount, postCount := 0, 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return base }
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		requests = append(requests, request)

		if request.Method == http.MethodDelete {
			return proxy.Response{Status: http.StatusNoContent}, nil
		}

		if request.Method == http.MethodPost {
			postCount++

			if postCount == 1 {
				return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
					"0": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
				})}, nil
			}

			return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
				"0": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
				"1": {Timestamp: "Jan  2 12:00:01", MAC: clientMAC, AP: buddyAP, Band: json.RawMessage(`1`)},
				"2": {Timestamp: "Jan  2 12:00:02", MAC: clientMAC, AP: heroAP, Band: json.RawMessage(`0`)},
			})}, nil
		}

		getCount++

		if getCount == 1 {
			return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
				"1": {Timestamp: "Jan  2 12:00:01", MAC: clientMAC, AP: buddyAP, Band: json.RawMessage(`1`)},
			})}, nil
		}

		return proxy.Response{Status: http.StatusNotFound}, nil
	}

	parser := events.NewLogParser(events.NewNormalizer(nil, nil), time.UTC, []events.Extractor{source.extract}, slog.New(slog.DiscardHandler))
	publisher := &readerTestPublisher{}
	poller := events.NewLogPoller(events.LogPollerConfig{
		Source: source, Parser: parser, Publisher: publisher, Logger: slog.New(slog.DiscardHandler),
		ReaderOptions: events.LogReaderOptions{SilentReset: true, RequestTimeout: time.Second},
	})

	if err := poller.Poll(context.Background(), base); err != nil {
		t.Fatal(err)
	}

	if got := len(publisher.snapshot()); got != 0 {
		t.Fatalf("first window published %d events", got)
	}

	if err := poller.Poll(context.Background(), base.Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	if err := poller.Poll(context.Background(), base.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}

	got := publisher.snapshot()

	if len(got) != 2 || got[0].Topic != contractEvents.TopicWifiClientJoin || got[1].Topic != contractEvents.TopicWifiClientJoin {
		t.Fatalf("events after restart = %#v", got)
	}

	if got[0].Ts != events.ResolveRFC3164("Jan  2 12:00:01", base, time.UTC).UnixMilli() {
		t.Fatalf("event timestamp = %d", got[0].Ts)
	}

	if len(requests) != 4 || string(requests[0].Body) != `{"max-lines":100}` || string(requests[3].Body) != `{"max-lines":100}` {
		t.Fatalf("MWS log requests = %#v", requests)
	}

	if err := source.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}

	if len(requests) != 5 || requests[4].Method != http.MethodDelete || requests[4].Path != "rci/show/mws/log" {
		t.Fatalf("stop request = %#v", requests)
	}
}

func TestClientLogRecordedSequenceAsOneRow(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 2, 9, 0, time.UTC)
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return base }
	source.cfg.Do = func(context.Context, proxy.Request) (proxy.Response, error) {
		return proxy.Response{Status: http.StatusOK, Body: clientLogSequence}, nil
	}
	records, err := source.Next(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	parser := events.NewLogParser(events.NewNormalizer(nil, nil), time.UTC, []events.Extractor{source.extract}, slog.New(slog.DiscardHandler))
	seed := map[string]events.RawLogRecord{"0": {Ident: "mws-client", Message: events.RawLogMessage{Message: "seed"}}}

	seedEvents, seedErr := parser.Parse(seed, base)

	if seedErr != nil || len(seedEvents) != 0 {
		t.Fatalf("seed parse = %d events, %v", len(seedEvents), seedErr)
	}

	got, err := parser.Parse(records, base)
	if err != nil {
		t.Fatal(err)
	}

	if len(got) != 17 {
		t.Fatalf("event count = %d, want 17", len(got))
	}

	locations := make([]string, 0, len(got))
	bands := make([]string, 0, len(got))
	joins, leaves := 0, 0

	for _, event := range got {
		var payload struct {
			Node     *string `json:"node"`
			NodeName *string `json:"node_name"`
			Band     *string `json:"band"`
		}

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		location := "controller"

		if payload.Node != nil {
			location = *payload.NodeName
		}

		locations = append(locations, location)

		band := ""

		if payload.Band != nil {
			band = *payload.Band
		}

		bands = append(bands, band)

		switch event.Topic {
		case contractEvents.TopicWifiClientJoin:
			joins++
		case contractEvents.TopicWifiClientLeave:
			leaves++
		default:
			t.Fatalf("unexpected topic %q", event.Topic)
		}
	}

	if joins != 9 || leaves != 8 || !reflect.DeepEqual(compactClientLocations(locations), []string{"controller", "Buddy 6", "Hero 4G+", "Buddy 6"}) {
		t.Fatalf("sequence joins=%d leaves=%d locations=%v", joins, leaves, compactClientLocations(locations))
	}

	wantBands := []string{
		"5GHz", "5GHz", "5GHz", "5GHz", "2.4GHz", "2.4GHz",
		"5GHz", "5GHz", "5GHz", "5GHz", "5GHz", "5GHz",
		"5GHz", "5GHz", "5GHz", "5GHz", "5GHz",
	}

	if !reflect.DeepEqual(bands, wantBands) {
		t.Fatalf("sequence bands=%v", bands)
	}
}

func TestClientLogRestartWithGapPublishesWindowAndLaterRecords(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	window := make(map[string]rawClientLogRecord, ClientLogStartMaxLines)

	for id := 100; id < 100+ClientLogStartMaxLines; id++ {
		window[strconv.Itoa(id)] = rawClientLogRecord{Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)}
	}

	tail := map[string]rawClientLogRecord{
		"200": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
		"201": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
		"202": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
	}
	requests := make([]proxy.Request, 0, 4)
	posts, gets := 0, 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return base }
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		requests = append(requests, request)

		if request.Method == http.MethodPost {
			posts++

			if posts == 1 {
				return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
					"0": {Timestamp: clientLogTime, MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
				})}, nil
			}

			return proxy.Response{Status: http.StatusOK, Body: clientLogReply(window)}, nil
		}

		gets++

		if gets == 1 {
			return proxy.Response{Status: http.StatusNotFound}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: clientLogReply(tail)}, nil
	}
	parser := events.NewLogParser(events.NewNormalizer(nil, nil), time.UTC, []events.Extractor{source.extract}, slog.New(slog.DiscardHandler))
	publisher := &readerTestPublisher{}
	poller := events.NewLogPoller(events.LogPollerConfig{
		Source: source, Parser: parser, Publisher: publisher, Logger: slog.New(slog.DiscardHandler),
		ReaderOptions: events.LogReaderOptions{SilentReset: true, BackfillLimit: ClientLogStartMaxLines, RequestTimeout: time.Second},
	})

	for tick := range 3 {
		if err := poller.Poll(context.Background(), base.Add(time.Duration(tick)*time.Second)); err != nil {
			t.Fatal(err)
		}
	}

	if got := len(publisher.snapshot()); got != 103 {
		t.Fatalf("published %d events, want 103", got)
	}

	if len(requests) != 4 || requests[0].Method != http.MethodPost || requests[1].Method != http.MethodGet || requests[2].Method != http.MethodPost || requests[3].Method != http.MethodGet {
		t.Fatalf("requests = %#v", requests)
	}
}

func TestClientLogReadGoneDoesNotCountAsFailure(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	health := make([]ClientLogHealthTestValue, 0, 2)
	call := 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return base }
	source.cfg.OnHealth = func(status string, at time.Time) {
		health = append(health, ClientLogHealthTestValue{status: status, at: at})
	}
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		call++

		switch call {
		case 1:
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{}}`)}, nil
		case 4:
			return proxy.Response{Status: http.StatusNotFound}, nil
		default:
			return proxy.Response{Status: http.StatusInternalServerError}, nil
		}
	}

	if _, err := source.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	for range 2 {
		if _, err := source.Next(context.Background()); err == nil {
			t.Fatal("failed read succeeded")
		}
	}

	if _, err := source.Next(context.Background()); err == nil {
		t.Fatal("gone read succeeded")
	}

	if len(health) != 1 || health[0].status != ClientLogHealthy {
		t.Fatalf("health after gone read = %#v", health)
	}
}

func TestClientLogDecodeErrorCountsAsFailure(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	now := base
	health := make([]ClientLogHealthTestValue, 0, 2)
	call := 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return now }
	source.cfg.OnHealth = func(status string, at time.Time) {
		health = append(health, ClientLogHealthTestValue{status: status, at: at})
	}
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		call++

		switch call {
		case 1:
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{}}`)}, nil
		case 3:
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":`)}, nil
		default:
			return proxy.Response{Status: http.StatusInternalServerError}, nil
		}
	}

	if _, err := source.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	for index := 1; index <= 3; index++ {
		now = base.Add(time.Duration(index) * time.Second)

		if _, err := source.Next(context.Background()); err == nil {
			t.Fatal("failed read succeeded")
		}
	}

	if len(health) != 2 || health[1].status != ClientLogFailed || !health[1].at.Equal(now) {
		t.Fatalf("health after decode failure = %#v", health)
	}
}

func TestClientLogPostGoneCountsAsFailure(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	now := base
	health := make([]ClientLogHealthTestValue, 0, 2)
	call := 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return now }
	source.cfg.OnHealth = func(status string, at time.Time) {
		health = append(health, ClientLogHealthTestValue{status: status, at: at})
	}
	source.cfg.Do = func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		call++

		if call == 1 {
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{}}`)}, nil
		}

		return proxy.Response{Status: http.StatusNotFound}, nil
	}

	if _, err := source.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	for index := 1; index <= 3; index++ {
		now = base.Add(time.Duration(index) * time.Second)

		if _, err := source.Start(context.Background()); err == nil {
			t.Fatal("gone POST succeeded")
		}
	}

	if len(health) != 2 || health[1].status != ClientLogFailed || !health[1].at.Equal(now) {
		t.Fatalf("health after gone POST = %#v", health)
	}
}

func TestClientLogRejectsInvalidClientMAC(t *testing.T) {
	source := newClientLogTestSource(nil)

	for _, mac := range []string{"not-a-mac", "02:40:00:00:00:01:02:03"} {
		source.rawByID = map[int]rawClientLogRecord{1: {MAC: mac, AP: buddyAP, Band: json.RawMessage(`1`)}}

		if got := source.extract(events.ParsedLogRecord{ID: 1, Timestamp: time.Now()}); got != nil {
			t.Fatalf("MAC %q produced %#v", mac, got)
		}
	}
}

func TestClientLogSentinelHashIncludesRecordTime(t *testing.T) {
	base := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	call := 0
	source := newClientLogTestSource(nil)
	source.cfg.Now = func() time.Time { return base }
	source.cfg.Do = func(context.Context, proxy.Request) (proxy.Response, error) {
		call++

		if call == 1 {
			return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
				"1": {Timestamp: "Jan  2 12:00:00", MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
			})}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: clientLogReply(map[string]rawClientLogRecord{
			"0": {Timestamp: "Jan  2 12:01:00", MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
			"1": {Timestamp: "Jan  2 12:00:01", MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
			"2": {Timestamp: "Jan  2 12:01:01", MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
			"3": {Timestamp: "Jan  2 12:01:02", MAC: clientMAC, AP: controllerAP, Band: json.RawMessage(`1`)},
		})}, nil
	}
	parser := events.NewLogParser(events.NewNormalizer(nil, nil), time.UTC, []events.Extractor{source.extract}, slog.New(slog.DiscardHandler))

	parser.SetSilentReset(true)

	first, err := source.Start(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	firstEvents, err := parser.Parse(first, base)
	if err != nil || len(firstEvents) != 0 {
		t.Fatalf("seed parse = %d events, %v", len(firstEvents), err)
	}

	second, err := source.Next(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	got, err := parser.Parse(second, base.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}

	if len(got) != 0 {
		t.Fatalf("restarted log published %d events, want silent reset", len(got))
	}
}

func compactClientLocations(values []string) []string {
	result := make([]string, 0, len(values))

	for _, value := range values {
		if len(result) == 0 || result[len(result)-1] != value {
			result = append(result, value)
		}
	}

	return result
}

func clientLogReply(records map[string]rawClientLogRecord) []byte {
	body, err := json.Marshal(struct {
		Log map[string]rawClientLogRecord `json:"log"`
	}{Log: records})
	if err != nil {
		panic(err)
	}

	return body
}
