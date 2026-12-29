package guest

import (
	"context"
	"encoding/json"
	"net"
	"testing"

	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

type statusPayloadHistory struct{}

func (statusPayloadHistory) Close() error                                           { return nil }
func (statusPayloadHistory) WriteSamples(context.Context, string, []byte) error     { return nil }
func (statusPayloadHistory) WriteEvent(context.Context, string, []byte) error       { return nil }
func (statusPayloadHistory) Query(context.Context, string, []byte) ([]byte, error)  { return nil, nil }
func (statusPayloadHistory) Events(context.Context, string, []byte) ([]byte, error) { return nil, nil }
func (statusPayloadHistory) Status(context.Context) ([]byte, error) {
	return []byte(`{"enabled":true}`), nil
}

func historyCallError(t *testing.T, config Config, operation string, payload []byte) (string, string, string) {
	t.Helper()

	guestSide, hostSide := net.Pipe()

	if config.GateService == nil {
		config.GateService = func(string) error { return nil }
	}

	guest := New(config)
	guest.writer = newLaneWriter(guestSide)

	t.Cleanup(func() {
		guest.writer.close()

		_ = guestSide.Close()
		_ = hostSide.Close()
	})

	if err := guest.handleServiceCall(1, operation, nil, payload, nil); err != nil {
		t.Fatal(err)
	}

	answer, err := frame.DecodeFrame(hostSide)
	if err != nil {
		t.Fatal(err)
	}

	var got struct {
		Type    string `json:"t"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(answer.Header["t"], &got.Type); err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(answer.Header["code"], &got.Code); err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(answer.Header["message"], &got.Message); err != nil {
		t.Fatal(err)
	}

	if got.Type != "err" {
		t.Fatalf("history call answer = %+v, want error", got)
	}

	return got.Type, got.Code, got.Message
}

func TestHistoryStatusRejectsPayload(t *testing.T) {
	typeName, code, message := historyCallError(t, Config{History: statusPayloadHistory{}, HistoryDeclared: true}, "history.status", []byte(`{}`))

	if typeName != "err" || code != "bad_request" || message != "history.status does not accept a payload" {
		t.Fatalf("history.status answer = %s %s %q, want bad_request payload rejection", typeName, code, message)
	}
}

func TestHistoryWithoutDeclaredSeriesNamesManifestReason(t *testing.T) {
	typeName, code, message := historyCallError(t, Config{}, "history.status", nil)

	if typeName != "err" || code != "not_permitted" || message != "manifest declares no history series" {
		t.Fatalf("history.status answer = %s %s %q, want manifest declaration reason", typeName, code, message)
	}
}

func TestHistoryDeclaredWithoutSocketReturnsBusy(t *testing.T) {
	typeName, code, message := historyCallError(t, Config{HistoryDeclared: true}, "history.status", nil)

	if typeName != "err" || code != "busy" || message != "history socket is unavailable" {
		t.Fatalf("history.status answer = %s %s %q, want unavailable socket", typeName, code, message)
	}
}

var _ services.HistoryService = statusPayloadHistory{}
