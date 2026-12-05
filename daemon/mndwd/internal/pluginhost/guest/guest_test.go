package guest

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

func TestHelloCarriesLimitsServicesAndTypes(t *testing.T) {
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
		Clock        string         `json:"clock"`
		Types        []string       `json:"types"`
	}

	if err := decodeHeader(value.Header, &hello); err != nil {
		t.Fatal(err)
	}

	if messageType(value) != "hello" || hello.Proto != 1 || hello.Plugin.ID != "test.plugin" || hello.Plugin.Dir != "/plugins/test" || hello.Plugin.DataDir != "/data/test" {
		t.Fatalf("hello identity = %#v", hello)
	}

	if fmt.Sprint(hello.Args) != "[one two]" || hello.Clock != "local" || len(hello.Types) != 0 {
		t.Fatalf("hello args/clock/types = %v, %q, %v", hello.Args, hello.Clock, hello.Types)
	}

	if string(value.Header["args"]) != `["one","two"]` || string(value.Header["types"]) != `[]` || string(value.Header["capabilities"]) != `["exec:traceroute"]` {
		t.Fatalf("hello arrays args=%s types=%s capabilities=%s", value.Header["args"], value.Header["types"], value.Header["capabilities"])
	}

	emptyArrays := New(Config{}).helloFrame()

	if string(emptyArrays.Header["args"]) != `[]` || string(emptyArrays.Header["capabilities"]) != `[]` || string(emptyArrays.Header["types"]) != `[]` {
		t.Fatalf("empty hello arrays args=%s capabilities=%s types=%s", emptyArrays.Header["args"], emptyArrays.Header["capabilities"], emptyArrays.Header["types"])
	}

	if hello.Limits["frame"] != frame.MaxPayloadBytes || hello.Limits["calls"] != maxCalls || hello.Limits["reassembly"] != maxHeldBytes {
		t.Fatalf("hello limits = %#v", hello.Limits)
	}

	if !equalServices(hello.Services, services.Versions()) || fmt.Sprint(hello.Capabilities) != "[exec:traceroute]" {
		t.Fatalf("hello services/capabilities = %#v, %v", hello.Services, hello.Capabilities)
	}
}

func TestReadyWithUnknownTypesIsAccepted(t *testing.T) {
	ready := makeFrame("ready", map[string]any{"proto": 1, "types": []string{"trace.debug"}}, nil)

	types, _, err := validateReady(ready, nil)
	if err != nil {
		t.Fatalf("ready with an unknown announced type was rejected: %v", err)
	}

	if len(types) != 1 || types[0] != "trace.debug" {
		t.Fatalf("ready types = %v, want [trace.debug]", types)
	}
}

func TestGuestEnvironmentIsExplicit(t *testing.T) {
	got := childEnvironment()

	if len(got) != 2 || got[0] != "MNDW_HOST_FD=3" || got[1] != "MNDW_HOST_PROTOCOL=1" {
		t.Fatalf("guest environment = %v, want only the two protocol variables", got)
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

	first := makeFrame("data", map[string]any{"sid": 1, "kind": "text", "size": 6, "more": true}, []byte("abc"))

	if err := guest.handleDataPiece(first); err != nil {
		t.Fatalf("first data piece for ended stream: %v", err)
	}

	partial := guest.inbound[callKey{typeName: "data", id: 1}]

	if partial == nil || !partial.discard {
		t.Fatalf("ended stream partial = %#v, want a discard partial", partial)
	}

	guest.removeStream(stream)

	continuation := makeFrame("data", map[string]any{"sid": 1, "more": false}, []byte("def"))

	if err := guest.handleDataPiece(continuation); err != nil {
		t.Fatalf("continuation for ended stream: %v", err)
	}

	if _, ok := guest.inbound[callKey{typeName: "data", id: 1}]; ok {
		t.Fatal("ended stream continuation left a partial message allocated")
	}

	if err := guest.handleDataPiece(makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("late"))); err != nil {
		t.Fatalf("unfragmented data for removed stream: %v", err)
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

	err := guest.handleDataPiece(makeFrame("data", map[string]any{"sid": 1, "kind": "text"}, []byte("wrong kind")))
	if err == nil {
		t.Fatal("data on a live process stream was accepted")
	}
}

func TestDiscardedDataContinuationCannotExceedDeclaredSize(t *testing.T) {
	guest := New(Config{})

	guest.nextStreamID.Store(1)

	first := makeFrame("data", map[string]any{"sid": 1, "kind": "text", "size": 5, "more": true}, []byte("abc"))

	if err := guest.handleDataPiece(first); err != nil {
		t.Fatal(err)
	}

	continuation := makeFrame("data", map[string]any{"sid": 1, "more": false}, []byte("def"))

	if err := guest.handleDataPiece(continuation); err == nil {
		t.Fatal("discarded continuation exceeded its declared size without a protocol error")
	}
}

func TestMessageWithinWindowWaitsForWholeCredit(t *testing.T) {
	hostConnection, guestConnection := net.Pipe()

	defer guestConnection.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(hostConnection)

	defer guest.writer.close()

	window := uint64(10)
	stream := newGuestStream(1, streamProcess, 1, nil, "lines", &window)

	defer stream.finish()

	if got := stream.reserve(6); got != 6 {
		t.Fatalf("initial reservation = %d, want 6", got)
	}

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

	select {
	case value := <-frames:
		t.Fatalf("message was split before whole credit arrived: %#v", value)
	case err := <-sent:
		t.Fatalf("message send completed before whole credit arrived: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	stream.mu.Lock()

	if err := stream.credits.returnBytes(6); err != nil {
		stream.mu.Unlock()
		t.Fatal(err)
	}

	stream.mu.Unlock()
	stream.signal()

	var value frame.Frame

	select {
	case value = <-frames:
	case <-time.After(time.Second):
		t.Fatal("whole message was not sent after enough credit arrived")
	}

	if messageType(value) != "data" || string(value.Payload) != "bbbbbbbb" {
		t.Fatalf("message frame = %q %q, want one full data frame", messageType(value), value.Payload)
	}

	if _, ok := value.Header["more"]; ok {
		t.Fatalf("unfragmented message has more field: %#v", value.Header)
	}

	if _, ok := value.Header["size"]; ok {
		t.Fatalf("unfragmented message has size field: %#v", value.Header)
	}

	select {
	case err := <-sent:
		if err != nil {
			t.Fatalf("send message: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("send did not complete after writer accepted the frame")
	}
}

func TestCallInPiecesArrivesWhole(t *testing.T) {
	payload := bytes.Repeat([]byte("body"), frame.MaxPayloadBytes/2)
	frames, err := callFrames("call", 7, "http.request", map[string]any{"route": "upload", "method": "POST"}, payload)
	if err != nil {
		t.Fatal(err)
	}

	if len(frames) < 2 {
		t.Fatalf("call produced %d frame(s), want pieces", len(frames))
	}

	var joined []byte

	for index, value := range frames {
		if messageType(value) != "call" {
			t.Fatalf("piece %d type = %q", index, messageType(value))
		}

		if index == 0 {
			var first struct {
				ID     uint64 `json:"id"`
				Op     string `json:"op"`
				Route  string `json:"route"`
				Size   int    `json:"size"`
				More   bool   `json:"more"`
				Method string `json:"method"`
			}

			if err := decodeHeader(value.Header, &first); err != nil {
				t.Fatal(err)
			}

			if first.ID != 7 || first.Op != "http.request" || first.Route != "upload" || first.Method != "POST" || first.Size != len(payload) || !first.More {
				t.Fatalf("first piece header = %+v", first)
			}
		} else {
			if len(value.Header) != 3 || string(value.Header["id"]) != "7" {
				t.Fatalf("continuation %d header = %#v", index, value.Header)
			}
		}

		joined = append(joined, value.Payload...)
	}

	if !bytes.Equal(joined, payload) {
		t.Fatalf("joined payload has %d bytes, want %d", len(joined), len(payload))
	}
}

func TestSixteenLargeCallsOverBudgetGetBusy(t *testing.T) {
	server, client := net.Pipe()

	defer client.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(server)

	answers := make(chan frame.Frame, 32)
	readerDone := make(chan struct{})

	go func() {
		defer close(readerDone)

		for {
			value, err := frame.DecodeFrame(client)
			if err != nil {
				return
			}

			answers <- value
		}
	}()

	defer guest.writer.close()

	for id := uint64(1); id <= maxCalls; id++ {
		value := makeCallPiece(id, 1<<20, true, bytes.Repeat([]byte("x"), frame.MaxPayloadBytes))

		if err := guest.handlePiece(value); err != nil {
			t.Fatalf("first piece for call %d: %v", id, err)
		}
	}

	for id := uint64(1); id <= maxCalls; id++ {
		value := makeCallPiece(id, 0, false, bytes.Repeat([]byte("x"), (1<<20)-frame.MaxPayloadBytes))

		if err := guest.handlePiece(value); err != nil {
			t.Fatalf("last piece for call %d: %v", id, err)
		}
	}

	busy, unsupported := 0, 0

	for index := 0; index < maxCalls; index++ {
		select {
		case value := <-answers:
			var response struct {
				Code string `json:"code"`
			}

			if err := decodeHeader(value.Header, &response); err != nil {
				t.Fatal(err)
			}

			switch response.Code {
			case "busy":
				busy++
			case "unsupported":
				unsupported++
			default:
				t.Fatalf("call response code = %q", response.Code)
			}
		case <-readerDone:
			t.Fatalf("writer ended after %d responses", index)
		case <-time.After(time.Second):
			t.Fatalf("writer did not answer call %d", index+1)
		}
	}

	if busy != maxCalls-maxHeldBytes/(1<<20) || unsupported != maxHeldBytes/(1<<20) {
		t.Fatalf("responses busy=%d unsupported=%d, want 12 and 4", busy, unsupported)
	}
}

func TestUnknownOpGetsUnsupported(t *testing.T) {
	server, client := net.Pipe()

	defer client.Close()

	guest := New(Config{})
	guest.writer = newLaneWriter(server)

	defer guest.writer.close()

	response := make(chan frame.Frame, 1)

	go func() {
		value, _ := frame.DecodeFrame(client)
		response <- value
	}()

	if err := guest.handlePiece(makeFrame("call", map[string]any{"id": 4, "op": "future.operation"}, nil)); err != nil {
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

func TestCancelNeverPassesItsCall(t *testing.T) {
	connection := &blockedConn{started: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})}
	writer := newLaneWriter(connection)

	defer writer.close()

	dataDone := make(chan error, 1)

	go func() {
		dataDone <- writer.writeData(makeFrame("data", map[string]any{"sid": 2}, []byte("x")))
	}()

	select {
	case <-connection.started:
	case <-time.After(time.Second):
		t.Fatal("writer did not start the first data frame")
	}

	callBatch := writeBatch{frames: []frame.Frame{
		makeFrame("call", map[string]any{"id": 9, "op": "http.request", "more": true, "size": 1}, []byte("a")),
		makeFrame("call", map[string]any{"id": 9, "more": false}, []byte("b")),
	}, done: make(chan error, 1)}
	cancelBatch := writeBatch{frames: []frame.Frame{makeFrame("cancel", map[string]any{"id": 9}, nil)}, done: make(chan error, 1)}
	writer.control <- callBatch
	writer.control <- cancelBatch

	close(connection.release)

	for name, done := range map[string]<-chan error{
		"first data frame": dataDone,
		"call batch":       callBatch.done,
		"cancel batch":     cancelBatch.done,
	} {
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

	for _, want := range []string{"data", "call", "call", "cancel"} {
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

func TestCallPieceContractFixtures(t *testing.T) {
	fixtures := readCallPieceFixtures(t)

	for _, name := range []string{"call-pieces", "busy-payload"} {
		t.Run(name, func(t *testing.T) {
			server, client := net.Pipe()
			guest := New(Config{})
			guest.writer = newLaneWriter(server)

			t.Cleanup(guest.writer.close)

			if err := client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}

			if name == "busy-payload" && !guest.callBudget.reserve(maxHeldBytes) {
				t.Fatal("could not reserve fixture budget")
			}

			responses := make(chan frame.Frame, 1)
			readErrors := make(chan error, 1)

			go func() {
				value, err := frame.DecodeFrame(client)
				if err != nil {
					readErrors <- err

					return
				}

				responses <- value
			}()

			for _, fixtureFrame := range fixtures[name] {
				if fixtureFrame.From != "guest" {
					continue
				}

				wire, err := hex.DecodeString(fixtureFrame.Hex)
				if err != nil {
					t.Fatalf("decode fixture frame: %v", err)
				}

				value, err := frame.DecodeFrame(bytes.NewReader(wire))
				if err != nil {
					t.Fatalf("decode fixture protocol frame: %v", err)
				}

				if err := guest.handlePiece(value); err != nil {
					t.Fatalf("handle fixture frame: %v", err)
				}
			}

			var response frame.Frame

			select {
			case response = <-responses:
			case err := <-readErrors:
				t.Fatalf("read fixture response: %v", err)
			case <-time.After(time.Second):
				t.Fatal("guest did not answer contract fixture")
			}

			var result struct {
				Code string `json:"code"`
			}

			if err := decodeHeader(response.Header, &result); err != nil {
				t.Fatal(err)
			}

			want := "unsupported"

			if name == "busy-payload" {
				want = "busy"
			}

			if messageType(response) != "err" || result.Code != want {
				t.Fatalf("fixture response type=%q code=%q, want err/%s", messageType(response), result.Code, want)
			}
		})
	}
}

type callPieceFixture struct {
	From string `json:"from"`
	Hex  string `json:"hex"`
}

func readCallPieceFixtures(t *testing.T) map[string][]callPieceFixture {
	t.Helper()

	_, source, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("resolve guest test source path")
	}

	root := filepath.Clean(filepath.Join(filepath.Dir(source), "../../../../../contracts/hostproto/fixtures"))
	fixtures := make(map[string][]callPieceFixture)

	for _, name := range []string{"call-pieces", "busy-payload"} {
		data, err := os.ReadFile(filepath.Join(root, name+".json"))
		if err != nil {
			t.Fatalf("read %s fixture: %v", name, err)
		}

		var fixture struct {
			Frames []callPieceFixture `json:"frames"`
		}

		if err := json.Unmarshal(data, &fixture); err != nil {
			t.Fatalf("decode %s fixture: %v", name, err)
		}

		fixtures[name] = fixture.Frames
	}

	return fixtures
}

func makeCallPiece(id uint64, size int, more bool, payload []byte) frame.Frame {
	fields := map[string]any{"id": id, "more": more}

	if size > 0 {
		fields["op"] = "unknown.operation"
		fields["size"] = size
	}

	return makeFrame("call", fields, payload)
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
