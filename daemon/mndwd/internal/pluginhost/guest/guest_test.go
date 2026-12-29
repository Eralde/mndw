package guest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

// maxHeldBytes mirrors core.PluginBudgetBytes as an untyped constant for the arithmetic below.
const maxHeldBytes = 4 << 20

func newBudgetedGuest(config Config) *Guest {
	guest := New(config)
	guest.budget = core.NewBudget(core.PluginBudgetBytes)

	return guest
}

func TestMaxHeldBytesIsThePluginBudget(t *testing.T) {
	if maxHeldBytes != core.PluginBudgetBytes {
		t.Fatalf("test constant %d differs from core.PluginBudgetBytes %d", maxHeldBytes, core.PluginBudgetBytes)
	}
}

func TestHelloCarriesLimitsAndServices(t *testing.T) {
	value := New(Config{
		PluginID:     "test.plugin",
		PluginDir:    "/plugins/test",
		DataDir:      "/data/test",
		Args:         []string{"one", "two"},
		Capabilities: []string{"exec:traceroute"},
	}).helloFrame()

	var hello struct {
		Proto  int `json:"proto"`
		Plugin struct {
			ID      string `json:"id"`
			Dir     string `json:"dir"`
			DataDir string `json:"dataDir"`
		} `json:"plugin"`
		Args         []string       `json:"args"`
		Limits       map[string]int `json:"limits"`
		Services     map[string]int `json:"services"`
		Capabilities []string       `json:"capabilities"`
	}

	if err := decodeHeader(value.Header, &hello); err != nil {
		t.Fatal(err)
	}

	if messageType(value) != "hello" || hello.Proto != 1 || hello.Plugin.ID != "test.plugin" || hello.Plugin.Dir != "/plugins/test" || hello.Plugin.DataDir != "/data/test" {
		t.Fatalf("hello identity = %#v", hello)
	}

	if fmt.Sprint(hello.Args) != "[one two]" {
		t.Fatalf("hello args = %v", hello.Args)
	}

	if _, exists := value.Header["clock"]; exists {
		t.Fatalf("hello names a clock: %s", value.Header["clock"])
	}

	if string(value.Header["args"]) != `["one","two"]` || string(value.Header["capabilities"]) != `["exec:traceroute"]` {
		t.Fatalf("hello arrays args=%s capabilities=%s", value.Header["args"], value.Header["capabilities"])
	}

	if _, exists := value.Header["types"]; exists {
		t.Fatalf("hello announces message types: %s", value.Header["types"])
	}

	emptyArrays := New(Config{}).helloFrame()

	if string(emptyArrays.Header["args"]) != `[]` || string(emptyArrays.Header["capabilities"]) != `[]` {
		t.Fatalf("empty hello arrays args=%s capabilities=%s", emptyArrays.Header["args"], emptyArrays.Header["capabilities"])
	}

	if hello.Limits["frame"] != frame.MaxPayloadBytes || hello.Limits["calls"] != maxCalls || len(hello.Limits) != 2 {
		t.Fatalf("hello limits = %#v", hello.Limits)
	}

	if !equalServices(hello.Services, services.Versions()) || fmt.Sprint(hello.Capabilities) != "[exec:traceroute]" {
		t.Fatalf("hello services/capabilities = %#v, %v", hello.Services, hello.Capabilities)
	}
}

func TestReadyNeedsOnlyTheProtocolVersion(t *testing.T) {
	tests := []struct {
		name    string
		value   frame.Frame
		wantErr string
	}{
		{name: "bare", value: makeFrame("ready", map[string]any{"proto": 1}, nil)},
		{name: "fields of an older guest are ignored", value: makeFrame("ready", map[string]any{"proto": 1, "types": []string{"trace.debug"}, "routes": map[string]any{"missing": 7}}, nil)},
		{name: "other protocol", value: makeFrame("ready", map[string]any{"proto": 2}, nil), wantErr: "ready protocol 2, want 1"},
		{name: "no protocol", value: makeFrame("ready", map[string]any{}, nil), wantErr: "ready protocol 0, want 1"},
		{name: "other message", value: makeFrame("shutdown", map[string]any{"proto": 1}, nil), wantErr: `expected ready, received "shutdown"`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := validateReady(test.value)

			if test.wantErr == "" && err != nil {
				t.Fatalf("validateReady() = %v, want nil", err)
			}

			if test.wantErr != "" && (err == nil || !strings.Contains(err.Error(), test.wantErr)) {
				t.Fatalf("validateReady() = %v, want %q", err, test.wantErr)
			}
		})
	}
}

func TestGuestEnvironmentIsExplicit(t *testing.T) {
	guest := New(Config{
		PluginID:   "test.plugin",
		PluginDir:  "/plugins/test.plugin",
		DataDir:    "/data/test.plugin",
		RuntimeDir: "/run/test.plugin",
		SearchPath: "/opt/sbin:/opt/bin",
	})
	got := guest.childEnvironment()
	want := []string{
		"MNDW_HOST_FD=3", "MNDW_HOST_PROTOCOL=1", "MNDW_PLUGIN_ID=test.plugin",
		"MNDW_PLUGIN_DIR=/plugins/test.plugin", "MNDW_PLUGIN_DATA_DIR=/data/test.plugin",
		"MNDW_PLUGIN_RUNTIME_DIR=/run/test.plugin", "PATH=/opt/sbin:/opt/bin",
	}

	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("guest environment = %v, want only %v", got, want)
	}

	emptyRuntime := New(Config{
		PluginID: "test.plugin", PluginDir: "/plugins/test.plugin", DataDir: "/data/test.plugin",
	}).childEnvironment()

	if fmt.Sprint(emptyRuntime) != fmt.Sprint(want[:len(want)-2]) {
		t.Fatalf("guest environment with empty runtime dir and PATH = %v, want %v", emptyRuntime, want[:len(want)-2])
	}
}

func TestShutdownFrameCarriesValidReasonAndDefaultsUnknownToStop(t *testing.T) {
	for _, test := range []struct {
		name         string
		reason       core.ShutdownReason
		removalLimit time.Duration
		want         string
		wantDeadline int
	}{
		{name: "removal has its own deadline", reason: core.ShutdownReasonRemove, removalLimit: 2 * time.Second, want: "remove", wantDeadline: 2000},
		{name: "unknown reason uses default deadline", reason: core.ShutdownReason("future-value"), want: "stop", wantDeadline: 1000},
	} {
		t.Run(test.name, func(t *testing.T) {
			hostConnection, guestConnection := net.Pipe()
			guest := New(Config{ShutdownTimeout: time.Second, RemovalShutdownTimeout: test.removalLimit})
			guest.writer = newLaneWriter(guestConnection)
			guest.command = &exec.Cmd{Process: &os.Process{}}
			guest.waitDone = make(chan struct{})

			defer hostConnection.Close()

			defer guestConnection.Close()

			guest.Shutdown(test.reason)

			shutdown, err := frame.DecodeFrame(hostConnection)
			if err != nil {
				t.Fatalf("read shutdown frame: %v", err)
			}

			if got := messageType(shutdown); got != "shutdown" {
				t.Fatalf("frame type = %q, want shutdown", got)
			}

			if got := string(shutdown.Header["reason"]); got != `"`+test.want+`"` {
				t.Fatalf("frame reason = %s, want %q", got, test.want)
			}

			if got := string(shutdown.Header["deadlineMs"]); got != fmt.Sprint(test.wantDeadline) {
				t.Fatalf("frame deadlineMs = %s, want %d", got, test.wantDeadline)
			}

			close(guest.waitDone)

			select {
			case <-guest.ShutdownDone():
			case <-time.After(time.Second):
				t.Fatal("guest shutdown did not finish")
			}
		})
	}
}

func TestOversizedDataForRetiredStreamIsIgnoredAfterHeaderRead(t *testing.T) {
	tests := []struct {
		name   string
		retire func(*Guest, *guestStream)
	}{
		{name: "removed", retire: func(guest *Guest, stream *guestStream) { guest.removeStream(stream) }},
		{name: "ended", retire: func(_ *Guest, stream *guestStream) { stream.finish() }},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			guest := New(Config{})

			guest.nextStreamID.Store(1)

			stream := newGuestStream(1, streamWebSocket, 1, nil, "lines", nil)

			guest.addStream(stream)

			value := makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("12345"))

			// The decoder reads this header and captures its limit before the stream retires during drain.
			limit := guest.framePayloadLimit(value.Header)

			test.retire(guest, stream)

			if got := guest.framePayloadLimit(value.Header); got != 0 {
				t.Fatalf("retired stream payload limit = %d, want 0", got)
			}

			err := guest.handleOversizedFrame(&frame.PayloadTooLargeError{
				Header: value.Header, PayloadBytes: int64(len(value.Payload)), Limit: limit,
			})
			if err != nil {
				t.Fatalf("oversized data for retired stream: %v", err)
			}
		})
	}
}

func TestFramesForEndedStreamsAreIgnoredButFutureIDsFail(t *testing.T) {
	guest := New(Config{})

	guest.nextStreamID.Store(1)

	stream := newGuestStream(1, streamWebSocket, 1, nil, "lines", nil)

	guest.addStream(stream)
	stream.finish()

	if err := guest.handleCredit(makeFrame("credit", map[string]any{"sid": 1, "bytes": 1}, nil)); err != nil {
		t.Fatalf("credit for ended stream: %v", err)
	}

	if err := guest.handleClose(makeFrame("close", map[string]any{"sid": 1, "code": 1000}, nil)); err != nil {
		t.Fatalf("close for ended stream: %v", err)
	}

	if err := guest.handleData(makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("late"))); err != nil {
		t.Fatalf("data for ended stream: %v", err)
	}

	guest.removeStream(stream)

	if err := guest.handleData(makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("later"))); err != nil {
		t.Fatalf("data for removed stream: %v", err)
	}

	for _, value := range []frame.Frame{
		makeFrame("credit", map[string]any{"sid": 2, "bytes": 1}, nil),
		makeFrame("data", map[string]any{"sid": 2, "kind": "text"}, []byte("future")),
		makeFrame("close", map[string]any{"sid": 2, "code": 1000}, nil),
	} {
		if err := guest.handleFrame(value); err == nil {
			t.Fatalf("future %s for sid 2 was accepted", messageType(value))
		}
	}
}

func TestNormalProcessCloseFollowsQueuedData(t *testing.T) {
	hostConnection, guestConnection := net.Pipe()

	defer guestConnection.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(hostConnection)

	defer guest.writer.close()

	if err := guestConnection.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	stream := newGuestStream(1, streamProcess, 1, nil, "lines", nil)

	guest.addStream(stream)

	if !stream.enqueue(streamMessage{data: []byte("last line")}) {
		t.Fatal("could not enqueue final process line")
	}

	closeFrame := makeFrame("close", map[string]any{"sid": 1, "reason": "exit"}, nil)

	guest.endStreamAfterDrain(stream, closeFrame)

	data, err := frame.DecodeFrame(guestConnection)
	if err != nil {
		t.Fatalf("read final process data: %v", err)
	}

	if messageType(data) != "data" || string(data.Payload) != "last line" {
		t.Fatalf("first process frame = %q %q, want data/last line", messageType(data), data.Payload)
	}

	gotClose, err := frame.DecodeFrame(guestConnection)
	if err != nil {
		t.Fatalf("read process close: %v", err)
	}

	var header struct {
		SID    uint64 `json:"sid"`
		Reason string `json:"reason"`
	}

	if err := decodeHeader(gotClose.Header, &header); err != nil {
		t.Fatal(err)
	}

	if messageType(gotClose) != "close" || header.SID != 1 || header.Reason != "exit" {
		t.Fatalf("second process frame = %#v, want close for sid 1 after the data", gotClose)
	}
}

func TestProcessExitBeforeStreamRegistrationIsDelivered(t *testing.T) {
	hostConnection, guestConnection := net.Pipe()

	defer guestConnection.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(hostConnection)

	defer guest.writer.close()

	waiting := make(chan struct{})
	guest.processEventWaiting = func() { close(waiting) }

	guest.processStartMu.Lock()

	stream := newGuestStream(1, streamProcess, 9, nil, "discard", nil)
	eventDone := make(chan struct{})

	go func() {
		guest.handleEvent(core.Event{Kind: core.EventProcessExited, Handle: 9, Reason: core.ProcessReasonExit})
		close(eventDone)
	}()

	select {
	case <-waiting:
	case <-time.After(time.Second):
		t.Fatal("process exit did not reach the registration barrier")
	}

	guest.nextStreamID.Store(1)
	guest.addStream(stream)
	guest.processStartMu.Unlock()

	select {
	case <-eventDone:
	case <-time.After(time.Second):
		t.Fatal("process exit handler did not resume after stream registration")
	}

	if err := guestConnection.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	value, err := frame.DecodeFrame(guestConnection)
	if err != nil {
		t.Fatalf("read process close: %v", err)
	}

	if messageType(value) != "close" {
		t.Fatalf("process exit frame = %q, want close", messageType(value))
	}
}

func TestEndStreamQueuesCloseBeforeEndingScope(t *testing.T) {
	hostConnection, guestConnection := net.Pipe()

	defer guestConnection.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(hostConnection)

	defer guest.writer.close()

	scope := core.NewScope()
	socketStream := newGuestStream(1, streamWebSocket, 1, scope, "", nil)
	processStream := newGuestStream(2, streamProcess, 2, scope, "lines", nil)

	guest.addStream(socketStream)
	guest.addStream(processStream)

	type closeRead struct {
		value frame.Frame
		err   error
	}

	ended := make(chan closeRead, 1)

	if _, ok := scope.Add(func() {
		_ = guestConnection.SetReadDeadline(time.Now().Add(time.Second))
		value, err := frame.DecodeFrame(guestConnection)
		ended <- closeRead{value: value, err: err}
	}); !ok {
		t.Fatal("could not register scope callback")
	}

	guest.endStream(socketStream, makeFrame("close", map[string]any{"sid": 1, "code": 1006}, nil), true)

	select {
	case got := <-ended:
		if got.err != nil {
			t.Fatalf("scope ended before the socket close was readable: %v", got.err)
		}

		var header struct {
			SID  uint64 `json:"sid"`
			Code int    `json:"code"`
		}

		if err := decodeHeader(got.value.Header, &header); err != nil {
			t.Fatal(err)
		}

		if messageType(got.value) != "close" || header.SID != 1 || header.Code != 1006 {
			t.Fatalf("scope-end frame = %#v, want socket close 1006 for sid 1", got.value)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("scope-end callback did not run after the socket close was queued")
	}
}

func TestDataOnLiveProcessStreamIsProtocolError(t *testing.T) {
	guest := New(Config{})
	stream := newGuestStream(1, streamProcess, 9, nil, "lines", nil)

	guest.nextStreamID.Store(1)
	guest.addStream(stream)

	err := guest.handleData(makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("wrong kind")))
	if err == nil {
		t.Fatal("data on a live process stream was accepted")
	}
}

// The remainder is the window less the bytes sent and not yet credited. It may go below zero by the one
// message that was sent while it was above zero; reading resumes when credit brings it above zero again.
func TestCreditWindowRemainderMayGoBelowZero(t *testing.T) {
	window := uint64(10)
	credits, err := newCreditWindow(&window)
	if err != nil {
		t.Fatal(err)
	}

	if !credits.canRead() {
		t.Fatal("a fresh window cannot be read")
	}

	credits.charge(6)

	if !credits.canRead() {
		t.Fatal("remainder 4 is above zero but the window cannot be read")
	}

	credits.charge(8)

	if credits.canRead() {
		t.Fatalf("remainder -4 (outstanding %d of %d) can be read", credits.outstanding, credits.window)
	}

	if err := credits.returnBytes(6); err != nil {
		t.Fatal(err)
	}

	if !credits.canRead() {
		t.Fatal("remainder 2 is above zero again but the window cannot be read")
	}

	for _, size := range []uint64{0, 9} {
		if credits.returnBytes(size) == nil {
			t.Fatalf("a credit of %d was accepted with %d bytes outstanding", size, credits.outstanding)
		}
	}

	if err := credits.returnBytes(8); err != nil {
		t.Fatal(err)
	}

	credits.charge(10)

	if credits.canRead() {
		t.Fatal("a remainder of exactly zero can be read")
	}

	if err := credits.returnBytes(10); err != nil {
		t.Fatal(err)
	}

	credits.charge(1 << 20)

	if credits.canRead() {
		t.Fatal("a window of 10 bytes can be read with a 1 MiB message outstanding")
	}

	if err := credits.returnBytes(1 << 20); err != nil || credits.outstanding != 0 {
		t.Fatalf("after the credit for a message larger than the window: outstanding %d, error %v; want 0", credits.outstanding, err)
	}
}

// Every message costs its length plus 64 bytes, an empty one included, and a credit of 0 is still a
// protocol error: a credit is never below 64.
func TestMessageCostIsLengthPlus64(t *testing.T) {
	for size, want := range map[int]uint64{0: 64, 10: 74, 65536: 65600, frame.MaxPayloadBytes: frame.MaxPayloadBytes + 64} {
		if got := messageCost(size); got != want {
			t.Fatalf("messageCost(%d) = %d, want %d", size, got, want)
		}
	}

	window := uint64(200)
	credits, err := newCreditWindow(&window)
	if err != nil {
		t.Fatal(err)
	}

	credits.charge(messageCost(10))
	credits.charge(messageCost(10))

	if credits.window-credits.outstanding != 52 || !credits.canRead() {
		t.Fatalf("after two 10-byte messages on a 200-byte window outstanding = %d, want 148 (remainder 52, readable)", credits.outstanding)
	}

	credits.charge(messageCost(10))

	if credits.canRead() {
		t.Fatal("a window of 200 bytes can be read after three 10-byte messages (remainder -22)")
	}

	if credits.returnBytes(0) == nil {
		t.Fatal("a credit of 0 was accepted")
	}
}

// A message is sent at once, whole, whatever the remainder: the read already found it above zero.
func TestSendStreamMessageDoesNotWaitForCredit(t *testing.T) {
	hostConnection, guestConnection := net.Pipe()

	defer guestConnection.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(hostConnection)

	defer guest.writer.close()

	window := uint64(10)
	stream := newGuestStream(1, streamProcess, 1, nil, "lines", &window)

	defer stream.finish()

	stream.mu.Lock()
	stream.credits.charge(6)
	stream.mu.Unlock()

	sent := make(chan error, 1)

	go func() { sent <- guest.sendStreamMessage(stream, streamMessage{data: []byte("bbbbbbbb")}) }()

	frames := make(chan frame.Frame, 1)

	go func() {
		value, err := frame.DecodeFrame(guestConnection)
		if err != nil {
			sent <- err

			return
		}

		frames <- value
	}()

	var (
		value    frame.Frame
		sendDone bool
		sendErr  error
		got      bool
		deadline = time.After(time.Second)
	)

	for !got || !sendDone {
		select {
		case value = <-frames:
			got = true
		case sendErr = <-sent:
			sendDone = true
		case <-deadline:
			t.Fatalf("the message waited for credit, though the remainder was above zero when it was read (frame %v, send done %v)", got, sendDone)
		}
	}

	if sendErr != nil {
		t.Fatalf("send message: %v", sendErr)
	}

	if messageType(value) != "data" || string(value.Payload) != "bbbbbbbb" {
		t.Fatalf("message frame = %q %q, want one whole data frame", messageType(value), value.Payload)
	}

	stream.mu.Lock()

	outstanding := stream.credits.outstanding

	stream.mu.Unlock()

	// 6 already outstanding, and the message costs its 8 bytes plus 64.
	if outstanding != 78 {
		t.Fatalf("outstanding bytes = %d, want 78 (the remainder is now below zero)", outstanding)
	}
}

func TestOneMiBCallIsOneFrame(t *testing.T) {
	payload := bytes.Repeat([]byte("x"), maxCallPayload)

	for _, typeName := range []string{"call", "ok"} {
		t.Run(typeName, func(t *testing.T) {
			value, err := callFrame(typeName, 7, "http.request", map[string]any{"route": "upload"}, payload)
			if err != nil {
				t.Fatal(err)
			}

			for _, field := range []string{"more", "size"} {
				if _, ok := value.Header[field]; ok {
					t.Fatalf("one-frame %s has legacy %q field", typeName, field)
				}
			}

			wire, err := frame.EncodeFrame(value)
			if err != nil {
				t.Fatal(err)
			}

			reader := bytes.NewReader(wire)
			decoded, err := frame.DecodeFrame(reader)
			if err != nil {
				t.Fatal(err)
			}

			if reader.Len() != 0 || messageType(decoded) != typeName || !bytes.Equal(decoded.Payload, payload) {
				t.Fatalf("%s did not round-trip as one full frame: remaining=%d payload=%d", typeName, reader.Len(), len(decoded.Payload))
			}
		})
	}
}

func TestSixteenLargeCallsOverBudgetGetBusy(t *testing.T) {
	storage, err := services.NewStorage(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	server, client := net.Pipe()
	allowWrites := make(chan struct{})
	writeStarted := make(chan struct{})
	var releaseOnce sync.Once
	releaseWrites := func() { releaseOnce.Do(func() { close(allowWrites) }) }
	var beforeWriteOnce sync.Once
	guest := newBudgetedGuest(Config{
		Storage: storage,
		GateService: func(string) error {
			return nil
		},
	})
	guest.writer = newLaneWriter(server, laneWriterOptions{
		beforeWrite: func(frame.Frame) {
			beforeWriteOnce.Do(func() {
				close(writeStarted)
				<-allowWrites
			})
		},
	})

	t.Cleanup(func() {
		releaseWrites()

		_ = client.Close()

		guest.writer.close()
	})

	payload := bytes.Repeat([]byte("x"), maxCallPayload)

	for id := uint64(1); id <= maxCalls; id++ {
		value := makeFrame("call", map[string]any{
			"id": id, "op": "storage.put", "name": fmt.Sprintf("large-%d", id),
		}, payload)

		if err := guest.handleCallOrAnswer(value); err != nil {
			t.Fatalf("handle call %d: %v", id, err)
		}
	}

	select {
	case <-writeStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("writer did not reach the held-answer barrier")
	}

	if got := guest.budget.Used(); got != maxHeldBytes {
		t.Fatalf("held whole-call budget = %d, want %d", got, maxHeldBytes)
	}

	releaseWrites()

	if err := client.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}

	busy, completed := 0, 0

	for index := 0; index < maxCalls; index++ {
		value, err := frame.DecodeFrame(client)
		if err != nil {
			t.Fatalf("read call response %d: %v", index+1, err)
		}

		var response struct {
			ID   uint64 `json:"id"`
			Code string `json:"code"`
		}

		if err := decodeHeader(value.Header, &response); err != nil {
			t.Fatal(err)
		}

		switch messageType(value) {
		case "err":
			if response.Code != "busy" {
				t.Fatalf("call %d error code = %q, want busy", response.ID, response.Code)
			}

			busy++
		case "ok":
			completed++
		default:
			t.Fatalf("call response type = %q", messageType(value))
		}
	}

	if busy != maxCalls-maxHeldBytes/maxCallPayload || completed != maxHeldBytes/maxCallPayload {
		t.Fatalf("responses busy=%d completed=%d, want 12 and 4", busy, completed)
	}
}

func TestUnknownOpGetsUnsupported(t *testing.T) {
	server, client := net.Pipe()

	defer client.Close()

	guest := newBudgetedGuest(Config{})
	guest.writer = newLaneWriter(server)

	defer guest.writer.close()

	response := make(chan frame.Frame, 1)

	go func() {
		value, _ := frame.DecodeFrame(client)
		response <- value
	}()

	if err := guest.handleCallOrAnswer(makeFrame("call", map[string]any{"id": 4, "op": "future.operation"}, nil)); err != nil {
		t.Fatal(err)
	}

	var value frame.Frame

	select {
	case value = <-response:
	case <-time.After(time.Second):
		t.Fatal("writer did not answer the unknown operation")
	}

	var result struct {
		Code string `json:"code"`
	}

	if err := decodeHeader(value.Header, &result); err != nil {
		t.Fatal(err)
	}

	if messageType(value) != "err" || result.Code != "unsupported" {
		t.Fatalf("unknown op response type=%q code=%q", messageType(value), result.Code)
	}
}

func TestIgnoredCanceledCallIDsStayBounded(t *testing.T) {
	t.Run("bounds forgotten calls", func(t *testing.T) {
		guest := New(Config{})
		const canceled = maxIgnoredCalls * 3

		for id := uint64(1); id <= canceled; id++ {
			if !guest.addPending(id, pendingCall{}) {
				t.Fatalf("add pending call %d", id)
			}

			if _, ok := guest.cancelPending(id); !ok {
				t.Fatalf("cancel pending call %d", id)
			}
		}

		guest.mu.Lock()

		ignored := len(guest.ignored)

		guest.mu.Unlock()

		if ignored != maxIgnoredCalls {
			t.Fatalf("ignored call IDs = %d, want %d", ignored, maxIgnoredCalls)
		}

		if err := guest.finishAnswer(canceled, map[string]json.RawMessage{}, nil, nil); err != nil {
			t.Fatalf("late answer to recent canceled call = %v, want dropped", err)
		}

		if err := guest.finishAnswer(1, map[string]json.RawMessage{}, nil, nil); err == nil {
			t.Fatal("late answer to evicted canceled call was accepted")
		}
	})

	t.Run("answered calls free their slot", func(t *testing.T) {
		guest := New(Config{})

		if !guest.addPending(1, pendingCall{}) {
			t.Fatal("add pending call 1")
		}

		if _, ok := guest.cancelPending(1); !ok {
			t.Fatal("cancel pending call 1")
		}

		for id := uint64(2); id <= maxIgnoredCalls+1; id++ {
			if !guest.addPending(id, pendingCall{}) {
				t.Fatalf("add pending call %d", id)
			}

			if _, ok := guest.cancelPending(id); !ok {
				t.Fatalf("cancel pending call %d", id)
			}

			if err := guest.finishAnswer(id, map[string]json.RawMessage{}, nil, nil); err != nil {
				t.Fatalf("late answer to canceled call %d = %v, want dropped", id, err)
			}
		}

		if err := guest.finishAnswer(1, map[string]json.RawMessage{}, nil, nil); err != nil {
			t.Fatalf("late answer to first canceled call = %v, want dropped", err)
		}
	})
}

func TestCancelNeverPassesItsCall(t *testing.T) {
	connection := &blockedConn{started: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})}
	writer := newLaneWriter(connection)

	defer writer.close()

	dataDone := make(chan error, 1)

	go func() { dataDone <- writer.writeData(makeFrame("data", map[string]any{"sid": 2}, []byte("x"))) }()

	select {
	case <-connection.started:
	case <-time.After(time.Second):
		t.Fatal("writer did not start the first data frame")
	}

	callBatch := writeBatch{frames: []frame.Frame{makeFrame("call", map[string]any{"id": 9, "op": "http.request"}, []byte("body"))}, done: make(chan error, 1)}
	cancelBatch := writeBatch{frames: []frame.Frame{makeFrame("cancel", map[string]any{"id": 9}, nil)}, done: make(chan error, 1)}
	writer.control <- callBatch
	writer.control <- cancelBatch

	close(connection.release)

	for name, done := range map[string]<-chan error{"first data frame": dataDone, "call batch": callBatch.done, "cancel batch": cancelBatch.done} {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s did not finish", name)
		}
	}

	reader := bytes.NewReader(connection.bytes())

	for _, want := range []string{"data", "call", "cancel"} {
		value, err := frame.DecodeFrame(reader)
		if err != nil {
			t.Fatal(err)
		}

		if got := messageType(value); got != want {
			t.Fatalf("frame type = %q, want %q", got, want)
		}
	}
}

func TestControlFrameGoesBeforeQueuedData(t *testing.T) {
	connection := &blockedConn{started: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})}
	writer := newLaneWriter(connection)

	t.Cleanup(writer.close)

	firstDone := make(chan error, 1)

	go func() {
		firstDone <- writer.writeData(makeFrame("data", map[string]any{"sid": 1}, []byte("first")))
	}()

	select {
	case <-connection.started:
	case <-time.After(time.Second):
		t.Fatal("writer did not block on the first data frame")
	}

	dataBatch := writeBatch{frames: []frame.Frame{makeFrame("data", map[string]any{"sid": 2}, []byte("second"))}, done: make(chan error, 1)}
	controlBatch := writeBatch{frames: []frame.Frame{makeFrame("cancel", map[string]any{"id": 9}, nil)}, done: make(chan error, 1)}
	writer.data <- dataBatch
	writer.control <- controlBatch

	close(connection.release)

	for name, done := range map[string]<-chan error{
		"first data frame": firstDone,
		"queued data":      dataBatch.done,
		"control":          controlBatch.done,
	} {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("%s write: %v", name, err)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s write did not finish", name)
		}
	}

	reader := bytes.NewReader(connection.bytes())

	for index, want := range []struct {
		typeName string
		id       uint64
	}{
		{typeName: "data", id: 1},
		{typeName: "cancel", id: 9},
		{typeName: "data", id: 2},
	} {
		value, err := frame.DecodeFrame(reader)
		if err != nil {
			t.Fatal(err)
		}

		var header struct {
			SID uint64 `json:"sid"`
			ID  uint64 `json:"id"`
		}

		if err := decodeHeader(value.Header, &header); err != nil {
			t.Fatal(err)
		}

		gotID := header.ID

		if want.typeName == "data" {
			gotID = header.SID
		}

		if got := messageType(value); got != want.typeName || gotID != want.id {
			t.Fatalf("wire frame %d = %s/%d, want %s/%d", index, got, gotID, want.typeName, want.id)
		}
	}
}

func TestGuestCallsBeyondSixteenAreBusy(t *testing.T) {
	rci := services.NewRCI(services.RCIConfig{
		PluginID: "test.plugin",
		Timeout:  time.Minute,
		Dial: func(ctx context.Context) (net.Conn, error) {
			<-ctx.Done()

			return nil, ctx.Err()
		},
	})
	guest := newBudgetedGuest(Config{
		RCI: rci,
		GateService: func(string) error {
			return nil
		},
	})
	server, client := net.Pipe()
	guest.writer = newLaneWriter(server)

	t.Cleanup(func() {
		guest.hostCallMu.Lock()

		for _, cancel := range guest.hostCalls {
			cancel()
		}

		guest.hostCallMu.Unlock()

		_ = client.Close()

		guest.writer.close()

		_ = rci.Close()

		deadline := time.Now().Add(time.Second)

		for {
			guest.hostCallMu.Lock()

			pending := len(guest.hostCalls)

			guest.hostCallMu.Unlock()

			if pending == 0 {
				break
			}

			if time.Now().After(deadline) {
				t.Errorf("%d guest calls remained after cancellation", pending)

				break
			}

			time.Sleep(time.Millisecond)
		}
	})

	fields := map[string]json.RawMessage{
		"target": json.RawMessage(`"router"`),
		"method": json.RawMessage(`"GET"`),
		"path":   json.RawMessage(`"rci/show/version"`),
	}

	for id := uint64(1); id <= maxCalls; id++ {
		if err := guest.handleServiceCall(id, "rci.request", fields, nil, nil); err != nil {
			t.Fatalf("start RCI call %d: %v", id, err)
		}
	}

	if err := guest.handleServiceCall(maxCalls+1, "rci.request", fields, nil, nil); err != nil {
		t.Fatalf("handle excess RCI call: %v", err)
	}

	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}

	response, err := frame.DecodeFrame(client)
	if err != nil {
		t.Fatalf("read excess RCI answer: %v", err)
	}

	var answer struct {
		ID   uint64 `json:"id"`
		Code string `json:"code"`
	}

	if err := decodeHeader(response.Header, &answer); err != nil {
		t.Fatal(err)
	}

	if messageType(response) != "err" || answer.ID != maxCalls+1 || answer.Code != string(services.CodeBusy) {
		t.Fatalf("excess RCI answer = %s/%d/%s, want err/%d/busy", messageType(response), answer.ID, answer.Code, maxCalls+1)
	}
}

func TestStorageGetAnswerCountsAgainstBudget(t *testing.T) {
	storage, err := services.NewStorage(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	if err := storage.Put("large", bytes.Repeat([]byte("x"), services.MaxDocumentBytes)); err != nil {
		t.Fatal(err)
	}

	guest := newBudgetedGuest(Config{
		Storage: storage,
		GateService: func(string) error {
			return nil
		},
	})
	server, client := net.Pipe()
	guest.writer = newLaneWriter(server)

	t.Cleanup(func() {
		_ = client.Close()

		guest.writer.close()
	})

	held := int64(maxHeldBytes) - int64(services.MaxDocumentBytes)/2

	if !guest.budget.Reserve(held) {
		t.Fatal("could not reserve the existing host budget")
	}

	if err := guest.handleServiceCall(1, "storage.get", map[string]json.RawMessage{
		"name": json.RawMessage(`"large"`),
	}, nil, nil); err != nil {
		t.Fatalf("handle storage.get: %v", err)
	}

	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}

	response, err := frame.DecodeFrame(client)
	if err != nil {
		t.Fatalf("read storage.get answer: %v", err)
	}

	var answer struct {
		Code string `json:"code"`
	}

	if err := decodeHeader(response.Header, &answer); err != nil {
		t.Fatal(err)
	}

	if messageType(response) != "err" || answer.Code != string(services.CodeBusy) || len(response.Payload) != 0 {
		t.Fatalf("storage.get answer = %s/%s payload=%d, want err/busy without payload", messageType(response), answer.Code, len(response.Payload))
	}
}

func newBlockedStorageGet(t *testing.T) (*Guest, net.Conn, func()) {
	t.Helper()

	payload := bytes.Repeat([]byte("x"), 1<<20)
	storage, err := services.NewStorage(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	if err := storage.Put("large", payload); err != nil {
		t.Fatal(err)
	}

	server, client := net.Pipe()
	enteredWrite := make(chan struct{})
	allowWrite := make(chan struct{})
	var enteredOnce sync.Once
	var allowOnce sync.Once
	releaseWrite := func() {
		allowOnce.Do(func() { close(allowWrite) })
	}
	guest := newBudgetedGuest(Config{
		Storage: storage,
		GateService: func(string) error {
			return nil
		},
	})
	guest.writer = newLaneWriter(server, laneWriterOptions{
		beforeWrite: func(frame.Frame) {
			enteredOnce.Do(func() { close(enteredWrite) })
			<-allowWrite
		},
	})

	t.Cleanup(func() {
		releaseWrite()

		_ = client.Close()

		guest.writer.close()
	})

	if err := guest.handleServiceCall(1, "storage.get", map[string]json.RawMessage{
		"name": json.RawMessage(`"large"`),
	}, nil, nil); err != nil {
		t.Fatalf("handle storage.get: %v", err)
	}

	select {
	case <-enteredWrite:
	case <-time.After(time.Second):
		t.Fatal("storage.get answer did not reach the writer")
	}

	return guest, client, releaseWrite
}

func TestServiceCallLeavesCallTableBeforeAnswerWrite(t *testing.T) {
	guest, _, _ := newBlockedStorageGet(t)

	guest.hostCallMu.Lock()

	callCount := len(guest.hostCalls)

	guest.hostCallMu.Unlock()

	if callCount != 0 {
		t.Fatalf("host calls while answer write is blocked = %d, want 0", callCount)
	}
}

func TestStorageGetAnswerUsesOneFrameBudget(t *testing.T) {
	guest, client, releaseWrite := newBlockedStorageGet(t)

	if used := guest.budget.Used(); used < 1<<20 {
		t.Fatalf("held storage.get payload budget = %d, want at least %d", used, 1<<20)
	}

	releaseWrite()

	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}

	answer, err := frame.DecodeFrame(client)
	if err != nil {
		t.Fatalf("read storage.get answer frame: %v", err)
	}

	if messageType(answer) != "ok" || len(answer.Payload) != 1<<20 {
		t.Fatalf("storage.get answer = %q with %d bytes, want one 1 MiB ok frame", messageType(answer), len(answer.Payload))
	}

	for _, field := range []string{"more", "size"} {
		if _, ok := answer.Header[field]; ok {
			t.Fatalf("one-frame storage.get answer has legacy %q field: %#v", field, answer.Header)
		}
	}

	if err := client.SetReadDeadline(time.Now().Add(25 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}

	if _, err := frame.DecodeFrame(client); err == nil {
		t.Fatal("storage.get answer used more than one frame")
	} else if timeout, ok := err.(net.Error); !ok || !timeout.Timeout() {
		t.Fatalf("read after storage.get answer = %v, want timeout with no second frame", err)
	}
}

func TestStoragePutPreflightRejectsBeforeBuffering(t *testing.T) {
	storage, err := services.NewStorage(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	allowStorage := func(string) error { return nil }
	tests := []struct {
		name   string
		config Config
		size   int64
		want   string
	}{
		{name: "above document limit", config: Config{Storage: storage, GateService: allowStorage}, size: int64(services.MaxDocumentBytes + 1), want: string(services.CodeLimit)},
		{name: "above call budget", config: Config{Storage: storage, GateService: allowStorage}, size: maxHeldBytes + 1, want: string(services.CodeLimit)},
		{name: "gate refuses configured storage", config: Config{Storage: storage, GateService: func(string) error {
			return &services.Error{Code: services.CodeNotPermitted, Message: "storage is not declared"}
		}}, size: int64(services.MaxDocumentBytes + 1), want: string(services.CodeNotPermitted)},
		{name: "undeclared", config: Config{}, size: int64(services.MaxDocumentBytes + 1), want: string(services.CodeNotPermitted)},
		{name: "storage unavailable", config: Config{GateService: allowStorage}, size: int64(services.MaxDocumentBytes + 1), want: string(services.CodeNotPermitted)},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			guest := newBudgetedGuest(test.config)
			server, client := net.Pipe()
			guest.writer = newLaneWriter(server)

			t.Cleanup(func() { _ = client.Close(); guest.writer.close() })

			if err := client.SetReadDeadline(time.Now().Add(300 * time.Millisecond)); err != nil {
				t.Fatal(err)
			}

			header := makeFrame("call", map[string]any{"id": uint64(1), "op": "storage.put", "name": "state"}, nil).Header

			if err := guest.handleOversizedFrame(&frame.PayloadTooLargeError{Header: header, PayloadBytes: test.size, Limit: maxCallPayload}); err != nil {
				t.Fatal(err)
			}

			response, err := frame.DecodeFrame(client)
			if err != nil {
				t.Fatalf("read early storage.put answer: %v", err)
			}

			var answer struct {
				Code string `json:"code"`
			}

			if err := decodeHeader(response.Header, &answer); err != nil {
				t.Fatal(err)
			}

			if messageType(response) != "err" || answer.Code != test.want {
				t.Fatalf("storage.put answer = %s/%s, want err/%s", messageType(response), answer.Code, test.want)
			}

			if used := guest.budget.Used(); used != 0 {
				t.Fatalf("rejected storage.put buffered %d bytes", used)
			}
		})
	}
}

func TestStoragePutChecksGateBeforeWrite(t *testing.T) {
	storage, err := services.NewStorage(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	gateCalls := 0
	guest := newBudgetedGuest(Config{
		Storage: storage,
		GateService: func(service string) error {
			gateCalls++

			if service != services.ServiceStorage {
				t.Errorf("gate service = %q, want %q", service, services.ServiceStorage)
			}

			return &services.Error{Code: services.CodeNotPermitted, Message: "storage is not declared"}
		},
	})
	server, client := net.Pipe()
	guest.writer = newLaneWriter(server)

	t.Cleanup(func() {
		_ = client.Close()

		guest.writer.close()
	})

	if err := guest.handleServiceCall(1, "storage.put", map[string]json.RawMessage{
		"name": json.RawMessage(`"state"`),
	}, []byte("value"), nil); err != nil {
		t.Fatalf("handle denied storage.put: %v", err)
	}

	if err := client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	response, err := frame.DecodeFrame(client)
	if err != nil {
		t.Fatalf("read storage.put answer: %v", err)
	}

	var answer struct {
		Code string `json:"code"`
	}

	if err := decodeHeader(response.Header, &answer); err != nil {
		t.Fatal(err)
	}

	if messageType(response) != "err" || answer.Code != string(services.CodeNotPermitted) {
		t.Fatalf("storage.put answer = %s/%s, want err/not_permitted", messageType(response), answer.Code)
	}

	if gateCalls != 1 {
		t.Fatalf("storage gate calls = %d, want 1", gateCalls)
	}

	if _, err := storage.Get("state"); services.CodeOf(err) != services.CodeNotFound {
		t.Fatalf("denied storage.put left a document: %v", err)
	}
}

func equalServices(left, right map[string]int) bool {
	if len(left) != len(right) {
		return false
	}

	for name, version := range right {
		if left[name] != version {
			return false
		}
	}

	return true
}

type blockedConn struct {
	mu      sync.Mutex
	buffer  bytes.Buffer
	started chan struct{}
	release chan struct{}
	closed  chan struct{}
	close   sync.Once
	once    sync.Once
}

func (connection *blockedConn) Read([]byte) (int, error) { return 0, io.EOF }
func (connection *blockedConn) Write(value []byte) (int, error) {
	connection.once.Do(func() {
		close(connection.started)

		select {
		case <-connection.release:
		case <-connection.closed:
		}
	})
	connection.mu.Lock()

	defer connection.mu.Unlock()

	return connection.buffer.Write(value)
}
func (connection *blockedConn) Close() error {
	connection.close.Do(func() { close(connection.closed) })

	return nil
}
func (*blockedConn) LocalAddr() net.Addr              { return fakeAddr("local") }
func (*blockedConn) RemoteAddr() net.Addr             { return fakeAddr("remote") }
func (*blockedConn) SetDeadline(time.Time) error      { return nil }
func (*blockedConn) SetReadDeadline(time.Time) error  { return nil }
func (*blockedConn) SetWriteDeadline(time.Time) error { return nil }
func (connection *blockedConn) bytes() []byte {
	connection.mu.Lock()

	defer connection.mu.Unlock()

	return append([]byte(nil), connection.buffer.Bytes()...)
}

type fakeAddr string

func (address fakeAddr) Network() string { return string(address) }
func (address fakeAddr) String() string  { return string(address) }

func TestStorageCallWithoutServiceIsNotPermitted(t *testing.T) {
	guest := newBudgetedGuest(Config{GateService: func(string) error { return nil }})
	server, client := net.Pipe()
	guest.writer = newLaneWriter(server)

	t.Cleanup(func() { _ = client.Close(); guest.writer.close() })

	if err := guest.handleServiceCall(1, "storage.put", map[string]json.RawMessage{"name": json.RawMessage(`"large"`)}, []byte("value"), nil); err != nil {
		t.Fatal(err)
	}

	if err := client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	response, err := frame.DecodeFrame(client)
	if err != nil {
		t.Fatalf("read answer: %v", err)
	}

	var answer struct {
		Code string `json:"code"`
	}

	if err := decodeHeader(response.Header, &answer); err != nil {
		t.Fatal(err)
	}

	if messageType(response) != "err" || answer.Code != "not_permitted" {
		t.Fatalf("storage.put without a storage service = %s/%s, want err/not_permitted", messageType(response), answer.Code)
	}
}

func TestWireHeaders(t *testing.T) {
	headers := http.Header{"Content-Type": {"application/json"}, "X-Trace-Id": {"a", "b"}, "x-trace-id": {"c"}, "Upgrade": {"websocket"}}
	got := wireHeaders(headers, map[string]bool{"upgrade": true})

	if len(got) != 2 || !slices.Equal(got["x-trace-id"], []string{"a", "b", "c"}) {
		t.Fatalf("wireHeaders = %v, want content-type and one array of a, b, c for x-trace-id, no upgrade", got)
	}

	if wireHeaders(nil, nil) == nil {
		t.Fatal("no headers must be an empty object, not null")
	}
}
