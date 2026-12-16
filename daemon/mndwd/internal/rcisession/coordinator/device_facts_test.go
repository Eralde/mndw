package coordinator

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"mndwd/internal/devicemode"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/enumeration"
)

type factsRoundTripper func(*http.Request) (*http.Response, error)

func (f factsRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

type countingListEnumerator struct {
	mu    sync.Mutex
	lists int
}

func (e *countingListEnumerator) List(context.Context) ([]enumeration.Member, error) {
	e.mu.Lock()

	defer e.mu.Unlock()

	e.lists++

	return nil, nil
}

func (e *countingListEnumerator) Invalidate() {}

func (e *countingListEnumerator) Status() enumeration.CacheStatus { return enumeration.CacheStatus{} }

func (e *countingListEnumerator) count() int {
	e.mu.Lock()

	defer e.mu.Unlock()

	return e.lists
}

// A tick reads the device facts through the active controller session before it would enumerate, and enumerates
// (show mws member) only on a router whose firmware has the mws component.
func TestTickEnumeratesOnlyOnARouterWithTheMWSComponent(t *testing.T) {
	cases := []struct {
		name      string
		mode      string
		version   string
		wantLists int
	}{
		{"router with mws", `{"active":"router","selected":"router"}`, `{"ndw":{"components":"base,mws"}}`, 1},
		{"extender", `{"active":"extender","selected":"extender"}`, `{"ndw":{"components":"base,mws"}}`, 0},
		{"router without mws", `{"active":"router","selected":"router"}`, `{"ndw":{"components":"base"}}`, 0},
		{"device does not answer", ``, ``, 0},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			var mu sync.Mutex
			var paths []string

			client := &http.Client{Transport: factsRoundTripper(func(request *http.Request) (*http.Response, error) {
				mu.Lock()

				paths = append(paths, request.URL.Path)

				mu.Unlock()

				body := test.mode

				if request.URL.Path == "/rci/show/version" {
					body = test.version
				}

				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			enumerator := &countingListEnumerator{}
			facts := devicemode.NewStore(devicemode.Options{})
			assembly, _ := newSocketAssemblyWithServiceConfig(t, rcisession.ServiceConfig{
				HTTPClient:     client,
				Enumerator:     enumerator,
				EnabledStore:   &coordinatorEnabledStore{enabled: true, set: true},
				AuthModeSource: &coordinatorAuthModeSource{mode: rcisession.AuthModeNone},
				DeviceFacts:    facts,
			})
			assembly.lifetime = context.Background()

			assembly.tick()

			if enumerator.count() != test.wantLists {
				t.Fatalf("enumerations = %d, want %d (facts %#v)", enumerator.count(), test.wantLists, facts.Facts())
			}

			mu.Lock()

			defer mu.Unlock()

			for _, path := range paths {
				if strings.Contains(path, "mws") {
					t.Fatalf("controller-only request %q reached the device", path)
				}
			}

			if len(paths) == 0 {
				t.Fatal("the tick did not read the device facts")
			}
		})
	}
}
