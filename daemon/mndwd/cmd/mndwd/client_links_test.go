package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mndwd/internal/authz"
	"mndwd/internal/clientlinks"
	"mndwd/internal/events"
	"mndwd/internal/palette"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/sessionmanager"
	"mndwd/internal/state"
)

// Without a session service the route still answers (the host asks before it knows), and starting or closing the
// memory is a no-op.
func TestClientLinksRouteAnswersOffWithoutASession(t *testing.T) {
	core := daemonCore{
		cfg:    Config{DataDir: t.TempDir()},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	links := assembleClientLinks(core, mux, rciSessionAssembly{}, nil)

	links.start(context.Background())

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/mndw/client-links", nil))

	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"state":"off"`) {
		t.Fatalf("GET = %d %s, want 200 with state off", recorder.Code, recorder.Body.String())
	}

	if err := links.close(context.Background()); err != nil {
		t.Fatalf("close: %v", err)
	}
}

// The payload keeps what the row had and nothing else: no empty text for a missing part, a name cleaned and cut at a
// whole character, the band as the other Wi-Fi events write it, and a node only for an extender.
func TestNewClientPayloadHasOnlyWhatTheRowHad(t *testing.T) {
	for _, test := range []struct {
		name   string
		client clientlinks.NewClient
		want   string
	}{
		{
			name: "everything, a name with control characters",
			client: clientlinks.NewClient{
				MAC:  "a8:bb:cc:dd:ee:ff",
				Name: "  Anna\u202e\n laptop ",
				IP:   "192.168.1.42",
				Link: clientlinks.Link{
					Kind: clientlinks.KindWiFi,
					Node: clientlinks.Node{Kind: clientlinks.NodeExtender, CID: "21"},
					Band: "5",
				},
			},
			want: `{"mac":"a8:bb:cc:dd:ee:ff","random_mac":false,"name":"Anna laptop","ip":"192.168.1.42",` +
				`"link":"wifi","band":"5GHz","node":"21"}`,
		},
		{
			name: "a random address on a cable of the device itself",
			client: clientlinks.NewClient{
				MAC:       "6a:bb:cc:dd:ee:ff",
				RandomMAC: true,
				IP:        "192.168.1.43",
				Link:      clientlinks.Link{Kind: clientlinks.KindWired, Node: clientlinks.Node{Kind: clientlinks.NodeController}},
			},
			want: `{"mac":"6a:bb:cc:dd:ee:ff","random_mac":true,"ip":"192.168.1.43","link":"wired"}`,
		},
		{
			name:   "nothing but the address",
			client: clientlinks.NewClient{MAC: "a8:bb:cc:dd:ee:ff", Name: "\u0007 \u200b\u3164 \u2028"},
			want:   `{"mac":"a8:bb:cc:dd:ee:ff","random_mac":false}`,
		},
		{
			name:   "a long name is cut after 128 characters",
			client: clientlinks.NewClient{MAC: "a8:bb:cc:dd:ee:ff", Name: strings.Repeat("界", 200)},
			want:   `{"mac":"a8:bb:cc:dd:ee:ff","random_mac":false,"name":"` + strings.Repeat("界", 128) + `"}`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := json.Marshal(newClientPayload(test.client))
			if err != nil {
				t.Fatal(err)
			}

			if string(encoded) != test.want {
				t.Fatalf("payload = %s, want %s", encoded, test.want)
			}
		})
	}
}

// newClientEvents are the net.client_new events the bus holds.
func newClientEvents(t *testing.T, bus *events.Bus) []events.Event {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"net"})
	if err != nil {
		t.Fatal(err)
	}

	published, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	return published
}

// knownClientFile writes a memory that knows one client and is out of its learning period, as after weeks of running.
func knownClientFile(t *testing.T, path, mac string, at time.Time) {
	t.Helper()

	store := clientlinks.OpenStore(path, at, nil)

	store.Observe(mac, clientlinks.Link{Kind: clientlinks.KindWiFi}, at)

	if err := store.Flush(at, true); err != nil {
		t.Fatal(err)
	}
}

// deviceListTransport answers every request of the controller with one device list.
type deviceListTransport struct{ list string }

func (d deviceListTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(d.list)),
		Request:    request,
	}, nil
}

// The poller that assembleClientLinks builds reads the device list through the session, and the memory it builds
// publishes a new client as an internal event on the bus it was given.
func TestAssembledClientLinksPublishANewClientFromTheDeviceList(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	list := `[{"show":{"device-list":{"host":[` +
		`{"mac":"a8:bb:cc:dd:ee:01","active":true,"ap":"WifiMaster1/AccessPoint0"},` +
		`{"mac":"a8:bb:cc:dd:ee:02","active":true,"name":"phone","ip":"192.0.2.7","ap":"WifiMaster1/AccessPoint0"}]}}}]`
	client := &http.Client{Transport: deviceListTransport{list: list}, Timeout: 5 * time.Second}
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	sessions := &mwsTestStore{}
	sessions.doc.Controller = &model.TokenRecord{Token: "tok", Support: model.SupportSupported}

	service, err := rcisession.NewService(rcisession.ServiceConfig{
		Store: sessions, HTTPClient: client, ProxyHTTPClient: client, ControllerURL: "http://ctrl.test",
		MaxResponseBytes: 1 << 20, OperationTimeout: 5 * time.Second, Manager: sessionmanager.New(sessionmanager.Options{Context: ctx}),
		EnabledStore: &mwsTestEnabled{on: true, set: true}, AuthModeSource: mwsTestMode(rcisession.AuthModeToken), Logger: logger,
	})
	if err != nil {
		t.Fatal(err)
	}

	core := daemonCore{cfg: Config{DataDir: t.TempDir()}, logger: logger}

	knownClientFile(t, core.cfg.ClientLinksFile(), "a8:bb:cc:dd:ee:01", time.Now())

	bus := events.NewBus()
	publisher := events.NewInternalPublisher(bus, events.NewNormalizer(time.Now, nil))
	links := assembleClientLinks(core, http.NewServeMux(), rciSessionAssembly{service: service}, publisher)
	filter, err := events.ParseTopicFilter([]string{"net"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	links.start(ctx)

	select {
	case event := <-subscription.Events():
		want := `{"mac":"a8:bb:cc:dd:ee:02","random_mac":false,"name":"phone","ip":"192.0.2.7","link":"wifi","band":"5GHz"}`

		if event.Topic != "net.client_new" || event.Source != "internal" || string(event.Payload) != want {
			t.Fatalf("event = %s %s %s, want internal net.client_new %s", event.Topic, event.Source, event.Payload, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no net.client_new event after the first read")
	}

	if err := links.close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// assemble gives the memory the daemon's own publisher: a client it sees first is on the bus that the event stream
// and the plugins read.
func TestAssembleGivesTheClientMemoryTheEventPublisher(t *testing.T) {
	cfg := frontDoorTestConfig(t, "", "http://127.0.0.1:80")

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatal(err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	knownClientFile(t, cfg.ClientLinksFile(), "a8:bb:cc:dd:ee:01", time.Now())

	c, err := assemble(cfg, store, paletteStore, authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{}), logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	c.clientLinks.store.ObserveBatch(
		[]clientlinks.Observation{
			{MAC: "a8:bb:cc:dd:ee:01", Link: clientlinks.Link{Kind: clientlinks.KindWiFi}},
			{MAC: "a8:bb:cc:dd:ee:02", Name: "phone", Link: clientlinks.Link{Kind: clientlinks.KindWiFi}},
		},
		time.Now(),
	)

	published := newClientEvents(t, c.events.bus)

	if len(published) != 1 || published[0].Topic != "net.client_new" || published[0].Source != "internal" {
		t.Fatalf("published = %+v, want one internal net.client_new", published)
	}
}
