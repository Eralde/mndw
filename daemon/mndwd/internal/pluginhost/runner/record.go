package runner

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"
)

// A run keeps at most this much output in memory; a longer one (ping without -c, logread -f) is not saved.
const (
	defaultMaxRecordedLines = 10_000
	defaultMaxRecordedBytes = 4 << 20
)

// RecordConfig says which program a Recorder saves and where.
type RecordConfig struct {
	// Program is the program's name, as the plugin starts it; a path matches by its last element, as in a scenario.
	Program string
	// Dir receives one numbered scenario file per run: <program>-<n>.json.
	Dir string
	// Clock measures the delays. Nil is the real clock.
	Clock Clock
	// Log is the dev console. Nil discards.
	Log io.Writer
	// MaxLines and MaxBytes bound what one run keeps in memory; zero takes the defaults.
	MaxLines int
	MaxBytes int
}

// Recorder saves every run of one program as a scenario file that the scripted runner replays: each line with the
// delay measured before it and the stream it came on, then the exit. A run that the host stopped is saved without
// an exit, so its replay runs until it is stopped too. Other programs pass through untouched.
type Recorder struct {
	inner  Runner
	config RecordConfig
}

// NewRecorder wraps inner.
func NewRecorder(inner Runner, config RecordConfig) *Recorder {
	if config.Clock == nil {
		config.Clock = NewRealClock()
	}

	if config.Log == nil {
		config.Log = io.Discard
	}

	if config.MaxLines <= 0 {
		config.MaxLines = defaultMaxRecordedLines
	}

	if config.MaxBytes <= 0 {
		config.MaxBytes = defaultMaxRecordedBytes
	}

	return &Recorder{inner: inner, config: config}
}

// Start starts program through the wrapped runner and records it when it is the recorded program.
func (recorder *Recorder) Start(program Program) (Process, error) {
	name := program.Argv0

	if name == "" {
		name = program.Path
	}

	if filepath.Base(name) != recorder.config.Program {
		return recorder.inner.Start(program)
	}

	before := recorder.config.Clock.Now()
	process, err := recorder.inner.Start(program)
	started := recorder.config.Clock.Now()
	startDelay := started.Sub(before).Milliseconds()

	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			recorder.save(Scenario{Program: recorder.config.Program, StartDelayMs: startDelay, NotFound: true})
		} else {
			recorder.logf("not recorded: %s did not start: %v", recorder.config.Program, err)
		}

		return nil, err
	}

	return recorder.wrap(process, started, startDelay)
}

func (recorder *Recorder) logf(format string, arguments ...any) {
	_, _ = fmt.Fprintf(recorder.config.Log, "mndw-dev: "+format+"\n", arguments...)
}

func (recorder *Recorder) wrap(inner Process, started time.Time, startDelay int64) (Process, error) {
	stdout, stdoutWriter, err := os.Pipe()
	if err != nil {
		_ = inner.Close()

		return nil, err
	}

	stderr, stderrWriter, err := os.Pipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdoutWriter.Close()
		_ = inner.Close()

		return nil, err
	}

	process := &recordedProcess{
		recorder:   recorder,
		inner:      inner,
		stdout:     stdout,
		stderr:     stderr,
		started:    started,
		startDelay: startDelay,
		exitDone:   make(chan struct{}),
		saved:      make(chan struct{}),
	}

	process.streams.Add(2)

	go process.tee(inner.Stdout(), stdoutWriter, true)

	go process.tee(inner.Stderr(), stderrWriter, false)

	go process.wait()

	go process.finish()

	return process, nil
}

type recordedLine struct {
	at     time.Time
	stdout bool
	text   string
}

// recordedProcess hands the plugin the program's output unchanged and notes each line as it passes.
type recordedProcess struct {
	recorder   *Recorder
	inner      Process
	stdout     *os.File
	stderr     *os.File
	started    time.Time
	startDelay int64
	streams    sync.WaitGroup
	exitDone   chan struct{}
	saved      chan struct{}
	closeOnce  sync.Once
	closeErr   error

	mu          sync.Mutex
	lines       []recordedLine
	notedBytes  int
	cutOff      bool
	invalidUTF8 bool
	exit        Exit
	exitAt      time.Time
	stopped     bool
}

// tee forwards each chunk as it is read, so the plugin's reading still paces the program. A line is noted, with
// the time, before it is forwarded. When the plugin closes its side, the rest is still read and noted. Past the
// cap nothing more is kept, and the output still reaches the plugin.
func (process *recordedProcess) tee(source *os.File, destination *os.File, stdout bool) {
	defer process.streams.Done()

	defer func() {
		_ = destination.Close()
	}()

	buffer := make([]byte, 32*1024)
	var pending []byte
	forward := true

	for {
		count, err := source.Read(buffer)

		if count > 0 && !process.isCutOff() {
			pending = append(pending, buffer[:count]...)

			for {
				end := bytes.IndexByte(pending, '\n')

				if end < 0 {
					break
				}

				process.note(stdout, string(pending[:end+1]))

				pending = pending[end+1:]
			}

			// Bytes are checked once per read, kept lines and a pending line without its newline together, so a run
			// passes the cap by at most one read.
			if process.cutIfOver(len(pending)) {
				pending = nil
			}
		}

		if count > 0 {

			if forward {
				if _, writeErr := destination.Write(buffer[:count]); writeErr != nil {
					forward = false
				}
			}
		}

		if err != nil {
			if len(pending) > 0 {
				process.note(stdout, string(pending))
			}

			return
		}
	}
}

func (process *recordedProcess) note(stdout bool, text string) {
	process.mu.Lock()

	defer process.mu.Unlock()

	config := process.recorder.config

	if process.cutOff {
		return
	}

	if len(process.lines) >= config.MaxLines {
		process.cutLocked()

		return
	}

	// A scenario holds text, not bytes: JSON writes invalid UTF-8 as U+FFFD, so such a replay is not identical.
	if !utf8.ValidString(text) {
		process.invalidUTF8 = true
	}

	process.notedBytes += len(text)

	// The time is taken under the lock, so the lines of both streams stay in the order they were noted.
	process.lines = append(process.lines, recordedLine{at: config.Clock.Now(), stdout: stdout, text: text})
}

func (process *recordedProcess) isCutOff() bool {
	process.mu.Lock()

	defer process.mu.Unlock()

	return process.cutOff
}

// cutIfOver stops the recording when the kept output and pending more bytes would pass the cap.
func (process *recordedProcess) cutIfOver(pending int) bool {
	process.mu.Lock()

	defer process.mu.Unlock()

	if !process.cutOff && process.notedBytes+pending > process.recorder.config.MaxBytes {
		process.cutLocked()
	}

	return process.cutOff
}

func (process *recordedProcess) cutLocked() {
	config := process.recorder.config

	process.cutOff = true
	process.lines = nil

	process.recorder.logf("not recorded: the run of %s passed %d lines or %d bytes; its output still reaches the plugin",
		config.Program, config.MaxLines, config.MaxBytes)
}

func (process *recordedProcess) wait() {
	exit := process.inner.Wait()

	process.mu.Lock()

	process.exit = exit
	process.exitAt = process.recorder.config.Clock.Now()

	process.mu.Unlock()

	close(process.exitDone)
}

// finish saves the run once it has exited and both streams have ended.
func (process *recordedProcess) finish() {
	defer close(process.saved)

	<-process.exitDone
	process.streams.Wait()

	process.mu.Lock()

	defer process.mu.Unlock()

	if process.cutOff {
		return
	}

	program := process.recorder.config.Program
	scenario := Scenario{Program: program, StartDelayMs: process.startDelay}
	previous := int64(0)

	for _, line := range process.lines {
		offset := max(line.at.Sub(process.started).Milliseconds(), previous)
		output := ScenarioOutput{AfterMs: offset - previous}

		if line.stdout {
			output.Stdout = line.text
		} else {
			output.Stderr = line.text
		}

		scenario.Output = append(scenario.Output, output)
		previous = offset
	}

	exit := process.exit

	switch {
	case process.stopped && exit.Signal != 0:
		// Stopped by the host: the replay runs until its test stops it.
	case exit.Err != nil:
		process.recorder.logf("not recorded: the run of %s did not end on its own: %v", program, exit.Err)

		return
	default:
		code := exit.Code

		// The router's shell reports a signal as 128 + its number; a replay gives that code back.
		if exit.Signal != 0 {
			code = 128 + exit.Signal
		}

		offset := max(process.exitAt.Sub(process.started).Milliseconds(), previous)
		scenario.Exit = &ScenarioExit{AfterMs: offset - previous, Code: code}
	}

	if process.invalidUTF8 {
		process.recorder.logf("the output of %s was not valid UTF-8; the scenario holds U+FFFD for those bytes, so its replay differs", program)
	}

	process.recorder.save(scenario)
}

// save writes scenario under the first free number; an earlier recording is never replaced.
func (recorder *Recorder) save(scenario Scenario) {
	data, err := json.MarshalIndent(scenario, "", "  ")
	if err == nil {
		err = os.MkdirAll(recorder.config.Dir, 0o755)
	}

	for number := 1; err == nil; number++ {
		path := filepath.Join(recorder.config.Dir, fmt.Sprintf("%s-%d.json", recorder.config.Program, number))
		file, openErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)

		if errors.Is(openErr, fs.ErrExist) {
			continue
		}

		if openErr != nil {
			err = openErr

			break
		}

		_, err = file.Write(append(data, '\n'))
		err = errors.Join(err, file.Close())

		if err == nil {
			recorder.logf("recorded a run of %s to %s", recorder.config.Program, path)

			return
		}
	}

	recorder.logf("could not save the run of %s in %s: %v", recorder.config.Program, recorder.config.Dir, err)
}

func (process *recordedProcess) PID() int { return process.inner.PID() }

func (process *recordedProcess) Stdout() *os.File { return process.stdout }

func (process *recordedProcess) Stderr() *os.File { return process.stderr }

func (process *recordedProcess) Wait() Exit {
	<-process.exitDone

	process.mu.Lock()

	defer process.mu.Unlock()

	return process.exit
}

// Signal marks the run as stopped by the host, unless it has already ended on its own.
func (process *recordedProcess) Signal(signal Signal) error {
	process.mu.Lock()

	select {
	case <-process.exitDone:
	default:
		process.stopped = true
	}

	process.mu.Unlock()

	return process.inner.Signal(signal)
}

// Close closes the program's side too, which ends the streams; once the run has exited, it returns after the
// recording is saved, so a host that closes its runs before it stops leaves no recording unwritten.
func (process *recordedProcess) Close() error {
	process.closeOnce.Do(func() {
		process.closeErr = process.inner.Close()

		_ = process.stdout.Close()
		_ = process.stderr.Close()

		select {
		case <-process.exitDone:
			<-process.saved
		default:
		}
	})

	return process.closeErr
}
