package service

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"mndw.local/rcisock"
	"mws-page/internal/config"
	"mws-page/internal/persistent"
)

type writeSource struct {
	mu          sync.Mutex
	target      bool
	diagnostics persistent.Diagnostics
	response    persistent.Response
	err         error
	requests    []persistent.Request
	nodeIDs     []string
	events      []string
	entered     chan struct{}
	release     chan struct{}
}

func (source *writeSource) Run(context.Context) {}

func (source *writeSource) Snapshot() []persistent.Session { return nil }

func (source *writeSource) Diagnostics() persistent.Diagnostics { return source.diagnostics }

func (source *writeSource) HasTarget(string) bool { return source.target }

func (source *writeSource) Send(ctx context.Context, nodeID string, request persistent.Request) (persistent.Response, error) {
	source.mu.Lock()

	source.requests = append(source.requests, request)
	source.nodeIDs = append(source.nodeIDs, nodeID)
	source.events = append(source.events, "send")
	response, err := source.response, source.err
	entered, release := source.entered, source.release

	source.mu.Unlock()

	if entered != nil {
		select {
		case entered <- struct{}{}:
		default:
		}
	}

	if release != nil {
		select {
		case <-release:
		case <-ctx.Done():
			return persistent.Response{}, ctx.Err()
		}
	}

	return response, err
}

func (source *writeSource) RefreshPower(_ context.Context, identity string) {
	source.mu.Lock()

	defer source.mu.Unlock()

	source.events = append(source.events, "refresh:"+identity)
}

func (source *writeSource) snapshot() ([]persistent.Request, []string, []string) {
	source.mu.Lock()

	defer source.mu.Unlock()

	return append([]persistent.Request(nil), source.requests...), append([]string(nil), source.nodeIDs...), append([]string(nil), source.events...)
}

func (source *writeSource) setResponse(response persistent.Response, err error) {
	source.mu.Lock()

	defer source.mu.Unlock()

	source.response, source.err = response, err
}

func TestWriteSetPowerBuildsExactSetAndSaveBatch(t *testing.T) {
	source := &writeSource{
		target: true,
		response: persistent.Response{Status: 200, Body: []byte(`{
			"0":{"interface":{"power":{"status":[{"status":"message","code":"31261672","ident":"Network::Interface::Mtk::WifiMaster","message":"set"}]}}},
			"1":{"system":{"configuration":{"save":{"status":[{"status":"message","code":"8912996","ident":"Core::System::StartupConfig","message":"saving"}]}}}}
		}`)},
	}
	service := New(config.Config{}, WithSource(source))

	result, err := service.Write(context.Background(), WriteRequest{
		Operation: `wifi.set-power`,
		NodeID:    `cid-1`,
		Params:    []byte(`{"interface":"WifiMaster0","power":75,"persist":true}`),
	})
	if err != nil {
		t.Fatal(err)
	}

	if !result.OK || len(result.Steps) != 2 || !result.Steps[0].OK || !result.Steps[1].OK {
		t.Fatalf(`result = %#v`, result)
	}

	if len(source.requests) != 1 {
		t.Fatalf(`requests = %#v`, source.requests)
	}

	want := `[{"interface":{"name":"WifiMaster0","power":75}},{"system":{"configuration":{"save":{}}}}]`

	if string(source.requests[0].Body) != want {
		t.Fatalf(`request body = %s, want %s`, source.requests[0].Body, want)
	}
}

func TestWriteSetPowerDefaultsPersistAndRejectsInvalidInput(t *testing.T) {
	source := &writeSource{target: true, response: persistent.Response{Status: 200, Body: []byte(`[{"interface":{"power":{"status":[{"status":"message"}]}}},{"system":{"configuration":{"save":{"status":[{"status":"message"}]}}}}]`)}}
	service := New(config.Config{}, WithSource(source))

	result, err := service.Write(context.Background(), WriteRequest{
		Operation: `wifi.set-power`,
		NodeID:    `cid-1`,
		Params:    []byte(`{"interface":"WifiMaster1","power":0}`),
	})
	if err != nil || !result.OK || len(source.requests) != 1 {
		t.Fatalf(`default persist result=%#v err=%v requests=%d`, result, err, len(source.requests))
	}

	for _, request := range []WriteRequest{
		{Operation: `unknown`, NodeID: `cid-1`, Params: []byte(`{}`)},
		{Operation: `wifi.set-power`, NodeID: `cid-1`, Params: []byte(`{"interface":"WifiMaster2","power":50}`)},
		{Operation: `wifi.set-power`, NodeID: `cid-1`, Params: []byte(`{"interface":"WifiMaster0","power":101}`)},
		{Operation: `wifi.set-power`, NodeID: `cid-1`, Params: []byte(`{"interface":"WifiMaster0","power":1,"extra":true}`)},
		{Operation: `wifi.set-power`, NodeID: `controller`, Params: []byte(`{"interface":"WifiMaster0","power":50}`)},
	} {
		_, err := service.Write(context.Background(), request)
		if err == nil {
			t.Fatalf(`Write(%#v) succeeded`, request)
		}

		var operationErr *OperationError

		if !errors.As(err, &operationErr) || operationErr.Status() != 400 {
			t.Fatalf(`Write(%#v) error = %v`, request, err)
		}
	}

	if len(source.requests) != 1 {
		t.Fatalf(`a refused write sent %d requests in all, want only the first`, len(source.requests))
	}
}

func TestWriteMapsTargetAndTransportFailures(t *testing.T) {
	t.Run(`unknown target`, func(t *testing.T) {
		source := &writeSource{}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationStatus(t, err, 400)
	})
	t.Run(`no session`, func(t *testing.T) {
		source := &writeSource{target: true, err: persistent.ErrNoSession}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationStatus(t, err, 503)
	})
	t.Run(`write rejected by remote code`, func(t *testing.T) {
		source := &writeSource{target: true, err: &rcisock.RemoteError{Code: `write-not-permitted`}}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationCode(t, err, `WRITE_NOT_PERMITTED`)
	})
	t.Run(`write permission phrase without remote code`, func(t *testing.T) {
		source := &writeSource{target: true, err: errors.New(`write not permitted`)}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationCode(t, err, `PERSISTENT_SESSION_UNAVAILABLE`)
	})
	t.Run(`write permission phrase with another remote code`, func(t *testing.T) {
		source := &writeSource{
			target: true,
			err:    fmt.Errorf(`write not permitted: %w`, &rcisock.RemoteError{Code: `busy`}),
		}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationCode(t, err, `PERSISTENT_SESSION_UNAVAILABLE`)
	})
	t.Run(`non-200`, func(t *testing.T) {
		source := &writeSource{target: true, response: persistent.Response{Status: 503, Body: []byte(`busy`)}}
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), validWriteRequest())

		assertOperationStatus(t, err, 502)
	})
}

func TestWriteRefreshesPowerAfterSuccess(t *testing.T) {
	source := &writeSource{
		target: true,
		response: persistent.Response{
			Status: 200,
			Body:   []byte(`[{"interface":{"power":{"status":[{"status":"message"}]}}}]`),
		},
	}
	service := New(config.Config{}, WithSource(source))

	if _, err := service.Write(context.Background(), validWriteRequest()); err != nil {
		t.Fatal(err)
	}

	if len(source.events) != 2 || source.events[0] != "send" || source.events[1] != "refresh:cid-1" {
		t.Fatalf("write events = %#v, want [send refresh:cid-1]", source.events)
	}
}

func TestWriteSkipsPowerRefreshOnFailure(t *testing.T) {
	for _, test := range []struct {
		name        string
		status      int
		err         error
		wantErrCode string
	}{
		{name: "non-200 response", status: 500, wantErrCode: "DEVICE_WRITE_FAILED"},
		{name: "transport error", err: persistent.ErrNoSession, wantErrCode: "PERSISTENT_SESSION_UNAVAILABLE"},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := &writeSource{
				target:   true,
				response: persistent.Response{Status: test.status},
				err:      test.err,
			}
			service := New(config.Config{}, WithSource(source))

			_, err := service.Write(context.Background(), validWriteRequest())
			var operationErr *OperationError

			if !errors.As(err, &operationErr) || operationErr.Code() != test.wantErrCode {
				t.Fatalf("Write() error = %v, want code %q", err, test.wantErrCode)
			}

			if len(source.events) != 1 || source.events[0] != "send" {
				t.Fatalf("write events = %#v, want [send]", source.events)
			}
		})
	}
}

func TestWriteRefreshesPowerBeforeUnwrapStatusFailure(t *testing.T) {
	source := &writeSource{
		target:   true,
		response: persistent.Response{Status: 200, Body: []byte(`{}`)},
	}
	service := New(config.Config{}, WithSource(source))

	_, err := service.Write(context.Background(), validWriteRequest())
	var operationErr *OperationError

	if !errors.As(err, &operationErr) || operationErr.Code() != "DEVICE_RESPONSE_INVALID" {
		t.Fatalf("Write() error = %v, want DEVICE_RESPONSE_INVALID", err)
	}

	if len(source.events) != 2 || source.events[0] != "send" || source.events[1] != "refresh:cid-1" {
		t.Fatalf("write events = %#v, want [send refresh:cid-1]", source.events)
	}
}

func TestWriteMapsResponseStepCountMismatchToInvalidResponse(t *testing.T) {
	for _, test := range []struct {
		name string
		body string
	}{
		{name: "more responses", body: `[{},{}]`},
		{name: "fewer responses", body: `[]`},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := &writeSource{
				target:   true,
				response: persistent.Response{Status: 200, Body: []byte(test.body)},
			}
			service := New(config.Config{}, WithSource(source))

			_, err := service.Write(context.Background(), validWriteRequest())

			assertOperationCode(t, err, `DEVICE_RESPONSE_INVALID`)
		})
	}
}

func validWriteRequest() WriteRequest {
	return WriteRequest{
		Operation: `wifi.set-power`,
		NodeID:    `cid-1`,
		Params:    []byte(`{"interface":"WifiMaster0","power":75,"persist":false}`),
	}
}

func assertOperationStatus(t *testing.T, err error, status int) {
	t.Helper()

	if err == nil {
		t.Fatalf(`error = nil, want status %d`, status)
	}

	var operationErr *OperationError

	if !errors.As(err, &operationErr) || operationErr.Status() != status {
		t.Fatalf(`error = %v, want status %d`, err, status)
	}
}

func assertOperationCode(t *testing.T, err error, code string) {
	t.Helper()

	if err == nil {
		t.Fatalf("error = nil, want code %q", code)
	}

	var operationErr *OperationError

	if !errors.As(err, &operationErr) || operationErr.Code() != code {
		t.Fatalf("error = %v, want code %q", err, code)
	}
}
