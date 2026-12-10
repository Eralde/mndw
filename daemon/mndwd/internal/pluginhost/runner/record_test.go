package runner_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/testhost"
)

// played is what a plugin saw of one run: its two streams and how it ended.
type played struct {
	stdout string
	stderr string
	exit   runner.Exit
}

// play starts traceroute and steps the fake clock through the scenario's delays, taking each line from the stream
// it is due on before the next step, so a recorder measures exactly the scenario's delays.
func play(t *testing.T, starter runner.Runner, clock *testhost.Clock, scenario runner.Scenario) played {
	t.Helper()

	process, err := starter.Start(runner.Program{Path: "traceroute", Argv0: "traceroute"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	stdout := readLines(process.Stdout())
	stderr := readLines(process.Stderr())
	var result played

	for _, output := range scenario.Output {
		stepClock(t, clock, time.Duration(output.AfterMs)*time.Millisecond)

		if output.Stdout != "" {
			result.stdout += receiveLine(t, stdout)
		} else {
			result.stderr += receiveLine(t, stderr)
		}
	}

	if scenario.Exit == nil {
		if err := process.Signal(runner.SignalTerm); err != nil {
			t.Fatalf("Signal: %v", err)
		}
	} else {
		stepClock(t, clock, time.Duration(scenario.Exit.AfterMs)*time.Millisecond)
	}

	result.exit = receiveExit(t, process)

	if err := process.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	return result
}

func readLines(file *os.File) <-chan string {
	lines := make(chan string, 16)

	go func() {
		reader := bufio.NewReader(file)

		for {
			line, err := reader.ReadString('\n')

			if line != "" {
				lines <- line
			}

			if err != nil {
				return
			}
		}
	}()

	return lines
}

func scenarioFile(t *testing.T, scenario runner.Scenario) string {
	t.Helper()

	data, err := json.Marshal(scenario)
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(t.TempDir(), "source.json")

	writeScenarioFile(t, path, string(data))

	return path
}

func recorder(t *testing.T, inner runner.Runner, directory string, clock runner.Clock) (runner.Runner, *bytes.Buffer) {
	t.Helper()

	var log bytes.Buffer

	return runner.NewRecorder(inner, runner.RecordConfig{Program: "traceroute", Dir: directory, Clock: clock, Log: &log}), &log
}

func readRecorded(t *testing.T, path string) runner.Scenario {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("recorded scenario: %v", err)
	}

	var scenario runner.Scenario

	if err := json.Unmarshal(data, &scenario); err != nil {
		t.Fatalf("decode %s: %v", data, err)
	}

	return scenario
}

func TestRecordedRunReplaysIdentically(t *testing.T) {
	source := runner.Scenario{
		Program: "traceroute",
		Output: []runner.ScenarioOutput{
			{AfterMs: 12, Stdout: " 1  192.168.1.1  0.412 ms  0.398 ms\n"},
			{AfterMs: 1040, Stderr: "traceroute: sendto: Network is unreachable\n"},
			{AfterMs: 3, Stdout: " 2  *  *\n"},
		},
		Exit: &runner.ScenarioExit{AfterMs: 5, Code: 1},
	}
	clock := testhost.NewClock()
	inner, err := runner.NewScriptedFile(scenarioFile(t, source), clock)
	if err != nil {
		t.Fatal(err)
	}

	directory := filepath.Join(t.TempDir(), "test", "scenarios")
	recording, log := recorder(t, inner, directory, clock)
	original := play(t, recording, clock, source)
	path := filepath.Join(directory, "traceroute-1.json")

	if recorded := readRecorded(t, path); !reflect.DeepEqual(recorded, source) {
		t.Fatalf("recorded scenario = %+v, want %+v", recorded, source)
	}

	if !strings.Contains(log.String(), path) {
		t.Fatalf("console %q does not name the saved file", log.String())
	}

	replayClock := testhost.NewClock()
	replay, err := runner.NewScriptedFile(path, replayClock)
	if err != nil {
		t.Fatalf("the scenario reader refused the recording: %v", err)
	}

	if again := play(t, replay, replayClock, source); !reflect.DeepEqual(again, original) {
		t.Fatalf("replay = %+v, want the recorded run %+v", again, original)
	}
}

func TestRecordedNotFoundRun(t *testing.T) {
	clock := testhost.NewClock()
	inner, err := runner.NewScriptedFile(scenarioFile(t, runner.Scenario{Program: "traceroute", NotFound: true}), clock)
	if err != nil {
		t.Fatal(err)
	}

	directory := t.TempDir()
	recording, _ := recorder(t, inner, directory, clock)

	if _, err := recording.Start(runner.Program{Path: "traceroute", Argv0: "traceroute"}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Start error = %v, want the runner's not-found error", err)
	}

	path := filepath.Join(directory, "traceroute-1.json")
	data, err := os.ReadFile(path)

	if err != nil || !strings.Contains(string(data), `"notFound": true`) {
		t.Fatalf("recorded %q (%v), want a notFound scenario", data, err)
	}

	replay, err := runner.NewScriptedFile(path, testhost.NewClock())
	if err != nil {
		t.Fatalf("the scenario reader refused the recording: %v", err)
	}

	if _, err := replay.Start(runner.Program{Path: "traceroute"}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replay Start error = %v, want not found", err)
	}
}

func TestStoppedRunIsSavedWithoutExitUnderTheNextNumber(t *testing.T) {
	scenarios := t.TempDir()

	writeScenarioFile(t, filepath.Join(scenarios, "hang.json"), `{"program":"traceroute","output":[{"afterMs":7,"stdout":"1  gw\n"}]}`)
	writeScenarioFile(t, filepath.Join(scenarios, "other.json"), `{"program":"ping","exit":{"afterMs":0,"code":0}}`)

	clock := testhost.NewClock()
	inner, err := runner.NewScripted(scenarios, clock)
	if err != nil {
		t.Fatal(err)
	}

	directory := t.TempDir()
	taken := filepath.Join(directory, "traceroute-1.json")

	writeScenarioFile(t, taken, "an earlier recording")

	recording, _ := recorder(t, inner, directory, clock)
	other, err := recording.Start(runner.Program{Path: "ping", Argv0: "ping"})
	if err != nil {
		t.Fatal(err)
	}

	stepClock(t, clock, 0)
	receiveExit(t, other)

	_ = other.Close()

	stopped := runner.Scenario{Program: "traceroute", Output: []runner.ScenarioOutput{{AfterMs: 7, Stdout: "1  gw\n"}}}
	_ = play(t, recording, clock, stopped)

	if recorded := readRecorded(t, filepath.Join(directory, "traceroute-2.json")); !reflect.DeepEqual(recorded, stopped) {
		t.Fatalf("recorded scenario = %+v, want %+v (no exit)", recorded, stopped)
	}

	if data, _ := os.ReadFile(taken); string(data) != "an earlier recording" {
		t.Fatalf("an earlier recording was overwritten: %q", data)
	}

	if entries, _ := os.ReadDir(directory); len(entries) != 2 {
		t.Fatalf("%d files in the scenario directory, want the earlier one and one new: %v", len(entries), entries)
	}
}

// endedRun is a started run with no output that ends with exit, as the remote runner reports it.
type endedRun struct {
	exit           runner.Exit
	stdout, stderr *os.File
}

func (run endedRun) Start(runner.Program) (runner.Process, error) {
	stdout, stdoutWriter, _ := os.Pipe()
	stderr, stderrWriter, _ := os.Pipe()

	_ = stdoutWriter.Close()
	_ = stderrWriter.Close()

	return endedRun{exit: run.exit, stdout: stdout, stderr: stderr}, nil
}

func (endedRun) PID() int                   { return 1 }
func (run endedRun) Stdout() *os.File       { return run.stdout }
func (run endedRun) Stderr() *os.File       { return run.stderr }
func (endedRun) Signal(runner.Signal) error { return nil }
func (run endedRun) Close() error           { return errors.Join(run.stdout.Close(), run.stderr.Close()) }
func (run endedRun) Wait() runner.Exit      { return run.exit }

func runEnded(t *testing.T, exit runner.Exit) (string, *bytes.Buffer) {
	t.Helper()

	directory := t.TempDir()
	recording, log := recorder(t, endedRun{exit: exit}, directory, testhost.NewClock())
	process, err := recording.Start(runner.Program{Path: "traceroute"})
	if err != nil {
		t.Fatal(err)
	}

	_ = receiveExit(t, process)
	_ = process.Close()

	return directory, log
}

func TestRunWithALostConnectionIsNotSaved(t *testing.T) {
	directory, log := runEnded(t, runner.Exit{Code: -1, Err: errors.New("the connection to the router was lost")})

	if entries, _ := os.ReadDir(directory); len(entries) != 0 || !strings.Contains(log.String(), "connection to the router was lost") {
		t.Fatalf("files %v, console %q: want nothing saved and the cause on the console", entries, log.String())
	}
}

func TestRunThatASignalEndedByItselfIsSavedWithTheShellsCode(t *testing.T) {
	directory, _ := runEnded(t, runner.Exit{Code: -1, Signal: 2})
	want := runner.Scenario{Program: "traceroute", Exit: &runner.ScenarioExit{Code: 130}}

	if recorded := readRecorded(t, filepath.Join(directory, "traceroute-1.json")); !reflect.DeepEqual(recorded, want) {
		t.Fatalf("recorded %+v, want exit code 130 (128 + SIGINT), as the router's shell reports it", recorded)
	}
}

func TestRunOverTheCapIsForwardedButNotSaved(t *testing.T) {
	for name, limits := range map[string]runner.RecordConfig{"lines": {MaxLines: 2}, "bytes": {MaxBytes: 10}} {
		t.Run(name, func(t *testing.T) {
			source := runner.Scenario{
				Program: "traceroute",
				Output: []runner.ScenarioOutput{
					{AfterMs: 1, Stdout: "line one\n"}, {AfterMs: 1, Stdout: "line two\n"}, {AfterMs: 1, Stdout: "line three\n"},
				},
				Exit: &runner.ScenarioExit{AfterMs: 1},
			}
			clock := testhost.NewClock()
			inner, err := runner.NewScriptedFile(scenarioFile(t, source), clock)
			if err != nil {
				t.Fatal(err)
			}

			var log bytes.Buffer

			config := limits
			config.Program, config.Dir, config.Clock, config.Log = "traceroute", t.TempDir(), clock, &log

			if got := play(t, runner.NewRecorder(inner, config), clock, source); got.stdout != "line one\nline two\nline three\n" {
				t.Fatalf("the plugin got %q, want every line", got.stdout)
			}

			if entries, _ := os.ReadDir(config.Dir); len(entries) != 0 || strings.Count(log.String(), "mndw-dev:") != 1 {
				t.Fatalf("files %v, console %q: want nothing saved and one console line", entries, log.String())
			}
		})
	}
}
