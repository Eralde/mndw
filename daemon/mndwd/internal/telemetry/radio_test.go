package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	rci "mndw.local/rci"
)

func TestRadioSamplerBatchesBothRadiosAndConvertsToMillicelsius(t *testing.T) {
	client, err := rci.New(rci.TransportFunc(func(ctx context.Context, request []byte) (rci.Response, error) {
		deadline, ok := ctx.Deadline()

		if !ok || time.Until(deadline) > radioRequestTimeout {
			t.Fatalf("RCI request deadline = %v, want a bound of at most %s", deadline, radioRequestTimeout)
		}

		var queries []map[string]json.RawMessage

		if err := json.Unmarshal(request, &queries); err != nil {
			t.Fatalf("decode RCI request: %v", err)
		}

		if len(queries) != 2 || interfaceName(queries[0]) != "WifiMaster0" || interfaceName(queries[1]) != "WifiMaster1" {
			t.Fatalf("RCI request = %s, want one ordered batch for both radios", request)
		}

		body := `[{"show":{"interface":{"id":"WifiMaster0","temperature":48}}},` +
			`{"show":{"interface":{"id":"WifiMaster1","temperature":51.5}}}]`

		return rci.Response{Status: 200, Body: []byte(body)}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}

	values, err := NewRadioSampler(client).Poll(context.Background())
	if err != nil {
		t.Fatalf("Poll() error = %v", err)
	}

	if len(values) != 2 || !values[0].Known || values[0].V != 48000 || !values[1].Known || values[1].V != 51500 {
		t.Fatalf("Poll() = %#v, want [48000, 51500] millicelsius", values)
	}
}

func TestRadioSamplerTreatsMissingTemperatureAsUnknown(t *testing.T) {
	values := pollRadioResponse(t, `[{"show":{"interface":{"id":"WifiMaster0"}}},`+
		`{"show":{"interface":{"id":"WifiMaster1","temperature":42}}}]`)

	if values[0].Known || !values[1].Known || values[1].V != 42000 {
		t.Fatalf("Poll() = %#v, want first radio unknown and second at 42000", values)
	}
}

func TestRadioSamplerTreatsOneRadioErrorAsUnknown(t *testing.T) {
	values := pollRadioResponse(t, `[{"show":{"interface":{"id":"WifiMaster0","temperature":44}}},`+
		`{"status":[{"status":"error","message":"no such interface"}]}]`)

	if !values[0].Known || values[0].V != 44000 || values[1].Known {
		t.Fatalf("Poll() = %#v, want first radio at 44000 and second unknown", values)
	}
}

func TestRadioSamplerRejectsNonNumericAndOutOfRangeTemperatures(t *testing.T) {
	for _, test := range []struct {
		name        string
		temperature string
	}{
		{name: "string", temperature: `"48"`},
		{name: "null", temperature: `null`},
		{name: "below range", temperature: `-40.1`},
		{name: "above range", temperature: `150.1`},
	} {
		t.Run(test.name, func(t *testing.T) {
			response := fmt.Sprintf(`[{"show":{"interface":{"temperature":%s}}},`+
				`{"show":{"interface":{"temperature":48}}}]`, test.temperature)
			values := pollRadioResponse(t, response)

			if values[0].Known || !values[1].Known || values[1].V != 48000 {
				t.Fatalf("Poll() = %#v, want first radio unknown and second at 48000", values)
			}
		})
	}
}

func TestRadioSamplerTransportErrorMakesBothRadiosUnknown(t *testing.T) {
	client, err := rci.New(rci.TransportFunc(func(context.Context, []byte) (rci.Response, error) {
		return rci.Response{}, errors.New("router unavailable")
	}))
	if err != nil {
		t.Fatal(err)
	}

	values, err := NewRadioSampler(client).Poll(context.Background())
	if err == nil || len(values) != 2 || values[0].Known || values[1].Known {
		t.Fatalf("Poll() = %#v, %v; want two unknown radios and an error", values, err)
	}
}

func TestRadioSamplerHonorsCallerDeadline(t *testing.T) {
	client, err := rci.New(rci.TransportFunc(func(ctx context.Context, _ []byte) (rci.Response, error) {
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 100*time.Millisecond {
			t.Fatalf("RCI request deadline = %v, want caller's short deadline", deadline)
		}

		<-ctx.Done()

		return rci.Response{}, ctx.Err()
	}))
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	values, err := NewRadioSampler(client).Poll(ctx)
	if !errors.Is(err, context.DeadlineExceeded) || len(values) != 2 || values[0].Known || values[1].Known {
		t.Fatalf("Poll() = %#v, %v; want caller deadline error and two unknown radios", values, err)
	}
}

func pollRadioResponse(t *testing.T, body string) []Value {
	t.Helper()

	client, err := rci.New(rci.TransportFunc(func(context.Context, []byte) (rci.Response, error) {
		return rci.Response{Status: 200, Body: []byte(body)}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}

	values, err := NewRadioSampler(client).Poll(context.Background())
	if err != nil {
		t.Fatalf("Poll() error = %v", err)
	}

	return values
}

func interfaceName(query map[string]json.RawMessage) string {
	var show map[string]json.RawMessage

	if err := json.Unmarshal(query["show"], &show); err != nil {
		return ""
	}

	var iface map[string]json.RawMessage

	if err := json.Unmarshal(show["interface"], &iface); err != nil {
		return ""
	}

	var name string

	if err := json.Unmarshal(iface["name"], &name); err != nil {
		return ""
	}

	return name
}
