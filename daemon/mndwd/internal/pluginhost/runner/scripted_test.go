package runner_test

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/testhost"
)

func TestScenarioPrintsLinesAtTheirDelays(t *testing.T) {
	directory := t.TempDir()

	writeScenario(t, directory, `{"program":"traceroute","output":[{"afterMs":10,"stdout":"first\n"},{"afterMs":20,"stderr":"second\n"}],"exit":{"afterMs":5,"code":7}}`)

	clock := testhost.NewClock()
	scripted, err := runner.NewScripted(directory, clock)
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	process, err := scripted.Start(runner.Program{Path: "traceroute"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	t.Cleanup(func() { _ = process.Close() })

	stdout := make(chan string, 1)
	stderr := make(chan string, 1)

	go func() {
		line, _ := bufio.NewReader(process.Stdout()).ReadString('\n')
		stdout <- line
	}()

	go func() {
		line, _ := bufio.NewReader(process.Stderr()).ReadString('\n')
		stderr <- line
	}()

	stepClock(t, clock, 9*time.Millisecond)
	assertNoLine(t, stdout, "first stdout line")
	stepClock(t, clock, time.Millisecond)

	if got := receiveLine(t, stdout); got != "first\n" {
		t.Fatalf("first stdout line = %q, want %q", got, "first\n")
	}

	stepClock(t, clock, 19*time.Millisecond)
	assertNoLine(t, stderr, "second stderr line")
	stepClock(t, clock, time.Millisecond)

	if got := receiveLine(t, stderr); got != "second\n" {
		t.Fatalf("second stderr line = %q, want %q", got, "second\n")
	}

	stepClock(t, clock, 5*time.Millisecond)

	if exit := receiveExit(t, process); exit.Code != 7 || exit.Signal != 0 {
		t.Fatalf("scenario exit = %#v, want code 7", exit)
	}
}

func TestScenarioNotFound(t *testing.T) {
	directory := t.TempDir()

	writeScenario(t, directory, `{"program":"missing","notFound":true}`)

	scripted, err := runner.NewScripted(directory, testhost.NewClock())
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	if _, err := scripted.Start(runner.Program{Path: "missing"}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Start error = %v, want os.ErrNotExist", err)
	}
}

func TestScenarioFileCanBeRunWithoutItsDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "one-program.json")

	writeScenarioFile(t, path, "{\"program\":\"tool-from-one-file\",\"output\":[{\"afterMs\":0,\"stdout\":\"ready\\n\"}]}")

	scripted, err := runner.NewScriptedFile(path, testhost.NewClock())
	if err != nil {
		t.Fatalf("NewScriptedFile: %v", err)
	}

	process, err := scripted.Start(runner.Program{Path: "tool-from-one-file"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	t.Cleanup(func() { _ = process.Close() })

	line, err := bufio.NewReader(process.Stdout()).ReadString('\n')
	if err != nil || line != "ready\n" {
		t.Fatalf("scripted output = %q, err=%v, want one scenario line", line, err)
	}
}

func TestScenarioWithoutExitRunsUntilStopped(t *testing.T) {
	t.Run("empty output", func(t *testing.T) {
		directory := t.TempDir()

		writeScenario(t, directory, `{"program":"monitor","output":[]}`)

		scripted, err := runner.NewScripted(directory, testhost.NewClock())
		if err != nil {
			t.Fatalf("NewScripted: %v", err)
		}

		process, err := scripted.Start(runner.Program{Path: "monitor"})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}

		t.Cleanup(func() { _ = process.Close() })

		exited := make(chan runner.Exit, 1)

		go func() { exited <- process.Wait() }()

		assertNoExit(t, exited)
		assertScenarioStopsWithTERM(t, process)
	})

	t.Run("output before stop", func(t *testing.T) {
		directory := t.TempDir()

		writeScenario(t, directory, `{"program":"monitor","output":[{"afterMs":10,"stdout":"running\n"}]}`)

		clock := testhost.NewClock()
		scripted, err := runner.NewScripted(directory, clock)
		if err != nil {
			t.Fatalf("NewScripted: %v", err)
		}

		process, err := scripted.Start(runner.Program{Path: "monitor"})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}

		t.Cleanup(func() { _ = process.Close() })

		stdout := make(chan string, 1)

		go func() {
			line, _ := bufio.NewReader(process.Stdout()).ReadString('\n')
			stdout <- line
		}()

		stepClock(t, clock, 10*time.Millisecond)

		if line := receiveLine(t, stdout); line != "running\n" {
			t.Fatalf("scenario stdout = %q, want running line", line)
		}

		exited := make(chan runner.Exit, 1)

		go func() { exited <- process.Wait() }()

		assertNoExit(t, exited)

		stepClock(t, clock, time.Hour)
		assertNoExit(t, exited)
		assertScenarioStopsWithTERM(t, process)
	})
}

func TestScriptedProcessesHaveUniquePIDs(t *testing.T) {
	directory := t.TempDir()

	writeScenario(t, directory, `{"program":"worker","output":[]}`)

	scripted, err := runner.NewScripted(directory, testhost.NewClock())
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	first, err := scripted.Start(runner.Program{Path: "worker"})
	if err != nil {
		t.Fatalf("start first process: %v", err)
	}

	t.Cleanup(func() { _ = first.Close() })

	second, err := scripted.Start(runner.Program{Path: "worker"})
	if err != nil {
		t.Fatalf("start second process: %v", err)
	}

	t.Cleanup(func() { _ = second.Close() })

	if first.PID() <= 0 || second.PID() <= 0 || first.PID() == second.PID() {
		t.Fatalf("scripted process PIDs = %d and %d, want distinct positive values", first.PID(), second.PID())
	}
}

func assertScenarioStopsWithTERM(t *testing.T, process runner.Process) {
	t.Helper()

	if err := process.Signal(runner.SignalTerm); err != nil {
		t.Fatalf("Signal TERM: %v", err)
	}

	if exit := receiveExit(t, process); exit.Signal != 15 {
		t.Fatalf("stopped scenario exit = %#v, want TERM signal 15", exit)
	}
}

func writeScenario(t *testing.T, directory, contents string) {
	t.Helper()

	writeScenarioFile(t, filepath.Join(directory, "scenario.json"), contents)
}

func writeScenarioFile(t *testing.T, path, contents string) {
	t.Helper()

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

func stepClock(t *testing.T, clock interface{ Step(time.Duration) error }, step time.Duration) {
	t.Helper()

	if err := clock.Step(step); err != nil {
		t.Fatalf("Step(%s): %v", step, err)
	}
}

func receiveLine(t *testing.T, lines <-chan string) string {
	t.Helper()

	select {
	case line := <-lines:
		return line
	case <-time.After(time.Second):
		t.Fatal("scenario output did not arrive before the deadline")

		return ""
	}
}

func assertNoLine(t *testing.T, lines <-chan string, name string) {
	t.Helper()

	select {
	case line := <-lines:
		t.Fatalf("%s arrived before its fake-clock delay: %q", name, line)
	case <-time.After(10 * time.Millisecond):
	}
}

func assertNoExit(t *testing.T, exits <-chan runner.Exit) {
	t.Helper()

	select {
	case exit := <-exits:
		t.Fatalf("scenario exited by itself: %#v", exit)
	case <-time.After(10 * time.Millisecond):
	}
}

func receiveExit(t *testing.T, process runner.Process) runner.Exit {
	t.Helper()

	exited := make(chan runner.Exit, 1)

	go func() { exited <- process.Wait() }()

	select {
	case exit := <-exited:
		return exit
	case <-time.After(time.Second):
		t.Fatal("scenario process did not exit before the deadline")

		return runner.Exit{}
	}
}
