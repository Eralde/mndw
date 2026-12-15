package persistent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"mndw.local/rci"
)

const powerReadInterval = time.Minute

type PowerState struct {
	Value     *int `json:"value,omitempty"`
	Available bool `json:"available"`
}

func parseInterfacePower(raw json.RawMessage, interfaceName string) (PowerState, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return PowerState{}, fmt.Errorf("interface response is empty")
	}

	var interfaces map[string]json.RawMessage

	if err := json.Unmarshal(raw, &interfaces); err != nil {
		if _, ok := err.(*json.SyntaxError); ok {
			return PowerState{}, fmt.Errorf("parse interface response: %w", err)
		}

		return unknownPower(), nil
	}

	interfaceRaw, ok := interfaces[interfaceName]

	if !ok {
		return unknownPower(), nil
	}

	var fields map[string]json.RawMessage

	if err := json.Unmarshal(interfaceRaw, &fields); err != nil {
		return unknownPower(), nil
	}

	if fields == nil {
		return unknownPower(), nil
	}

	powerRaw, ok := fields["power"]

	if !ok {
		// The device omits this field at its confirmed 100% default.
		return availablePower(100), nil
	}

	value, ok := parsePowerValue(powerRaw)

	if !ok {
		return unknownPower(), nil
	}

	return availablePower(value), nil
}

func parsePowerValue(raw json.RawMessage) (int, bool) {
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))

	decoder.UseNumber()

	if err := decoder.Decode(&value); err != nil {
		return 0, false
	}

	switch value := value.(type) {
	case string:
		parsed, err := strconv.Atoi(strings.TrimSpace(value))

		if err != nil || parsed < 0 || parsed > 100 {
			return 0, false
		}

		return parsed, true
	case json.Number:
		parsed, err := strconv.ParseFloat(string(value), 64)

		if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) || parsed != math.Trunc(parsed) || parsed < 0 || parsed > 100 {
			return 0, false
		}

		return int(parsed), true
	default:
		return 0, false
	}
}

func availablePower(value int) PowerState {
	return PowerState{Value: intPointer(value), Available: true}
}

func unknownPower() PowerState {
	return PowerState{Available: true}
}

func unavailablePower(previous PowerState) PowerState {
	return PowerState{Value: cloneIntPointer(previous.Value), Available: false}
}

func intPointer(value int) *int {
	return &value
}

func cloneIntPointer(value *int) *int {
	if value == nil {
		return nil
	}

	copy := *value

	return &copy
}

func (c *Client) pollInterfacePower(ctx context.Context, requester Requester, target Target, at time.Time) bool {
	client, err := rci.New(RCITransport(requester, nil))
	if err != nil {
		c.applyPowerFailure(ctx, target, at, err)

		return false
	}

	responses, err := client.ExecuteMany(ctx,
		rci.Q("show.sc.interface", map[string]any{"name": Radio2G}),
		rci.Q("show.sc.interface", map[string]any{"name": Radio5G}),
	)
	if err != nil {
		c.applyPowerFailure(ctx, target, at, err)

		return false
	}

	var radios [2]*PowerState

	for index, interfaceName := range RadioInterfaces() {
		if index >= len(responses) || responses[index] == nil {
			continue
		}

		state, parseErr := parseInterfacePower(responses[index], interfaceName)

		if parseErr == nil {
			radios[index] = &state
		}
	}

	c.store.applyPowerRead(target.Identity, at, radios, true)

	return true
}

func (c *Client) applyPowerFailure(ctx context.Context, target Target, at time.Time, err error) {
	if ctx.Err() != nil || errors.Is(err, ErrNoSession) || isConnectionFailure(err) {
		return
	}

	c.store.applyPowerRead(target.Identity, at, [2]*PowerState{}, false)
}
