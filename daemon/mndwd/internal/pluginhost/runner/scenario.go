package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Scenario describes one fake program run. StartDelayMs is real time and counts against
// the host's real start timeout. Output delays are relative to the preceding output
// event; the exit delay is relative to the last output event.
type Scenario struct {
	Program      string           `json:"program"`
	StartDelayMs int64            `json:"startDelayMs,omitempty"`
	Output       []ScenarioOutput `json:"output,omitempty"`
	Exit         *ScenarioExit    `json:"exit,omitempty"`
	NotFound     bool             `json:"notFound,omitempty"`
	Events       json.RawMessage  `json:"events,omitempty"`
	EventRing    json.RawMessage  `json:"ring,omitempty"`
}

// ScenarioOutput is one delayed stdout or stderr write.
type ScenarioOutput struct {
	AfterMs int64  `json:"afterMs"`
	Stdout  string `json:"stdout,omitempty"`
	Stderr  string `json:"stderr,omitempty"`
}

// ScenarioExit is an exit delayed after the last output event.
type ScenarioExit struct {
	AfterMs int64 `json:"afterMs"`
	Code    int   `json:"code"`
}

// ReadScenarios loads all JSON scenarios in a directory, indexed by program name.
func ReadScenarios(directory string) (map[string]Scenario, error) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return nil, fmt.Errorf("runner: read scenario directory: %w", err)
	}

	scenarios := make(map[string]Scenario)

	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}

		path := filepath.Join(directory, entry.Name())
		scenario, err := readScenario(path)
		if err != nil {
			return nil, err
		}

		if _, exists := scenarios[scenario.Program]; exists {
			return nil, fmt.Errorf("runner: more than one scenario for program %q", scenario.Program)
		}

		scenarios[scenario.Program] = scenario
	}

	if len(scenarios) == 0 {
		return nil, fmt.Errorf("runner: scenario directory %q contains no JSON scenarios", directory)
	}

	return scenarios, nil
}

func readScenario(path string) (Scenario, error) {
	file, err := os.Open(path)
	if err != nil {
		return Scenario{}, fmt.Errorf("runner: open scenario %q: %w", path, err)
	}

	defer func() {
		_ = file.Close()
	}()

	decoder := json.NewDecoder(file)

	decoder.DisallowUnknownFields()

	var scenario Scenario

	if err := decoder.Decode(&scenario); err != nil {
		return Scenario{}, fmt.Errorf("runner: decode scenario %q: %w", path, err)
	}

	var extra any

	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			return Scenario{}, fmt.Errorf("runner: scenario %q has trailing JSON", path)
		}

		return Scenario{}, fmt.Errorf("runner: decode scenario %q: %w", path, err)
	}

	if err := validateScenario(scenario); err != nil {
		return Scenario{}, fmt.Errorf("runner: invalid scenario %q: %w", path, err)
	}

	return scenario, nil
}

func validateScenario(scenario Scenario) error {
	if strings.TrimSpace(scenario.Program) == "" {
		return errors.New("program is required")
	}

	if !validDelay(scenario.StartDelayMs) {
		return errors.New("startDelayMs must be a non-negative duration")
	}

	if scenario.NotFound && (len(scenario.Output) != 0 || scenario.Exit != nil) {
		return errors.New("notFound cannot be combined with output or exit")
	}

	var scheduledMs int64

	for index, output := range scenario.Output {
		if !validDelay(output.AfterMs) {
			return fmt.Errorf("output[%d].afterMs must be a non-negative duration", index)
		}

		if scheduledMs > maxDurationMilliseconds-output.AfterMs {
			return fmt.Errorf("output[%d] exceeds the maximum scenario duration", index)
		}

		scheduledMs += output.AfterMs
	}

	if scenario.Exit != nil && !validDelay(scenario.Exit.AfterMs) {
		return errors.New("exit.afterMs must be a non-negative duration")
	}

	if scenario.Exit != nil && scheduledMs > maxDurationMilliseconds-scenario.Exit.AfterMs {
		return errors.New("exit exceeds the maximum scenario duration")
	}

	return nil
}

func validDelay(milliseconds int64) bool {
	return milliseconds >= 0 && milliseconds <= maxDurationMilliseconds
}

const maxDurationMilliseconds = (1<<63 - 1) / int64(time.Millisecond)
