package persistent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"mndw.local/rci"
	"mndw.local/rcisock"
)

type powerRequesterFunc func(context.Context, Request) (Response, error)

func (requester powerRequesterFunc) Do(ctx context.Context, request Request) (Response, error) {
	return requester(ctx, request)
}

func TestParseInterfacePowerReadsStringPowerAndMissingAs100(t *testing.T) {
	results := loadInterfacePowerFixture(t)

	first, err := rci.Extract(results[0], "show.sc.interface")
	if err != nil {
		t.Fatal(err)
	}

	second, err := rci.Extract(results[1], "show.sc.interface")
	if err != nil {
		t.Fatal(err)
	}

	firstPower, err := parseInterfacePower(first, "WifiMaster0")
	if err != nil {
		t.Fatal(err)
	}

	secondPower, err := parseInterfacePower(second, "WifiMaster1")
	if err != nil {
		t.Fatal(err)
	}

	assertPower(t, firstPower, 75, true)
	assertPower(t, secondPower, 100, true)
}

func TestParseInterfacePowerTreatsMissingInterfaceAsUnknown(t *testing.T) {
	for _, raw := range []string{`{}`, `{"WifiMaster0":null}`, `{"WifiMaster0":"unexpected"}`} {
		power, err := parseInterfacePower(json.RawMessage(raw), "WifiMaster0")
		if err != nil {
			t.Fatalf("parseInterfacePower(%s) error = %v", raw, err)
		}

		assertUnknownPower(t, power)
	}
}

func TestParseInterfacePowerReturnsUnknownForInvalidPower(t *testing.T) {
	for _, raw := range []string{
		`{"WifiMaster0":{"power":""}}`,
		`{"WifiMaster0":{"power":"not-a-number"}}`,
		`{"WifiMaster0":{"power":"7.5"}}`,
		`{"WifiMaster0":{"power":-1}}`,
		`{"WifiMaster0":{"power":101}}`,
		`{"WifiMaster0":{"power":true}}`,
	} {
		power, err := parseInterfacePower(json.RawMessage(raw), "WifiMaster0")
		if err != nil {
			t.Fatalf("parseInterfacePower(%s) error = %v", raw, err)
		}

		assertUnknownPower(t, power)
	}
}

func TestUnknownPowerHasDistinctWireValue(t *testing.T) {
	encoded, err := json.Marshal(unknownPower())
	if err != nil {
		t.Fatal(err)
	}

	if string(encoded) != `{"value":null,"available":true}` {
		t.Fatalf("unknown power JSON = %s", encoded)
	}
}

func TestParseInterfacePowerAcceptsNumericPower(t *testing.T) {
	power, err := parseInterfacePower(json.RawMessage(`{"WifiMaster0":{"power":42}}`), "WifiMaster0")
	if err != nil {
		t.Fatal(err)
	}

	assertPower(t, power, 42, true)
}

func TestParseInterfacePowerRejectsInvalidJSON(t *testing.T) {
	if _, err := parseInterfacePower(json.RawMessage(`{`), "WifiMaster0"); err == nil {
		t.Fatal("parseInterfacePower invalid JSON error = nil")
	}
}

func TestUnavailablePowerPreservesPreviousValue(t *testing.T) {
	previous := availablePower(75)
	power := unavailablePower(previous)

	assertPower(t, power, 75, false)
}

func TestPollInterfacePowerIgnoresOwnFailures(t *testing.T) {
	t0 := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	for _, test := range []struct {
		name          string
		requestErr    error
		cancelContext bool
		wantAvailable bool
	}{
		{name: "no session", requestErr: fmt.Errorf("wrapped: %w", ErrNoSession), wantAvailable: true},
		{name: "closed connection", requestErr: rcisock.ErrClosed, wantAvailable: true},
		{name: "deadline exceeded", requestErr: context.DeadlineExceeded, wantAvailable: true},
		{name: "canceled context", cancelContext: true, wantAvailable: true},
		{name: "other failure", requestErr: errors.New("invalid power response"), wantAvailable: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := New(Config{Now: func() time.Time { return t0 }})

			if err := client.updateTargets([]Target{target}); err != nil {
				t.Fatal(err)
			}

			client.store.applyResult(target, rcisockOK(), nil)

			if !client.store.applyPowerRead(target.Identity, t0, [2]*PowerState{powerPointer(40), powerPointer(60)}, true) {
				t.Fatal("seed power state was not applied")
			}

			ctx, cancel := context.WithCancel(context.Background())

			defer cancel()

			if test.cancelContext {
				cancel()
			}

			requester := powerRequesterFunc(func(ctx context.Context, _ Request) (Response, error) {
				if test.cancelContext {
					return Response{}, ctx.Err()
				}

				return Response{}, test.requestErr
			})
			at := t0.Add(time.Minute)

			if client.pollInterfacePower(ctx, requester, target, at) {
				t.Fatal("pollInterfacePower() = true, want false")
			}

			assertStorePower(t, client.store, 40, 60, test.wantAvailable, test.wantAvailable)

			if !client.store.powerDue(target.Identity, at, time.Minute) {
				t.Fatal("failed power read stamped a successful-read time")
			}
		})
	}
}

func loadInterfacePowerFixture(t *testing.T) []json.RawMessage {
	t.Helper()

	body, err := os.ReadFile("testdata/show-sc-interface.json")
	if err != nil {
		t.Fatal(err)
	}

	var results []json.RawMessage

	if err := json.Unmarshal(body, &results); err != nil {
		t.Fatal(err)
	}

	return results
}

func assertPower(t *testing.T, state PowerState, value int, available bool) {
	t.Helper()

	if state.Available != available {
		t.Fatalf("power availability = %v, want %v", state.Available, available)
	}

	if state.Value == nil || *state.Value != value {
		t.Fatalf("power value = %v, want %d", state.Value, value)
	}
}

func assertUnknownPower(t *testing.T, state PowerState) {
	t.Helper()

	if state.Available != true || state.Value != nil {
		t.Fatalf("unknown power = %#v, want available with no value", state)
	}
}
