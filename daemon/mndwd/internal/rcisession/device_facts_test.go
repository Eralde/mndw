package rcisession

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"mndwd/internal/devicemode"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/proxy"
)

const (
	routerModeAnswer   = `{"active": "router", "selected": "router", "supported": "router, extender", "hw_controlled": false, "hw_locked": false}`
	extenderModeAnswer = `{"active": "extender", "selected": "extender", "supported": "router, extender"}`
	versionWithMWS     = `{"release":"5.01.C.6.0-1","ndw":{"components":"base,corewireless,mws,ssh"}}`
	versionWithoutMWS  = `{"release":"5.01.C.6.0-1","ndw":{"components":"base,corewireless,ssh"}}`
)

type countingEnumerator struct {
	mu    sync.Mutex
	lists int
}

func (e *countingEnumerator) List(context.Context) ([]enumeration.Member, error) {
	e.mu.Lock()

	defer e.mu.Unlock()

	e.lists++

	return []enumeration.Member{{Identity: "node-1", Name: "Node 1", MAC: "aa:bb:cc:dd:ee:01"}}, nil
}

func (e *countingEnumerator) Invalidate() {}

func (e *countingEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func (e *countingEnumerator) count() int {
	e.mu.Lock()

	defer e.mu.Unlock()

	return e.lists
}

// learnedFacts returns a store that already knows the device's answers.
func learnedFacts(t *testing.T, mode, version string) *devicemode.Store {
	t.Helper()

	store := devicemode.NewStore(devicemode.Options{})

	store.Learn(context.Background(), "test", func(_ context.Context, path string) ([]byte, error) {
		if path == devicemode.PathVersion {
			return []byte(version), nil
		}

		return []byte(mode), nil
	})

	return store
}

// partlyLearnedFacts returns a store that knows the mode but could not read the firmware components.
func partlyLearnedFacts(t *testing.T, mode string) *devicemode.Store {
	t.Helper()

	store := devicemode.NewStore(devicemode.Options{})

	store.Learn(context.Background(), "test", func(_ context.Context, path string) ([]byte, error) {
		if path == devicemode.PathVersion {
			return nil, io.ErrUnexpectedEOF
		}

		return []byte(mode), nil
	})

	return store
}

func TestServiceTargetsAsksForMembersOnlyOnARouterWithTheMWSComponent(t *testing.T) {
	cases := []struct {
		name      string
		facts     *devicemode.Store
		wantLists int
		wantCount int
		// A device that may still turn out to be a controller answers "not known yet", so a plugin retries instead of
		// taking it as "no extenders"; one known not to be a controller has none.
		wantNotKnown bool
	}{
		{"router with mws", learnedFacts(t, routerModeAnswer, versionWithMWS), 1, 1, false},
		{"extender", learnedFacts(t, extenderModeAnswer, versionWithMWS), 0, 0, false},
		{"router without mws", learnedFacts(t, routerModeAnswer, versionWithoutMWS), 0, 0, false},
		{"extender, components not read", partlyLearnedFacts(t, extenderModeAnswer), 0, 0, false},
		{"router, components not read", partlyLearnedFacts(t, routerModeAnswer), 0, 0, true},
		{"facts unknown", devicemode.NewStore(devicemode.Options{}), 0, 0, true},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			enumerator := &countingEnumerator{}
			service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, Enumerator: enumerator, DeviceFacts: test.facts})

			targets, err := service.Targets(context.Background())

			if test.wantNotKnown {
				if !errors.Is(err, proxy.ErrTargetUnreachable) || !strings.Contains(err.Error(), "not known yet") || targets != nil {
					t.Fatalf("Targets = %#v, %v; want a target-unreachable error saying the device is not known yet", targets, err)
				}

				if enumerator.count() != 0 {
					t.Fatalf("enumerations = %d, want 0", enumerator.count())
				}

				return
			}

			if err != nil {
				t.Fatalf("Targets: %v", err)
			}

			if targets == nil || len(targets) != test.wantCount || enumerator.count() != test.wantLists {
				t.Fatalf("Targets = %#v after %d enumerations; want %d targets after %d", targets, enumerator.count(), test.wantCount, test.wantLists)
			}
		})
	}
}

func TestServiceAuthURLSendsNothingUnlessTheDeviceCanBeAController(t *testing.T) {
	store := &testServiceStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller-secret", Support: model.SupportSupported}}}
	client := &http.Client{Transport: testRoundTripper(func(request *http.Request) (*http.Response, error) {
		t.Errorf("unexpected device request %s %s", request.Method, request.URL.Path)

		return nil, io.EOF
	})}
	service := newTestService(t, ServiceConfig{
		Store:       store,
		HTTPClient:  client,
		DeviceFacts: learnedFacts(t, extenderModeAnswer, versionWithMWS),
	})

	if _, _, err := service.AuthURL(context.Background(), "node-1"); err == nil {
		t.Fatal("AuthURL succeeded on an extender")
	}
}

func TestServiceLearnsDeviceFactsThroughTheControllerSession(t *testing.T) {
	var mu sync.Mutex
	var seen []string

	store := &testServiceStore{document: model.Document{Controller: &model.TokenRecord{Token: "controller-secret", Support: model.SupportSupported}}}
	client := &http.Client{Transport: testRoundTripper(func(request *http.Request) (*http.Response, error) {
		mu.Lock()

		seen = append(seen, request.Method+" "+request.URL.Path+" "+request.Header.Get("X-Ndma-Tkn"))

		mu.Unlock()

		body := extenderModeAnswer

		if request.URL.Path == "/rci/show/version" {
			body = versionWithMWS
		}

		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	facts := devicemode.NewStore(devicemode.Options{})
	service := newTestService(t, ServiceConfig{Store: store, ControllerURL: "http://192.0.2.1", HTTPClient: client, DeviceFacts: facts})

	service.LearnDeviceFacts(context.Background())

	mu.Lock()

	got := strings.Join(seen, "; ")

	mu.Unlock()

	if !strings.Contains(got, "GET /rci/show/system/mode controller-secret") || !strings.Contains(got, "GET /rci/show/version controller-secret") {
		t.Fatalf("device saw %q", got)
	}

	if facts.Facts().Mode.State != devicemode.ModeOther || service.ControllerOnlyAllowed() {
		t.Fatalf("facts = %#v, allowed = %v; want an extender with controller-only commands refused", facts.Facts(), service.ControllerOnlyAllowed())
	}
}

func TestServiceDoesNotLearnDeviceFactsWithoutAnActiveControllerSession(t *testing.T) {
	client := &http.Client{Transport: testRoundTripper(func(request *http.Request) (*http.Response, error) {
		t.Errorf("unexpected device request %s %s", request.Method, request.URL.Path)

		return nil, io.EOF
	})}
	facts := devicemode.NewStore(devicemode.Options{})
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, HTTPClient: client, DeviceFacts: facts})

	service.LearnDeviceFacts(context.Background())

	if facts.Facts().Mode.State != devicemode.ModeUnknown {
		t.Fatalf("facts = %#v, want unknown", facts.Facts())
	}
}

func TestHandlerCapabilityReportsTheDeviceFacts(t *testing.T) {
	cases := []struct {
		name  string
		facts *devicemode.Store
		want  string
	}{
		{"extender", learnedFacts(t, extenderModeAnswer, versionWithMWS), `{"mode":"other","active":"extender","selected":"extender","mwsComponent":"present"}`},
		{"router without mws", learnedFacts(t, routerModeAnswer, versionWithoutMWS), `{"mode":"router","active":"router","selected":"router","mwsComponent":"missing"}`},
		{"unknown", devicemode.NewStore(devicemode.Options{}), `{"mode":"unknown","mwsComponent":"unknown"}`},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, DeviceFacts: test.facts})
			response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodGet, "/api/mndw/rci-session/capability", "", true)

			var body struct {
				Device json.RawMessage `json:"device"`
			}

			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}

			if string(body.Device) != test.want {
				t.Fatalf("device = %s, want %s", body.Device, test.want)
			}
		})
	}
}

func TestHandlerCapabilityLearnsUnknownFactsWithTheOperatorCookie(t *testing.T) {
	var cookies []string

	facts := devicemode.NewStore(devicemode.Options{CookieRead: func(cookie string) devicemode.Reader {
		return func(_ context.Context, path string) ([]byte, error) {
			cookies = append(cookies, cookie)

			if path == devicemode.PathVersion {
				return []byte(versionWithMWS), nil
			}

			return []byte(routerModeAnswer), nil
		}
	}})
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, DeviceFacts: facts})
	handler := NewHandler(service, serviceTestControllerTester{})
	mux := http.NewServeMux()

	handler.Register(mux)

	request := httptest.NewRequest(http.MethodGet, "/api/mndw/rci-session/capability", nil)

	request.Header.Set("X-Mndw-Csrf", "1")
	request.Header.Set("Cookie", "session=abc")

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	if len(cookies) != 2 || cookies[0] != "session=abc" || !facts.Controller() {
		t.Fatalf("cookie reads = %v, facts = %#v", cookies, facts.Facts())
	}

	if !strings.Contains(response.Body.String(), `"device":{"mode":"router"`) {
		t.Fatalf("body = %s", response.Body.String())
	}
}
