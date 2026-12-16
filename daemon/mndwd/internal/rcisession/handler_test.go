package rcisession

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/model"
)

func TestHandlerCapabilityProjectsSafeManagerStates(t *testing.T) {
	store := &testServiceStore{document: model.Document{Controller: &model.TokenRecord{Token: "secret", Support: model.SupportSupported}}}
	service := newTestService(t, ServiceConfig{Store: store})

	service.SessionManager().ApplyEnumeration([]enumeration.Member{
		{Identity: "bad", Name: "Bad", MAC: "aa:bb:cc:dd:ee:01", FQDN: "bad.keenetic.io"},
		{Identity: "good", Name: "Good", IP: "192.0.2.1", MAC: "aa:bb:cc:dd:ee:02", FQDN: "good.keenetic.io", FQDNCertificateValid: true, AuthTokenCapable: true},
	})

	handler := NewHandler(service, serviceTestControllerTester{})
	mux := http.NewServeMux()

	handler.Register(mux)

	request := httptest.NewRequest(http.MethodGet, "/api/mndw/rci-session/capability", nil)

	request.Header.Set("X-Mndw-Csrf", "1")

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	if response.Code != http.StatusOK || strings.Contains(response.Body.String(), "secret") {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}

	var body map[string]any

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
}

func TestHandlerCapabilityReportsTokenlessMode(t *testing.T) {
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, EnabledStore: &testEnabledStore{enabled: true, set: true}, AuthModeSource: testAuthModeSource{mode: AuthModeNone}})
	response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodGet, "/api/mndw/rci-session/capability", "", true)
	var body struct {
		Controller ControllerCapability `json:"controller"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}

	if response.Code != http.StatusOK || body.Controller.Support != model.SupportSupported || body.Controller.Auth != AuthModeNone || !body.Controller.Enabled || body.Controller.LastCheckedAt != nil {
		t.Fatalf("status=%d controller=%#v body=%s", response.Code, body.Controller, response.Body.String())
	}
}

func TestHandlerCapabilityReportsNeedsToken(t *testing.T) {
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, EnabledStore: &testEnabledStore{enabled: true, set: true}, AuthModeSource: testAuthModeSource{mode: AuthModeToken}})
	response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodGet, "/api/mndw/rci-session/capability", "", true)
	var body struct {
		Controller ControllerCapability `json:"controller"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}

	if response.Code != http.StatusOK || body.Controller.Support != model.SupportNeedsToken || body.Controller.Auth != AuthModeToken || !body.Controller.Enabled {
		t.Fatalf("status=%d controller=%#v body=%s", response.Code, body.Controller, response.Body.String())
	}
}

func TestHandlerCapabilityReprobesUnknownMode(t *testing.T) {
	service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, EnabledStore: &testEnabledStore{enabled: true, set: true}, AuthModeSource: &sequenceAuthModeSource{modes: []AuthMode{AuthModeUnknown, AuthModeNone}}})
	handler := NewHandler(service, serviceTestControllerTester{})
	mux := http.NewServeMux()

	handler.Register(mux)

	for index, want := range []AuthMode{AuthModeUnknown, AuthModeNone} {
		request := httptest.NewRequest(http.MethodGet, "/api/mndw/rci-session/capability", nil)

		request.Header.Set("X-Mndw-Csrf", "1")

		response := httptest.NewRecorder()

		mux.ServeHTTP(response, request)

		var body struct {
			Controller ControllerCapability `json:"controller"`
		}

		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}

		if response.Code != http.StatusOK || body.Controller.Auth != want {
			t.Fatalf("request %d: status=%d auth=%q want=%q body=%s", index, response.Code, body.Controller.Auth, want, response.Body.String())
		}
	}
}

func TestHandlerPutEnabled(t *testing.T) {
	tests := []struct {
		name       string
		mode       AuthMode
		tester     ControllerTester
		body       string
		csrf       bool
		wantStatus int
		wantCode   string
		wantResult string
	}{
		{name: "CSRF missing", mode: AuthModeNone, body: `{"enabled":true}`, wantStatus: http.StatusForbidden, wantCode: "CSRF_REQUIRED"},
		{name: "token mode", mode: AuthModeToken, body: `{"enabled":true}`, csrf: true, wantStatus: http.StatusConflict, wantCode: "RCI_AUTH_MODE_MISMATCH"},
		{name: "none valid", mode: AuthModeNone, tester: serviceTestControllerTester{}, body: `{"enabled":true}`, csrf: true, wantStatus: http.StatusOK, wantResult: "enabled"},
		{name: "none unreachable", mode: AuthModeNone, tester: serviceTestTesterFunc(func(context.Context, string) (ControllerVerdict, error) { return ControllerUnreachable, nil }), body: `{"enabled":true}`, csrf: true, wantStatus: http.StatusBadGateway, wantCode: "RCI_DEVICE_UNREACHABLE"},
		{name: "disabled", mode: AuthModeNone, body: `{"enabled":false}`, csrf: true, wantStatus: http.StatusOK, wantResult: "disabled"},
		{name: "extra field", mode: AuthModeNone, body: `{"enabled":true,"extra":1}`, csrf: true, wantStatus: http.StatusBadRequest, wantCode: "BAD_REQUEST"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			service := newTestService(t, ServiceConfig{Store: &testServiceStore{}, EnabledStore: &testEnabledStore{}, AuthModeSource: testAuthModeSource{mode: test.mode}})
			response := serveHandlerRequest(t, service, test.tester, http.MethodPut, "/api/mndw/rci-session/enabled", test.body, test.csrf)

			if response.Code != test.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", response.Code, test.wantStatus, response.Body.String())
			}

			if test.wantCode != "" && !strings.Contains(response.Body.String(), test.wantCode) {
				t.Fatalf("body=%s want code %q", response.Body.String(), test.wantCode)
			}

			if test.wantResult != "" && !strings.Contains(response.Body.String(), `"result":"`+test.wantResult+`"`) {
				t.Fatalf("body=%s want result %q", response.Body.String(), test.wantResult)
			}
		})
	}
}

func serveHandlerRequest(t *testing.T, service *Service, tester ControllerTester, method, path, body string, csrf bool) *httptest.ResponseRecorder {
	t.Helper()

	handler := NewHandler(service, tester)
	mux := http.NewServeMux()

	handler.Register(mux)

	request := httptest.NewRequest(method, path, strings.NewReader(body))

	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}

	if csrf {
		request.Header.Set("X-Mndw-Csrf", "1")
	}

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	return response
}

func TestHandlerRemovedExtenderRoutesReturnNotFound(t *testing.T) {
	handler := NewHandler(newTestService(t, ServiceConfig{Store: &testServiceStore{}, Enumerator: serviceTestEnumerator{}}), serviceTestControllerTester{})
	mux := http.NewServeMux()

	handler.Register(mux)

	for _, test := range []struct {
		method string
		path   string
		body   string
	}{
		{method: http.MethodGet, path: "/api/mndw/rci-session/extenders"},
		{method: http.MethodPost, path: "/api/mndw/rci-session/extenders"},
		{method: http.MethodDelete, path: "/api/mndw/rci-session/extenders"},
		{method: http.MethodPost, path: "/api/mndw/rci-session/extenders/provision", body: `{"username":"admin"}`},
		{method: http.MethodDelete, path: "/api/mndw/rci-session/extenders/provision"},
	} {
		t.Run(test.method+" "+test.path, func(t *testing.T) {
			request := httptest.NewRequest(test.method, test.path, strings.NewReader(test.body))

			request.Header.Set("X-Mndw-Csrf", "1")

			response := httptest.NewRecorder()

			mux.ServeHTTP(response, request)

			if response.Code != http.StatusNotFound {
				t.Fatalf("%s %s status = %d, want 404", test.method, test.path, response.Code)
			}
		})
	}
}

func TestHandlerLogsControllerDeleteFailure(t *testing.T) {
	var output bytes.Buffer

	service := newTestService(t, ServiceConfig{
		Store:  &testServiceStore{deleteErr: errors.New("delete failed")},
		Logger: slog.New(slog.NewJSONHandler(&output, nil)),
	})
	response := serveHandlerRequest(t, service, serviceTestControllerTester{}, http.MethodDelete, "/api/mndw/rci-session/controller", "", true)

	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500; body=%s", response.Code, response.Body.String())
	}

	assertHandlerLogRecord(t, output.Bytes(), "request error")
}

func TestHandlerLogsResponseEncodingFailure(t *testing.T) {
	var output bytes.Buffer

	service := newTestService(t, ServiceConfig{
		Store:  &testServiceStore{},
		Logger: slog.New(slog.NewJSONHandler(&output, nil)),
	})
	handler := NewHandler(service, serviceTestControllerTester{})
	mux := http.NewServeMux()

	handler.Register(mux)

	request := httptest.NewRequest(http.MethodGet, "/api/mndw/rci-session/capability", nil)

	request.Header.Set("X-Mndw-Csrf", "1")

	mux.ServeHTTP(errorResponseWriter{header: http.Header{}}, request)

	assertHandlerLogRecord(t, output.Bytes(), "failed to encode response body")
}

func assertHandlerLogRecord(t *testing.T, data []byte, message string) {
	t.Helper()

	decoder := json.NewDecoder(bytes.NewReader(data))

	for {
		var record map[string]any

		err := decoder.Decode(&record)
		if errors.Is(err, io.EOF) {
			t.Fatalf("no %q log record in %q", message, data)
		}

		if err != nil {
			t.Fatalf("decode log record %q: %v", data, err)
		}

		if record["msg"] != message {
			continue
		}

		if record["level"] != slog.LevelError.String() {
			t.Fatalf("log record = %#v, want level %s", record, slog.LevelError)
		}

		return
	}
}

type errorResponseWriter struct {
	header http.Header
}

func (w errorResponseWriter) Header() http.Header       { return w.header }
func (w errorResponseWriter) WriteHeader(int)           {}
func (w errorResponseWriter) Write([]byte) (int, error) { return 0, errors.New("write failed") }

type serviceTestEnumerator struct{}

func (serviceTestEnumerator) List(context.Context) ([]enumeration.Member, error) { return nil, nil }
func (serviceTestEnumerator) Invalidate()                                        {}
func (serviceTestEnumerator) Status() enumeration.CacheStatus                    { return enumeration.CacheStatus{} }
