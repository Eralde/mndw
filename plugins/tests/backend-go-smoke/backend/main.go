package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"mndw.local/httpsocket"
)

const (
	maxRuns        = 2
	maxModeBytes   = 32
	maxMessageSize = 4096
	messageLimit   = 200
)

type line struct {
	N    int    `json:"n"`
	Text string `json:"text"`
}

type result struct {
	Mode       string `json:"mode"`
	Status     string `json:"status"`
	DurationMS int64  `json:"durationMs"`
	Lines      []line `json:"lines"`
	Message    string `json:"message,omitempty"`
}

type state struct {
	UptimeSeconds float64 `json:"uptimeSeconds"`
	ActiveRuns    int     `json:"activeRuns"`
	TotalRuns     int     `json:"totalRuns"`
	RSSKB         *int64  `json:"rssKb"`
	Last          *result `json:"last"`
}

type service struct {
	program   string
	timeout   time.Duration
	pluginID  string
	startedAt time.Time
	ctx       context.Context

	mu        sync.Mutex
	active    map[*run]struct{}
	totalRuns int
	last      *result
	stopping  bool
}

type run struct {
	service *service
	mode    string
	command *exec.Cmd
	stdout  io.ReadCloser
	stderr  io.ReadCloser
	write   func(any) error
	started time.Time

	stopOnce sync.Once
	stop     chan struct{}
	stopMu   sync.Mutex
	status   string
	done     chan struct{}
}

func main() {
	if err := runService(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runService() error {
	program, timeout, err := parseArguments(os.Args[1:])
	if err != nil {
		return err
	}

	pluginDir := os.Getenv("MNDW_PLUGIN_DIR")

	if strings.Contains(program, "/") && !filepath.IsAbs(program) && pluginDir != "" {
		program = filepath.Join(pluginDir, program)
	}

	socketPath := os.Getenv("MNDW_BACKEND_SOCKET")

	if socketPath == "" {
		return errors.New("MNDW_BACKEND_SOCKET is required")
	}

	pluginID := os.Getenv("MNDW_PLUGIN_ID")

	if pluginID == "" {
		pluginID = "backend-go-smoke"
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)

	defer stop()

	backend := &service{
		program:   program,
		timeout:   timeout,
		pluginID:  pluginID,
		startedAt: time.Now(),
		ctx:       ctx,
		active:    make(map[*run]struct{}),
	}

	err = httpsocket.Serve(ctx, socketPath, backend.handler())

	backend.shutdown()

	return err
}

func parseArguments(arguments []string) (string, time.Duration, error) {
	program := "backend/lines.sh"
	timeout := 90 * time.Second

	for index := 0; index < len(arguments); index++ {
		argument := arguments[index]
		name, value, hasValue := strings.Cut(argument, "=")

		if !hasValue {
			name = argument

			if name != "--program" && name != "--run-timeout" {
				return "", 0, fmt.Errorf("unknown argument: %s", argument)
			}

			if index+1 >= len(arguments) {
				return "", 0, fmt.Errorf("%s requires a value", name)
			}

			index++
			value = arguments[index]
		}

		switch name {
		case "--program":
			if value == "" {
				return "", 0, errors.New("--program requires a non-empty path")
			}

			program = value
		case "--run-timeout":
			seconds, err := strconv.ParseInt(value, 10, 64)
			if err != nil || seconds <= 0 || seconds > int64((1<<63-1)/int64(time.Second)) {
				return "", 0, errors.New("--run-timeout requires whole seconds above zero")
			}

			timeout = time.Duration(seconds) * time.Second
		default:
			return "", 0, fmt.Errorf("unknown argument: %s", argument)
		}
	}

	return program, timeout, nil
}

func validMode(mode string) bool {
	if len(mode) == 0 || len(mode) > maxModeBytes || mode[0] == '-' {
		return false
	}

	for index := 0; index < len(mode); index++ {
		character := mode[index]

		if character == '-' || character >= 'a' && character <= 'z' || character >= '0' && character <= '9' {
			continue
		}

		return false
	}

	return true
}

func (backend *service) handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /_mndw/ready", backend.ready)
	mux.HandleFunc("GET /state", backend.state)
	mux.HandleFunc("GET /stream", backend.stream)

	return mux
}

func (backend *service) ready(writer http.ResponseWriter, _ *http.Request) {
	writeJSON(writer, map[string]any{"pluginId": backend.pluginID, "protocolVersion": 1})
}

func (backend *service) state(writer http.ResponseWriter, _ *http.Request) {
	backend.mu.Lock()

	current := state{
		UptimeSeconds: time.Since(backend.startedAt).Seconds(),
		ActiveRuns:    len(backend.active),
		TotalRuns:     backend.totalRuns,
		RSSKB:         readRSS(),
		Last:          cloneResult(backend.last),
	}

	backend.mu.Unlock()
	writeJSON(writer, current)
}

func writeJSON(writer http.ResponseWriter, value any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(http.StatusOK)

	_ = json.NewEncoder(writer).Encode(value)
}

func (backend *service) stream(writer http.ResponseWriter, request *http.Request) {
	connection, err := websocket.Accept(writer, request, nil)
	if err != nil {
		return
	}

	connection.SetReadLimit(maxMessageSize)

	defer connection.CloseNow()

	streamContext, cancel := context.WithCancel(request.Context())
	stopServiceContext := context.AfterFunc(backend.ctx, cancel)

	defer func() {
		stopServiceContext()
		cancel()
	}()

	var writeMu sync.Mutex
	write := func(value any) error {
		data, marshalErr := json.Marshal(value)

		if marshalErr != nil {
			return marshalErr
		}

		writeMu.Lock()

		defer writeMu.Unlock()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

		defer cancel()

		return connection.Write(ctx, websocket.MessageText, data)
	}

	var current *run

	defer func() {
		if current != nil {
			current.stopRun("stopped")
			<-current.done
		}
	}()

	for {
		kind, data, readErr := connection.Read(streamContext)

		if readErr != nil {
			return
		}

		messageType, mode, valid := decodeRequest(kind, data)

		if !valid {
			_ = write(map[string]any{"type": "error", "code": "INVALID_INPUT", "message": "Invalid message"})

			continue
		}

		if messageType == "stop" {
			if current != nil {
				current.stopRun("stopped")
			}

			continue
		}

		if current != nil {
			select {
			case <-current.done:
				current = nil
			default:
				_ = write(map[string]any{"type": "error", "code": "BUSY", "message": "A run is already active"})

				continue
			}
		}

		running, startErr := backend.start(mode, write)

		if errors.Is(startErr, errBusy) {
			_ = write(map[string]any{"type": "error", "code": "BUSY", "message": "A run is already active"})

			continue
		}

		if errors.Is(startErr, errMissingProgram) {
			_ = write(map[string]any{"type": "error", "code": "MISSING_TOOL", "message": "The line program was not found"})

			continue
		}

		if startErr != nil {
			_ = write(map[string]any{"type": "error", "code": "MISSING_TOOL", "message": "The line program was not found"})

			continue
		}

		current = running

		if err := write(map[string]any{"type": "started", "mode": mode}); err != nil {
			go running.read()

			current.stopRun("stopped")

			return
		}

		go running.read()
	}
}

var (
	errBusy           = errors.New("two runs are already active")
	errMissingProgram = errors.New("the line program cannot be started")
)

func (backend *service) start(mode string, write func(any) error) (*run, error) {
	backend.mu.Lock()

	defer backend.mu.Unlock()

	if backend.stopping || len(backend.active) >= maxRuns {
		return nil, errBusy
	}

	command := exec.Command(backend.program, mode)
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return nil, errMissingProgram
	}

	stderr, err := command.StderrPipe()
	if err != nil {
		return nil, errMissingProgram
	}

	if err := command.Start(); err != nil {
		return nil, errMissingProgram
	}

	running := &run{
		service: backend,
		mode:    mode,
		command: command,
		stdout:  stdout,
		stderr:  stderr,
		write:   write,
		started: time.Now(),
		stop:    make(chan struct{}),
		done:    make(chan struct{}),
	}
	backend.active[running] = struct{}{}
	backend.totalRuns++

	return running, nil
}

func (running *run) stopRun(status string) {
	running.stopOnce.Do(func() {
		running.stopMu.Lock()

		running.status = status

		running.stopMu.Unlock()
		close(running.stop)
	})
}

func (running *run) stopStatus() string {
	running.stopMu.Lock()

	defer running.stopMu.Unlock()

	return running.status
}

func (running *run) read() {
	lineEvents := make(chan string)
	stderrEvents := make(chan []byte, 1)

	go func() {
		reader := bufio.NewReader(running.stdout)

		defer close(lineEvents)

		defer running.stdout.Close()

		for {
			value, err := reader.ReadString('\n')
			if err == nil {
				lineEvents <- strings.TrimSuffix(strings.TrimSuffix(value, "\n"), "\r")
			}

			if err != nil {
				return
			}
		}
	}()

	go func() {
		data, _ := io.ReadAll(running.stderr)
		_ = running.stderr.Close()
		stderrEvents <- data
	}()

	ticker := time.NewTicker(time.Second)
	timer := time.NewTimer(running.service.timeout)

	defer ticker.Stop()

	defer timer.Stop()

	openLines := true
	openStderr := true
	var stderrText []byte
	lines := make([]line, 0)
	stopChannel := running.stop
	stopStatus := ""

	for openLines || openStderr {
		select {
		case value, ok := <-lineEvents:
			if !ok {
				openLines = false

				continue
			}

			if stopStatus != "" {
				continue
			}

			entry := line{N: len(lines) + 1, Text: value}
			lines = append(lines, entry)
			_ = running.write(map[string]any{"type": "line", "n": entry.N, "text": entry.Text})
		case data := <-stderrEvents:
			stderrText = data
			openStderr = false
		case <-ticker.C:
			if stopStatus == "" {
				_ = running.write(map[string]any{"type": "tick", "elapsedMs": time.Since(running.started).Milliseconds()})
			}
		case <-timer.C:
			running.stopRun("timeout")
		case <-stopChannel:
			stopChannel = nil
			stopStatus = running.stopStatus()
			_ = syscall.Kill(-running.command.Process.Pid, syscall.SIGKILL)
		}
	}

	waitErr := running.command.Wait()
	status := stopStatus
	message := ""

	if status == "" {
		if waitErr == nil {
			status = "completed"
		} else {
			status = "failed"
			message = failureMessage(stderrText, waitErr)
		}
	}

	finished := result{
		Mode:       running.mode,
		Status:     status,
		DurationMS: time.Since(running.started).Milliseconds(),
		Lines:      append([]line{}, lines...),
		Message:    message,
	}

	running.service.mu.Lock()
	delete(running.service.active, running)

	running.service.last = cloneResult(&finished)

	running.service.mu.Unlock()
	close(running.done)

	done := map[string]any{
		"type":       "done",
		"status":     finished.Status,
		"lines":      len(finished.Lines),
		"durationMs": finished.DurationMS,
	}

	if message != "" {
		done["message"] = message
	}

	_ = running.write(done)
}

func failureMessage(stderr []byte, waitErr error) string {
	message := ""

	for _, candidate := range strings.Split(string(stderr), "\n") {
		candidate = strings.TrimSpace(candidate)

		if candidate != "" {
			message = candidate
		}
	}

	message = strings.ToValidUTF8(message, "�")

	if len(message) > messageLimit {
		message = message[:messageLimit]

		for !utf8.ValidString(message) {
			message = message[:len(message)-1]
		}
	}

	if message != "" {
		return message
	}

	var exitErr *exec.ExitError

	if errors.As(waitErr, &exitErr) {
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return "exit code " + strconv.Itoa(128+int(status.Signal()))
		}

		return "exit code " + strconv.Itoa(exitErr.ExitCode())
	}

	return "exit code 1"
}

func decodeRequest(kind websocket.MessageType, data []byte) (string, string, bool) {
	if kind != websocket.MessageText {
		return "", "", false
	}

	var message struct {
		Type string `json:"type"`
		Mode string `json:"mode"`
	}

	if err := json.Unmarshal(data, &message); err != nil {
		return "", "", false
	}

	if message.Type == "stop" {
		return "stop", "", true
	}

	if message.Type != "start" || !validMode(message.Mode) {
		return "", "", false
	}

	return "start", message.Mode, true
}

func (backend *service) shutdown() {
	backend.mu.Lock()

	backend.stopping = true
	runs := make([]*run, 0, len(backend.active))

	for running := range backend.active {
		runs = append(runs, running)
	}

	backend.mu.Unlock()

	for _, running := range runs {
		running.stopRun("stopped")
	}

	for _, running := range runs {
		<-running.done
	}
}

func cloneResult(value *result) *result {
	if value == nil {
		return nil
	}

	copy := *value
	copy.Lines = append([]line{}, value.Lines...)

	return &copy
}

func readRSS() *int64 {
	data, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return nil
	}

	for _, entry := range strings.Split(string(data), "\n") {
		fields := strings.Fields(entry)

		if len(fields) < 2 || fields[0] != "VmRSS:" {
			continue
		}

		value, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return nil
		}

		return &value
	}

	return nil
}
