package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	rci "mndw.local/rci"
)

const radioRequestTimeout = 5 * time.Second

type RadioSampler struct {
	client *rci.Client
}

// NewRadioSampler reads both Wi-Fi radio temperatures through one RCI batch.
func NewRadioSampler(client *rci.Client) *RadioSampler {
	return &RadioSampler{client: client}
}

// Poll returns WifiMaster0 and WifiMaster1 temperatures in millicelsius.
func (s *RadioSampler) Poll(ctx context.Context) ([]Value, error) {
	unknown := []Value{{}, {}}

	if s == nil || s.client == nil {
		return unknown, errors.New("telemetry RCI client is unavailable")
	}

	requestCtx, cancel := context.WithTimeout(ctx, radioRequestTimeout)

	defer cancel()

	responses, _, err := s.client.ExecuteRaw(requestCtx,
		rci.Query{Path: "show.interface", Data: map[string]string{"name": "WifiMaster0"}, Raw: true},
		rci.Query{Path: "show.interface", Data: map[string]string{"name": "WifiMaster1"}, Raw: true},
	)
	if err != nil {
		return unknown, fmt.Errorf("read Wi-Fi radio temperatures: %w", err)
	}

	values := []Value{{}, {}}

	for index := range values {
		if index < len(responses) {
			values[index] = radioTemperature(responses[index])
		}
	}

	return values, nil
}

func radioTemperature(raw json.RawMessage) Value {
	var envelope map[string]json.RawMessage

	if err := json.Unmarshal(raw, &envelope); err != nil {
		return Value{}
	}

	var show map[string]json.RawMessage

	if err := json.Unmarshal(envelope["show"], &show); err != nil {
		return Value{}
	}

	var record map[string]json.RawMessage

	if err := json.Unmarshal(show["interface"], &record); err != nil {
		return Value{}
	}

	rawTemperature, ok := record["temperature"]

	if !ok {
		return Value{}
	}

	var decoded any

	if err := json.Unmarshal(rawTemperature, &decoded); err != nil {
		return Value{}
	}

	celsius, ok := decoded.(float64)

	if !ok || math.IsNaN(celsius) || math.IsInf(celsius, 0) {
		return Value{}
	}

	if celsius < -40 || celsius > 150 {
		return Value{}
	}

	return Value{Known: true, V: celsius * 1000}
}
