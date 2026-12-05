package testhost

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type controlTestClock struct {
	now   time.Time
	steps []time.Duration
}

func (clock *controlTestClock) Now() time.Time { return clock.now }

func (clock *controlTestClock) Step(delta time.Duration) error {
	clock.steps = append(clock.steps, delta)
	clock.now = clock.now.Add(delta)

	return nil
}

func TestControlRouteValidatesInput(t *testing.T) {
	for _, test := range []struct {
		name       string
		method     string
		body       string
		status     int
		wantNowMS  string
		wantStepMS int64
		stepCount  int
	}{
		{name: "method", method: http.MethodGet, body: `{}`, status: http.StatusMethodNotAllowed},
		{name: "negative", method: http.MethodPost, body: `{"advanceMs":-1}`, status: http.StatusBadRequest},
		{name: "unknown field", method: http.MethodPost, body: `{"advanceMs":1,"x":1}`, status: http.StatusBadRequest},
		{name: "trailing object", method: http.MethodPost, body: `{"advanceMs":1} {}`, status: http.StatusBadRequest},
		{name: "oversized body", method: http.MethodPost, body: `{"advanceMs":1` + strings.Repeat(" ", 1024) + `}`, status: http.StatusBadRequest},
		{name: "missing field", method: http.MethodPost, body: `{}`, status: http.StatusBadRequest},
		{name: "lowercase field", method: http.MethodPost, body: `{"advancems":1}`, status: http.StatusBadRequest},
		{name: "uppercase field", method: http.MethodPost, body: `{"ADVANCEMS":1}`, status: http.StatusBadRequest},
		{name: "valid", method: http.MethodPost, body: `{"advanceMs":25}`, status: http.StatusOK, wantNowMS: `{"nowMs":25}`, wantStepMS: 25, stepCount: 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			clock := &controlTestClock{now: time.Unix(0, 0).UTC()}
			handler := ControlHandler(clock)
			request := httptest.NewRequest(test.method, ControlPath, strings.NewReader(test.body))
			response := httptest.NewRecorder()

			handler.ServeHTTP(response, request)

			if response.Code != test.status {
				t.Fatalf("status = %d, want %d; body=%q", response.Code, test.status, response.Body.String())
			}

			if test.wantNowMS != "" && strings.TrimSpace(response.Body.String()) != test.wantNowMS {
				t.Fatalf("body = %q, want %s", response.Body.String(), test.wantNowMS)
			}

			if len(clock.steps) != test.stepCount {
				t.Fatalf("step calls = %v, want %d calls", clock.steps, test.stepCount)
			}

			if test.wantStepMS > 0 && clock.steps[0] != time.Duration(test.wantStepMS)*time.Millisecond {
				t.Fatalf("step = %s, want %dms", clock.steps[0], test.wantStepMS)
			}
		})
	}
}
