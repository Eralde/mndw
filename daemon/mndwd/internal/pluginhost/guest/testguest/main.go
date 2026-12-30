package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"mndwd/internal/pluginhost/frame"
)

// messageOverhead is the protocol's fixed cost per message on a stream: a credit is the payload length plus this.
const messageOverhead = 64

type storageCall struct {
	Op           string `json:"op"`
	Name         string `json:"name"`
	Payload      string `json:"payload"`
	PayloadBytes int    `json:"payloadBytes"`
}

type rciRequest struct {
	Target        string `json:"target"`
	Method        string `json:"method"`
	Path          string `json:"path"`
	Body          string `json:"body"`
	TimeoutMS     int64  `json:"timeoutMs"`
	CancelAfterMS int    `json:"cancelAfterMs"`
}

type script struct {
	NoReady                      bool          `json:"noReady"`
	IgnoreEOF                    bool          `json:"ignoreEOF"`
	IgnorePing                   bool          `json:"ignorePing"`
	IgnoreShutdown               bool          `json:"ignoreShutdown"`
	ShutdownExitCode             int           `json:"shutdownExitCode"`
	IgnoreDiagnostics            bool          `json:"ignoreDiagnostics"`
	UnknownType                  bool          `json:"unknownType"`
	UnknownOp                    bool          `json:"unknownOp"`
	BudgetReplies                bool          `json:"budgetReplies"`
	HoldRepliesUntil             int           `json:"holdRepliesUntil"`
	BusyReply                    bool          `json:"busyReply"`
	HoldHTTPReply                bool          `json:"holdHttpReply"`
	Stderr                       string        `json:"stderr"`
	Stdout                       string        `json:"stdout"`
	FDReportFile                 string        `json:"fdReportFile"`
	EnvironmentFile              string        `json:"environmentFile"`
	EOFMarkerFile                string        `json:"eofMarkerFile"`
	PIDFile                      string        `json:"pidFile"`
	ExitAfterMS                  int           `json:"exitAfterMs"`
	SpawnStderrChild             bool          `json:"spawnStderrChild"`
	ReplyStatus                  int           `json:"replyStatus"`
	ReplyBody                    string        `json:"replyBody"`
	ReplyBodyBytes               int           `json:"replyBodyBytes"`
	DiagnosticsBodyBytes         int           `json:"diagnosticsBodyBytes"`
	EchoRequestBody              bool          `json:"echoRequestBody"`
	RefuseRoutes                 []string      `json:"refuseRoutes"`
	Window                       uint64        `json:"window"`
	WSOpenResponseBytes          int           `json:"wsOpenResponseBytes"`
	WSOpenResponseRoute          string        `json:"wsOpenResponseRoute"`
	StartProcess                 bool          `json:"startProcess"`
	StartProcessCount            int           `json:"startProcessCount"`
	RequestExtraProcess          bool          `json:"requestExtraProcess"`
	StartProcessOnWS             bool          `json:"startProcessOnWs"`
	ProcessPath                  string        `json:"processPath"`
	ProcessArgs                  []string      `json:"processArgs"`
	ProcessWindow                uint64        `json:"processWindow"`
	ProcessMaxLineBytes          int           `json:"processMaxLineBytes"`
	ProcessStdout                string        `json:"processStdout"`
	ProcessCommand               string        `json:"processCommand"`
	ProcessEnv                   []string      `json:"processEnv"`
	SendLargeOnWS                bool          `json:"sendLargeOnWs"`
	LargeSendRoute               string        `json:"largeSendRoute"`
	LargeMessageBytes            int           `json:"largeMessageBytes"`
	LargeSendCount               int           `json:"largeSendCount"`
	ReleaseLargeFile             string        `json:"releaseLargeFile"`
	BurstOnWS                    bool          `json:"burstOnWs"`
	BurstMessageCount            int           `json:"burstMessageCount"`
	BurstMessageBytes            int           `json:"burstMessageBytes"`
	BurstReleaseFile             string        `json:"burstReleaseFile"`
	NoCredit                     bool          `json:"noCredit"`
	CreditOnRelease              bool          `json:"creditOnRelease"`
	CreditAllOnRelease           bool          `json:"creditAllOnRelease"`
	RecordSizesOnly              bool          `json:"recordSizesOnly"`
	PauseAfterFirstData          bool          `json:"pauseAfterFirstData"`
	PauseAfterFirstDataTimeoutMS int           `json:"pauseAfterFirstDataTimeoutMs"`
	ReleaseFile                  string        `json:"releaseFile"`
	EventFile                    string        `json:"eventFile"`
	CwdFile                      string        `json:"cwdFile"`
	StorageCalls                 []storageCall `json:"storageCalls"`
	HistoryStatusCall            bool          `json:"historyStatusCall"`
	EventSubscribe               bool          `json:"eventSubscribe"`
	EventTopics                  []string      `json:"eventTopics"`
	EventAfter                   string        `json:"eventAfter"`
	EventWindow                  uint64        `json:"eventWindow"`
	RCIRequest                   *rciRequest   `json:"rciRequest"`
	Traceroute                   bool          `json:"traceroute"`
	DelayWSOpenMS                int           `json:"delayWsOpenMs"`
	NeverAnswerWSOpen            bool          `json:"neverAnswerWsOpen"`
	DataBeforeWSOpen             bool          `json:"dataBeforeWsOpen"`
	ExpectProcessError           bool          `json:"expectProcessError"`
	ProcessCapture               bool          `json:"processCapture"`
	CaptureCommand               string        `json:"captureCommand"`
	CaptureTimeoutMS             int           `json:"captureTimeoutMs"`
	CaptureReleaseFile           string        `json:"captureReleaseFile"`
	CallPayload                  bool          `json:"callPayload"`
	CallPayloadBytes             int           `json:"callPayloadBytes"`
	CallPayloadReleaseFile       string        `json:"callPayloadReleaseFile"`
	CallPayloadAfterData         int           `json:"callPayloadAfterData"`
	OversizedDataOnWS            bool          `json:"oversizedDataOnWs"`
	OversizedDataBytes           int           `json:"oversizedDataBytes"`
	SignalProcess                bool          `json:"signalProcess"`
	SignalName                   string        `json:"signalName"`
	StopProcessNoGrace           bool          `json:"stopProcessNoGrace"`
	StopAfterProcessData         bool          `json:"stopAfterProcessData"`
	StopProcessOnShutdown        bool          `json:"stopProcessOnShutdown"`
	CaptureOnWS                  bool          `json:"captureOnWs"`
	AcceptTimeoutMS              int           `json:"acceptTimeoutMs"`
	ProcessTimeoutMS             int64         `json:"processTimeoutMs"`
	HostTimerAfterMS             int64         `json:"hostTimerAfterMs"`
	HostTimerEveryMS             int64         `json:"hostTimerEveryMs"`
	RCICalls                     bool          `json:"rciCalls"`
	StartHostTimer               bool          `json:"startHostTimer"`
	HostTimerCount               int           `json:"hostTimerCount"`
	CancelHostTimerAfter         int           `json:"cancelHostTimerAfter"`
	// HostTimerChain sets one-shot timers 1..n one after another: the next when the last has fired.
	HostTimerChain int `json:"hostTimerChain"`
	// ReplaceFirstHostTimer cancels timer 1 once every first timer.set has answered, then sets one timer more.
	ReplaceFirstHostTimer bool `json:"replaceFirstHostTimer"`
}

type heldReply struct {
	id     uint64
	status int
	body   []byte
}

type largeMessage struct {
	sid     uint64
	payload []byte
}

var unknownOpResult string

var errSelfExitTimer = errors.New("test guest self-exit timer")

func main() {
	if len(os.Args) != 2 {
		println("testguest: expected one script file")

		return
	}

	if err := run(os.Args[1]); err != nil && !errors.Is(err, io.EOF) {
		if errors.Is(err, errSelfExitTimer) {
			panic(err)
		}

		println("testguest: " + err.Error())
	}
}

func run(scriptPath string) error {
	data, err := os.ReadFile(scriptPath)
	if err != nil {
		return err
	}

	var behavior script

	if err := json.Unmarshal(data, &behavior); err != nil {
		return fmt.Errorf("decode script: %w", err)
	}

	if behavior.PIDFile != "" {
		if err := os.WriteFile(behavior.PIDFile, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
			return err
		}
	}

	hostFile := os.NewFile(3, "mndw-host")

	if hostFile == nil {
		return errors.New("descriptor 3 is missing")
	}

	defer hostFile.Close()

	reader := bufio.NewReader(hostFile)
	hello, err := frame.DecodeFrame(reader)
	if err != nil {
		return fmt.Errorf("read hello: %w", err)
	}

	var helloHeader struct {
		Type string `json:"t"`
	}

	if err := json.Unmarshal(mustJSON(hello.Header), &helloHeader); err != nil || helloHeader.Type != "hello" {
		return errors.New("testguest: expected hello frame")
	}

	var exitTimer <-chan time.Time

	if behavior.ExitAfterMS > 0 {
		timer := time.NewTimer(time.Duration(behavior.ExitAfterMS) * time.Millisecond)

		defer timer.Stop()

		exitTimer = timer.C
	}

	if behavior.FDReportFile != "" {
		if err := writeFDReport(behavior.FDReportFile); err != nil {
			return err
		}
	}

	if behavior.EnvironmentFile != "" {
		output, err := exec.Command("/usr/bin/env").Output()
		if err != nil {
			return fmt.Errorf("read child environment: %w", err)
		}

		if err := os.WriteFile(behavior.EnvironmentFile, output, 0o600); err != nil {
			return err
		}
	}

	if behavior.CwdFile != "" {
		workingDir, err := os.Getwd()
		if err != nil {
			return fmt.Errorf("read guest working directory: %w", err)
		}

		if err := os.WriteFile(behavior.CwdFile, []byte(workingDir), 0o600); err != nil {
			return err
		}
	}

	if behavior.Stderr != "" {
		println(behavior.Stderr)
	}

	if behavior.Stdout != "" {
		fmt.Println(behavior.Stdout)
	}

	if behavior.NoReady {
		copyDone := make(chan error, 1)

		go func() {
			_, err := io.Copy(io.Discard, reader)
			copyDone <- err
		}()

		select {
		case err := <-copyDone:
			if behavior.IgnoreEOF {
				time.Sleep(3 * time.Second)

				return nil
			}

			return err
		case <-exitTimer:
			return errSelfExitTimer
		}
	}

	if err := writeFrame(hostFile, "ready", map[string]any{"proto": 1}); err != nil {
		return err
	}

	state := &protocolState{host: hostFile, reader: reader, behavior: behavior, processSocket: make(map[uint64]uint64), storageCallIDs: make(map[uint64]storageCall)}

	state.record(map[string]any{"type": "hello", "header": hello.Header})

	if behavior.HostTimerAfterMS > 0 || behavior.StartHostTimer {
		timerCount := behavior.HostTimerCount

		if timerCount <= 0 || behavior.HostTimerChain > 0 {
			timerCount = 1
		}

		state.hostTimerCallIDs = make(map[uint64]uint64, timerCount)
		state.timerEvents = make(map[uint64]int, timerCount)

		for timerID := 1; timerID <= timerCount; timerID++ {
			if err := state.setHostTimer(uint64(timerID)); err != nil {
				return err
			}
		}
	}

	processCount := behavior.StartProcessCount

	if processCount < 1 && behavior.StartProcess {
		processCount = 1
	}

	var firstProcessSID uint64

	for index := 0; index < processCount; index++ {
		sid, err := state.startProcess("plugin", 0)
		if err != nil {
			return err
		}

		if index == 0 {
			firstProcessSID = sid
		}
	}

	if behavior.SignalProcess && firstProcessSID != 0 {
		state.nextCallID++

		if err := state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "process.signal", "sid": firstProcessSID, "name": behavior.SignalName}); err != nil {
			return err
		}
	}

	if behavior.StopProcessNoGrace && !behavior.StopAfterProcessData && firstProcessSID != 0 {
		state.nextCallID++

		if err := state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "process.stop", "sid": firstProcessSID}); err != nil {
			return err
		}
	}

	if behavior.RequestExtraProcess {
		expectProcessError := state.behavior.ExpectProcessError
		state.behavior.ExpectProcessError = true
		_, err := state.startProcess("plugin", 0)
		state.behavior.ExpectProcessError = expectProcessError

		if err != nil {
			return err
		}
	}

	if behavior.RCICalls {
		state.nextCallID++
		state.rciTargetsCallID = state.nextCallID

		if err := state.sendFrame("call", map[string]any{"id": state.rciTargetsCallID, "op": "rci.targets"}); err != nil {
			return err
		}

		state.nextCallID++
		state.rciRequestCallID = state.nextCallID

		if err := state.sendFrame("call", map[string]any{
			"id": state.rciRequestCallID, "op": "rci.request", "target": "router", "method": "GET", "path": "/ndm",
		}); err != nil {
			return err
		}
	}

	if behavior.RCIRequest != nil {
		request := behavior.RCIRequest
		state.nextCallID++
		state.rciRequestCallID = state.nextCallID
		fields := map[string]any{
			"id": state.rciRequestCallID, "op": "rci.request", "target": request.Target,
			"method": request.Method, "path": request.Path,
		}

		if request.TimeoutMS > 0 {
			fields["timeoutMs"] = request.TimeoutMS
		}

		if request.Body != "" {
			if err := state.sendPayload("call", fields, []byte(request.Body)); err != nil {
				return err
			}
		} else if err := state.sendFrame("call", fields); err != nil {
			return err
		}

		if request.CancelAfterMS > 0 {
			callID := state.rciRequestCallID

			time.AfterFunc(time.Duration(request.CancelAfterMS)*time.Millisecond, func() {
				_ = state.sendFrame("cancel", map[string]any{"id": callID})
			})
		}
	}

	if len(behavior.StorageCalls) > 0 {
		if err := state.sendNextStorageCall(); err != nil {
			return err
		}
	}

	if behavior.HistoryStatusCall {
		state.nextCallID++
		state.historyCallID = state.nextCallID

		if err := state.sendFrame("call", map[string]any{"id": state.historyCallID, "op": "history.status"}); err != nil {
			return err
		}
	}

	if behavior.EventSubscribe {
		state.nextCallID++
		fields := map[string]any{"id": state.nextCallID, "op": "events.subscribe", "topics": behavior.EventTopics}

		if behavior.EventAfter != "" {
			fields["after"] = behavior.EventAfter
		}

		if behavior.EventWindow > 0 {
			fields["window"] = behavior.EventWindow
		}

		if err := state.sendFrame("call", fields); err != nil {
			return err
		}
	}

	if behavior.ProcessCapture {
		if behavior.CaptureReleaseFile != "" {
			if err := waitForRelease(behavior.CaptureReleaseFile, 3*time.Second); err != nil {
				return err
			}
		}

		state.nextCallID++

		if err := state.sendFrame("call", map[string]any{
			"id": state.nextCallID, "op": "process.capture", "path": "/bin/sh",
			"args": []string{"-c", behavior.CaptureCommand}, "timeoutMs": behavior.CaptureTimeoutMS,
			"maxStdoutBytes": 1024, "maxStderrBytes": 1024, "scope": "plugin",
		}); err != nil {
			return err
		}
	}

	if behavior.CallPayload {
		if err := waitForRelease(behavior.CallPayloadReleaseFile, 3*time.Second); err != nil {
			return err
		}

		state.nextCallID++
		payloadBytes := behavior.CallPayloadBytes

		if payloadBytes == 0 {
			payloadBytes = 1 << 20
		}

		payload := bytes.Repeat([]byte("x"), payloadBytes)

		if err := writePayload(hostFile, "call", map[string]any{"id": state.nextCallID, "op": "future.operation"}, payload); err != nil {
			return err
		}
	}

	if behavior.EOFMarkerFile != "" {
		for {
			_, err := decodeFrame(reader, exitTimer)
			if err != nil {
				if errors.Is(err, io.EOF) {
					return os.WriteFile(behavior.EOFMarkerFile, []byte("eof"), 0o600)
				}

				return err
			}
		}
	}

	if behavior.UnknownType {
		if err := writeFrame(hostFile, "not-a-type", nil); err != nil {
			return err
		}

		copyDone := make(chan error, 1)

		go func() {
			_, err := io.Copy(io.Discard, reader)
			copyDone <- err
		}()

		select {
		case err := <-copyDone:
			if behavior.IgnoreEOF {
				time.Sleep(3 * time.Second)

				return nil
			}

			return err
		case <-exitTimer:
			return errSelfExitTimer
		}
	}

	if behavior.UnknownOp {
		if err := writeFrame(hostFile, "call", map[string]any{"id": 990, "op": "future.operation"}); err != nil {
			return err
		}

		value, err := decodeFrame(reader, exitTimer)
		if err != nil {
			return fmt.Errorf("read unknown-op result: %w", err)
		}

		var result struct {
			Code string `json:"code"`
		}

		if value.Header["t"] == nil || json.Unmarshal(value.Header["t"], new(string)) != nil || json.Unmarshal(value.Header["code"], &result.Code) != nil {
			return errors.New("invalid unknown-op response")
		}

		unknownOpResult = result.Code

		state.record(map[string]any{"type": "unknown.op.result", "code": result.Code})
	}

	var budgetReplyIDs []uint64
	var heldReplies []heldReply
	heldRepliesReleased := false

	for {
		value, err := decodeFrame(reader, exitTimer)
		if err != nil {
			return err
		}

		var header struct {
			Type    string `json:"t"`
			ID      uint64 `json:"id"`
			SID     uint64 `json:"sid"`
			TimerID uint64 `json:"timerId"`
			Message string `json:"message"`
			Op      string `json:"op"`
		}

		if err := json.Unmarshal(mustJSON(value.Header), &header); err != nil {
			return err
		}

		if header.Type == "shutdown" {
			state.record(map[string]any{"type": "shutdown", "deadlineMs": rawInt(value.Header, "deadlineMs")})

			if behavior.ShutdownExitCode != 0 {
				os.Exit(behavior.ShutdownExitCode)
			}

			if behavior.StopProcessOnShutdown && state.processSID != 0 {
				state.nextCallID++

				if err := state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "process.stop", "sid": state.processSID, "graceMs": 0}); err != nil {
					return err
				}
			}

			if !behavior.IgnoreShutdown {
				return nil
			}

			continue
		}

		if header.Type == "credit" {
			state.record(map[string]any{"type": "credit.received", "sid": header.SID, "bytes": rawInt(value.Header, "bytes")})

			continue
		}

		if header.Type == "data" {
			if err := state.handleData(value, header.SID); err != nil {
				return err
			}

			continue
		}

		if header.Type == "close" {
			state.record(map[string]any{"type": "close", "sid": header.SID, "code": rawInt(value.Header, "code"), "reason": rawString(value.Header, "reason"), "exitCode": rawInt(value.Header, "exitCode"), "signal": rawInt(value.Header, "signal"), "dropped": rawInt(value.Header, "dropped"), "stderr": string(value.Payload)})

			continue
		}

		if header.Type == "timer" {
			state.record(map[string]any{"type": "timer.fired", "timerId": header.TimerID, "atMs": rawInt(value.Header, "atMs")})

			if header.TimerID < uint64(state.behavior.HostTimerChain) {
				if err := state.setHostTimer(header.TimerID + 1); err != nil {
					return err
				}
			}

			state.timerEvents[header.TimerID]++
			cancelAfter := state.behavior.CancelHostTimerAfter

			if cancelAfter <= 0 {
				cancelAfter = 1
			}

			if state.timerEvents[header.TimerID] == cancelAfter {
				if err := state.cancelHostTimer(header.TimerID); err != nil {
					return err
				}
			}

			continue
		}

		if header.Type == "cancel" {
			state.record(map[string]any{"type": "cancel", "id": header.ID})

			continue
		}

		if header.Type == "ok" || header.Type == "err" {
			if timerID, ok := state.hostTimerCallIDs[header.ID]; ok {
				state.record(map[string]any{"type": "timer.set", "timerId": timerID, "frameType": header.Type, "code": rawString(value.Header, "code")})

				state.timerSetAnswers++

				if state.behavior.ReplaceFirstHostTimer && state.timerSetAnswers == state.behavior.HostTimerCount {
					if err := state.cancelHostTimer(1); err != nil {
						return err
					}
				}

				continue
			}

			if timerID, ok := state.hostTimerCancelCallIDs[header.ID]; ok {
				state.record(map[string]any{"type": "timer.cancelled", "timerId": timerID, "frameType": header.Type, "cancelled": rawBool(value.Header, "cancelled")})

				if state.behavior.ReplaceFirstHostTimer && timerID == 1 {
					if err := state.setHostTimer(uint64(state.behavior.HostTimerCount) + 1); err != nil {
						return err
					}
				}

				continue
			}

			if call, ok := state.storageCallIDs[header.ID]; ok {
				payload := value.Payload

				event := map[string]any{
					"type": "storage.result", "id": header.ID, "op": call.Op, "name": call.Name,
					"frameType": header.Type, "code": rawString(value.Header, "code"),
					"message": rawString(value.Header, "message"), "payloadBytes": len(payload),
					"payloadSHA256": fmt.Sprintf("%x", sha256.Sum256(payload)),
				}

				if len(payload) <= frame.MaxPayloadBytes {
					event["payload"] = string(payload)
				}

				state.record(event)
				delete(state.storageCallIDs, header.ID)

				state.storageCallIndex++

				if err := state.sendNextStorageCall(); err != nil {
					return err
				}

				continue
			}

			if header.ID == state.historyCallID {
				state.record(map[string]any{
					"type": "history.result", "id": header.ID, "frameType": header.Type,
					"code": rawString(value.Header, "code"), "message": rawString(value.Header, "message"),
					"payload": string(value.Payload),
				})

				continue
			}

			if header.ID == state.rciTargetsCallID || header.ID == state.rciRequestCallID {
				state.record(map[string]any{
					"type": "rci.result", "id": header.ID, "frameType": header.Type,
					"code": rawString(value.Header, "code"), "message": rawString(value.Header, "message"),
					"status": rawInt(value.Header, "status"), "payload": string(value.Payload),
				})

				continue
			}

			eventType := "process.result"

			if behavior.CallPayload || behavior.CallPayloadAfterData > 0 {
				eventType = "call.result"
			}

			state.record(map[string]any{
				"type": eventType, "id": header.ID, "frameType": header.Type,
				"code": rawString(value.Header, "code"), "exitCode": rawInt(value.Header, "exitCode"),
				"signal": rawInt(value.Header, "signal"), "stdoutBytes": rawInt(value.Header, "stdoutBytes"),
				"payload": string(value.Payload), "payloadHex": hex.EncodeToString(value.Payload),
			})

			continue
		}

		if header.Type != "call" {
			continue
		}

		payload := value.Payload

		if header.Op == "ws.open" {
			sid := rawUint(value.Header, "sid")

			state.record(map[string]any{
				"type": "ws.open.pending", "id": header.ID, "sid": sid, "route": rawString(value.Header, "route"),
				"query": rawString(value.Header, "query"), "headers": rawJSONValue(value.Header, "headers"),
				"protocol": rawString(value.Header, "protocol"),
			})

			if behavior.NeverAnswerWSOpen {
				continue
			}

			if behavior.DataBeforeWSOpen {
				if err := state.sendPayload("data", map[string]any{"sid": sid, "kind": "text"}, []byte("early")); err != nil {
					return err
				}
			}

			if behavior.DelayWSOpenMS > 0 {
				time.Sleep(time.Duration(behavior.DelayWSOpenMS) * time.Millisecond)
			}

			refused := false

			for _, route := range behavior.RefuseRoutes {
				if route == rawString(value.Header, "route") {
					refused = true
				}
			}

			if refused {
				if err := writeFrame(hostFile, "err", map[string]any{"id": header.ID, "status": 403, "message": "test refusal"}); err != nil {
					return err
				}

				state.record(map[string]any{"type": "ws.refuse", "sid": sid, "status": 403})

				continue
			}

			window := behavior.Window

			if window == 0 {
				window = 64 << 10
			}

			answer := map[string]any{"id": header.ID, "window": window}

			if behavior.WSOpenResponseBytes > 0 && (behavior.WSOpenResponseRoute == "" || behavior.WSOpenResponseRoute == rawString(value.Header, "route")) {
				payload := bytes.Repeat([]byte("x"), behavior.WSOpenResponseBytes)

				if err := writePayload(hostFile, "ok", answer, payload); err != nil {
					return err
				}
			} else if err := writeFrame(hostFile, "ok", answer); err != nil {
				return err
			}

			state.record(map[string]any{
				"type": "ws.open", "sid": sid, "route": rawString(value.Header, "route"), "window": window,
				"query": rawString(value.Header, "query"), "headers": rawJSONValue(value.Header, "headers"),
				"protocol": rawString(value.Header, "protocol"),
			})

			if behavior.StartProcessOnWS {
				if _, err := state.startProcess("connection", sid); err != nil {
					return err
				}
			}

			if behavior.CaptureOnWS {
				state.nextCallID++

				if err := state.sendFrame("call", map[string]any{
					"id": state.nextCallID, "op": "process.capture", "path": "/bin/sh",
					"args": []string{"-c", behavior.CaptureCommand}, "timeoutMs": behavior.CaptureTimeoutMS,
					"maxStdoutBytes": 1024, "maxStderrBytes": 1024, "scope": map[string]uint64{"sid": sid},
				}); err != nil {
					return err
				}
			}

			if behavior.OversizedDataOnWS && !state.oversizedDataSent {
				state.oversizedDataSent = true
				payloadBytes := behavior.OversizedDataBytes

				if payloadBytes <= 0 {
					payloadBytes = 4097
				}

				payload := bytes.Repeat([]byte("x"), payloadBytes)
				var err error

				if payloadBytes > frame.MaxPayloadBytes {
					err = state.sendOversizedPayload("data", map[string]any{"sid": sid, "kind": "text"}, payload)
				} else {
					err = state.sendPayload("data", map[string]any{"sid": sid, "kind": "text"}, payload)
				}

				if err != nil {
					return err
				}
			}

			if behavior.SendLargeOnWS && (behavior.LargeSendRoute == "" || behavior.LargeSendRoute == rawString(value.Header, "route")) {
				payload := bytes.Repeat([]byte("x"), behavior.LargeMessageBytes)

				state.record(map[string]any{"type": "send.large", "sid": sid, "size": len(payload)})

				if behavior.LargeSendCount > 1 {
					state.largePending = append(state.largePending, largeMessage{sid: sid, payload: payload})

					if len(state.largePending) == behavior.LargeSendCount {
						pending := append([]largeMessage(nil), state.largePending...)
						state.largePending = nil

						go func() {
							if err := waitForRelease(behavior.ReleaseLargeFile, 3*time.Second); err != nil {
								state.record(map[string]any{"type": "send.large.error", "error": err.Error()})

								return
							}

							for _, message := range pending {
								if err := state.sendLargeMessage(message.sid, message.payload); err != nil {
									state.record(map[string]any{"type": "send.large.error", "sid": message.sid, "error": err.Error()})

									return
								}

								state.record(map[string]any{"type": "send.large.done", "sid": message.sid, "size": len(message.payload)})
							}
						}()
					}
				} else {
					go func() {
						if err := state.sendLargeMessage(sid, payload); err != nil {
							state.record(map[string]any{"type": "send.large.error", "sid": sid, "error": err.Error()})
						} else {
							state.record(map[string]any{"type": "send.large.done", "sid": sid, "size": len(payload)})
						}
					}()
				}
			}

			if behavior.BurstOnWS {
				if err := waitForRelease(behavior.BurstReleaseFile, 3*time.Second); err != nil {
					return err
				}

				payload := bytes.Repeat([]byte("x"), behavior.BurstMessageBytes)

				for range behavior.BurstMessageCount {
					if err := state.sendPayload("data", map[string]any{"sid": sid, "kind": "text"}, payload); err != nil {
						return err
					}
				}

				state.record(map[string]any{"type": "burst.sent", "sid": sid, "count": behavior.BurstMessageCount, "size": len(payload)})
			}

			continue
		}

		if header.Op == "ping" {
			state.record(map[string]any{"type": "ping", "id": header.ID})

			if !behavior.IgnorePing {
				if err := writeFrame(hostFile, "ok", map[string]any{"id": header.ID}); err != nil {
					return err
				}
			}

			continue
		}

		if header.Op == "http.request" {
			state.record(map[string]any{"type": "http.request", "id": header.ID})

			if behavior.HoldHTTPReply {
				continue
			}

			if behavior.SpawnStderrChild {
				command := exec.Command("/bin/sh", "-c", "sleep 3")
				command.Stderr = os.NewFile(2, "guest-stderr")

				if err := command.Start(); err != nil {
					return fmt.Errorf("start stderr child: %w", err)
				}

				return nil
			}

			if behavior.BusyReply {
				if err := writeFrame(hostFile, "err", map[string]any{"id": header.ID, "code": "busy", "message": "backend is busy"}); err != nil {
					return err
				}

				continue
			}

			if behavior.BudgetReplies {
				budgetReplyIDs = append(budgetReplyIDs, header.ID)

				if len(budgetReplyIDs) == 5 {
					for _, id := range budgetReplyIDs {
						body := bytes.Repeat([]byte("x"), 1<<20)

						if err := writeFrameWithPayload(hostFile, "ok", map[string]any{
							"id": id, "status": 200,
							"headers": map[string][]string{"content-type": {"text/plain"}},
						}, body); err != nil {
							return err
						}
					}
				}

				continue
			}

			body := []byte(behavior.ReplyBody)

			if unknownOpResult != "" {
				body, _ = json.Marshal(map[string]string{"unknownOp": unknownOpResult})
			}

			if behavior.EchoRequestBody {
				body, _ = json.Marshal(map[string]int{"received": len(payload)})
			}

			if behavior.ReplyBodyBytes > 0 {
				body = bytes.Repeat([]byte("x"), behavior.ReplyBodyBytes)
			}

			status := behavior.ReplyStatus

			if status == 0 {
				status = 200
			}

			if behavior.HoldRepliesUntil > 0 && !heldRepliesReleased {
				heldReplies = append(heldReplies, heldReply{id: header.ID, status: status, body: body})

				if len(heldReplies) == behavior.HoldRepliesUntil {
					println("testguest: holding replies")
				}

				if len(heldReplies) > behavior.HoldRepliesUntil {
					for _, reply := range heldReplies {
						if err := writePayload(hostFile, "ok", map[string]any{"id": reply.id, "status": reply.status, "headers": map[string][]string{"content-type": {"application/json"}}}, reply.body); err != nil {
							return err
						}
					}

					heldReplies = nil
					heldRepliesReleased = true
				}

				continue
			}

			if err := writePayload(hostFile, "ok", map[string]any{"id": header.ID, "status": status, "headers": map[string][]string{"content-type": {"application/json"}}}, body); err != nil {
				return err
			}
		} else if header.Op == "diagnostics" {
			if behavior.IgnoreDiagnostics {
				continue
			}

			payload := []byte(`{"guest":"ready"}`)

			if behavior.DiagnosticsBodyBytes > 0 {
				payload, _ = json.Marshal(strings.Repeat("x", behavior.DiagnosticsBodyBytes))
			}

			if err := writePayload(hostFile, "ok", map[string]any{"id": header.ID}, payload); err != nil {
				return err
			}
		} else if header.Op == "process.start" {
			return errors.New("testguest: unexpected process.start direction")
		}
	}
}

type protocolState struct {
	host                   *os.File
	reader                 *bufio.Reader
	behavior               script
	nextCallID             uint64
	hostTimerCallIDs       map[uint64]uint64
	hostTimerCancelCallIDs map[uint64]uint64
	timerSetAnswers        int
	timerEvents            map[uint64]int
	rciTargetsCallID       uint64
	rciRequestCallID       uint64
	historyCallID          uint64
	storageCallIndex       int
	storageCallIDs         map[uint64]storageCall
	processSID             uint64
	processSocket          map[uint64]uint64
	largePending           []largeMessage
	dataCount              int
	oversizedDataSent      bool
	writeMu                sync.Mutex
	recordMu               sync.Mutex
}

func (state *protocolState) sendNextStorageCall() error {
	if state.storageCallIndex >= len(state.behavior.StorageCalls) {
		return nil
	}

	call := state.behavior.StorageCalls[state.storageCallIndex]
	state.nextCallID++
	callID := state.nextCallID
	state.storageCallIDs[callID] = call
	fields := map[string]any{"id": callID, "op": call.Op}

	if call.Name != "" {
		fields["name"] = call.Name
	}

	payload := []byte(call.Payload)

	if call.PayloadBytes > 0 {
		payload = bytes.Repeat([]byte("x"), call.PayloadBytes)
	}

	if call.Op == "storage.put" {
		return state.sendPayload("call", fields, payload)
	}

	return state.sendFrame("call", fields)
}

func (state *protocolState) startProcess(scope string, socketID uint64) (uint64, error) {
	state.nextCallID++
	path := state.behavior.ProcessPath

	if path == "" {
		path = "sh"
	}

	args := state.behavior.ProcessArgs

	if state.behavior.ProcessCommand != "" {
		args = []string{"-c", state.behavior.ProcessCommand}
	}

	window := state.behavior.ProcessWindow

	if window == 0 {
		window = 64 << 10
	}

	scopeValue := any(scope)

	if scope == "connection" {
		scopeValue = map[string]uint64{"sid": socketID}
	}

	fields := map[string]any{"id": state.nextCallID, "op": "process.start", "path": path, "args": args, "scope": scopeValue, "stdout": "lines", "window": window}

	if state.behavior.ProcessTimeoutMS > 0 {
		fields["timeoutMs"] = state.behavior.ProcessTimeoutMS
	}

	if state.behavior.ProcessStdout != "" {
		fields["stdout"] = state.behavior.ProcessStdout
	}

	if len(state.behavior.ProcessEnv) > 0 {
		fields["env"] = state.behavior.ProcessEnv
	}

	if state.behavior.ProcessMaxLineBytes > 0 {
		fields["maxLineBytes"] = state.behavior.ProcessMaxLineBytes
	}

	if err := state.sendFrame("call", fields); err != nil {
		return 0, err
	}

	value, err := decodeFrame(state.reader, nil)
	if err != nil {
		return 0, fmt.Errorf("read process.start answer: %w", err)
	}

	if messageType(value) == "err" && state.behavior.ExpectProcessError {
		state.record(map[string]any{"type": "process.start.error", "code": rawString(value.Header, "code"), "message": rawString(value.Header, "message")})

		return 0, nil
	}

	if messageType(value) != "ok" {
		return 0, fmt.Errorf("process.start answer type = %q", messageType(value))
	}

	var answer struct {
		ID  uint64 `json:"id"`
		SID uint64 `json:"sid"`
		PID int    `json:"pid"`
	}

	if err := decodeHeader(value.Header, &answer); err != nil {
		return 0, err
	}

	if answer.ID != state.nextCallID || answer.SID == 0 || answer.PID <= 0 {
		return 0, fmt.Errorf("invalid process.start answer: %+v", answer)
	}

	state.processSID = answer.SID

	if socketID != 0 {
		state.processSocket[answer.SID] = socketID
	}

	state.record(map[string]any{"type": "process.start", "sid": answer.SID, "pid": answer.PID, "scope": scope, "scopeSID": socketID})

	return answer.SID, nil
}

func (state *protocolState) handleData(value frame.Frame, sid uint64) error {
	state.dataCount++

	if state.behavior.RecordSizesOnly {
		// A test that sends many large messages needs only their sizes; the event log is re-read on every poll.
		state.record(map[string]any{"type": "data.frame", "sid": sid, "size": len(value.Payload), "kind": rawString(value.Header, "kind")})
	} else {
		state.record(map[string]any{"type": "data.frame", "sid": sid, "size": len(value.Payload), "kind": rawString(value.Header, "kind"), "data": string(value.Payload), "dataHex": hex.EncodeToString(value.Payload)})
	}

	if state.behavior.PauseAfterFirstData && state.dataCount == 1 {
		pauseTimeout := time.Duration(state.behavior.PauseAfterFirstDataTimeoutMS) * time.Millisecond

		if pauseTimeout <= 0 {
			pauseTimeout = 3 * time.Second
		}

		if err := waitForRelease(state.behavior.ReleaseFile, pauseTimeout); err != nil {
			return err
		}
	}

	payload := value.Payload

	if state.behavior.RecordSizesOnly {
		state.record(map[string]any{"type": "data.complete", "sid": sid, "size": len(payload), "kind": rawString(value.Header, "kind")})
	} else {
		state.record(map[string]any{"type": "data.complete", "sid": sid, "data": string(payload), "dataHex": hex.EncodeToString(payload), "kind": rawString(value.Header, "kind")})
	}

	if state.behavior.Traceroute && sid == state.processSID {
		state.record(map[string]any{"type": "credit.sent", "sid": sid, "bytes": len(payload) + messageOverhead})

		if err := state.sendFrame("credit", map[string]any{"sid": sid, "bytes": len(payload) + messageOverhead}); err != nil {
			return err
		}
	} else if state.behavior.CreditAllOnRelease {
		go func() {
			if waitForRelease(state.behavior.ReleaseFile, 10*time.Second) == nil {
				state.record(map[string]any{"type": "credit.sent", "sid": sid, "bytes": len(payload) + messageOverhead})

				_ = state.sendFrame("credit", map[string]any{"sid": sid, "bytes": len(payload) + messageOverhead})
			}
		}()
	} else if state.behavior.CreditOnRelease && state.dataCount == 1 {
		go func() {
			if waitForRelease(state.behavior.ReleaseFile, 3*time.Second) == nil {
				state.record(map[string]any{"type": "credit.sent", "sid": sid, "bytes": len(payload) + messageOverhead})

				_ = state.sendFrame("credit", map[string]any{"sid": sid, "bytes": len(payload) + messageOverhead})
			}
		}()
	} else if !state.behavior.NoCredit {
		state.record(map[string]any{"type": "credit.sent", "sid": sid, "bytes": len(payload) + messageOverhead})

		if err := state.sendFrame("credit", map[string]any{"sid": sid, "bytes": len(payload) + messageOverhead}); err != nil {
			return err
		}
	}

	if state.behavior.Traceroute && sid == state.processSID {
		if socketID := state.processSocket[sid]; socketID != 0 {
			payload, _ := json.Marshal(map[string]string{"type": "hop", "line": string(value.Payload)})

			if err := state.sendPayload("data", map[string]any{"sid": socketID, "kind": "text"}, payload); err != nil {
				return err
			}
		}
	}

	if state.behavior.Traceroute && rawString(value.Header, "kind") == "text" && string(value.Payload) == `{"type":"stop"}` {
		state.nextCallID++

		if err := state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "process.stop", "sid": state.processSID, "graceMs": 0}); err != nil {
			return err
		}
	}

	if state.behavior.StopAfterProcessData && sid == state.processSID {
		state.nextCallID++

		return state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "process.stop", "sid": sid})
	}

	if after := state.behavior.CallPayloadAfterData; after > 0 && state.dataCount == after {
		state.nextCallID++

		return state.sendPayload("call", map[string]any{"id": state.nextCallID, "op": "future.operation"}, bytes.Repeat([]byte("x"), state.behavior.CallPayloadBytes))
	}

	return nil
}

// setHostTimer sends a timer.set with the script's delay and period.
func (state *protocolState) setHostTimer(timerID uint64) error {
	state.nextCallID++
	state.hostTimerCallIDs[state.nextCallID] = timerID

	return state.sendFrame("call", map[string]any{
		"id": state.nextCallID, "op": "timer.set", "timerId": timerID,
		"afterMs": state.behavior.HostTimerAfterMS, "everyMs": state.behavior.HostTimerEveryMS,
	})
}

func (state *protocolState) cancelHostTimer(timerID uint64) error {
	state.nextCallID++

	if state.hostTimerCancelCallIDs == nil {
		state.hostTimerCancelCallIDs = make(map[uint64]uint64)
	}

	state.hostTimerCancelCallIDs[state.nextCallID] = timerID

	return state.sendFrame("call", map[string]any{"id": state.nextCallID, "op": "timer.cancel", "timerId": timerID})
}

func (state *protocolState) sendFrame(typeName string, fields map[string]any) error {
	state.writeMu.Lock()

	defer state.writeMu.Unlock()

	return writeFrame(state.host, typeName, fields)
}

func (state *protocolState) sendPayload(typeName string, fields map[string]any, payload []byte) error {
	state.writeMu.Lock()

	defer state.writeMu.Unlock()

	return writePayload(state.host, typeName, fields, payload)
}

func (state *protocolState) sendOversizedPayload(typeName string, fields map[string]any, payload []byte) error {
	state.writeMu.Lock()

	defer state.writeMu.Unlock()

	header := map[string]json.RawMessage{"t": json.RawMessage(strconv.Quote(typeName))}

	for name, value := range fields {
		encoded, err := json.Marshal(value)
		if err != nil {
			return err
		}

		header[name] = encoded
	}

	headerBytes, err := json.Marshal(header)
	if err != nil {
		return err
	}

	bodyLength := len(headerBytes) + 1 + len(payload)

	if len(headerBytes) > frame.MaxHeaderBytes || bodyLength > frame.MaxHeaderBytes+1+frame.MaxPayloadBytes {
		return fmt.Errorf("test frame exceeds whole-frame ceiling")
	}

	wire := make([]byte, 4+bodyLength)

	binary.BigEndian.PutUint32(wire[:4], uint32(bodyLength))
	copy(wire[4:], headerBytes)

	wire[4+len(headerBytes)] = '\n'

	copy(wire[5+len(headerBytes):], payload)

	written, err := state.host.Write(wire)
	if err != nil {
		return err
	}

	if written != len(wire) {
		return io.ErrShortWrite
	}

	return nil
}

func (state *protocolState) sendLargeMessage(sid uint64, payload []byte) error {
	return state.sendPayload("data", map[string]any{"sid": sid, "kind": "text"}, payload)
}

func (state *protocolState) record(event map[string]any) {
	if state.behavior.EventFile == "" {
		return
	}

	state.recordMu.Lock()

	defer state.recordMu.Unlock()

	value, err := json.Marshal(event)
	if err != nil {
		return
	}

	file, err := os.OpenFile(state.behavior.EventFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}

	_, _ = file.Write(append(value, '\n'))
	_ = file.Close()
}

func waitForRelease(path string, timeout time.Duration) error {
	if path == "" {
		return errors.New("testguest: release file is required for paused data")
	}

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if _, err := os.Stat(path); err == nil {
			return nil
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return errors.New("testguest: data pause expired")
		}
	}
}

func rawString(header map[string]json.RawMessage, name string) string {
	var value string
	_ = json.Unmarshal(header[name], &value)

	return value
}

func rawBool(header map[string]json.RawMessage, name string) bool {
	var value bool
	_ = json.Unmarshal(header[name], &value)

	return value
}

func rawUint(header map[string]json.RawMessage, name string) uint64 {
	var value uint64
	_ = json.Unmarshal(header[name], &value)

	return value
}

func rawInt(header map[string]json.RawMessage, name string) int64 {
	var value int64
	_ = json.Unmarshal(header[name], &value)

	return value
}

func rawJSONValue(header map[string]json.RawMessage, name string) any {
	var value any
	_ = json.Unmarshal(header[name], &value)

	return value
}

func writeFrame(writer io.Writer, typeName string, fields map[string]any) error {
	header := map[string]json.RawMessage{"t": json.RawMessage(strconv.Quote(typeName))}

	for name, value := range fields {
		encoded, err := json.Marshal(value)
		if err != nil {
			return err
		}

		header[name] = encoded
	}

	wire, err := frame.EncodeFrame(frame.Frame{Header: header})
	if err != nil {
		return err
	}

	_, err = writer.Write(wire)

	return err
}

func decodeFrame(reader *bufio.Reader, exitTimer <-chan time.Time) (frame.Frame, error) {
	if exitTimer == nil {
		return frame.DecodeFrame(reader)
	}

	type result struct {
		value frame.Frame
		err   error
	}

	decoded := make(chan result, 1)

	go func() {
		value, err := frame.DecodeFrame(reader)
		decoded <- result{value: value, err: err}
	}()

	select {
	case value := <-decoded:
		return value.value, value.err
	case <-exitTimer:
		return frame.Frame{}, errSelfExitTimer
	}
}

func writeFDReport(path string) error {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return fmt.Errorf("read child descriptors: %w", err)
	}

	var descriptors []string

	for _, entry := range entries {
		target, err := os.Readlink(filepath.Join("/proc/self/fd", entry.Name()))
		if err != nil {
			continue
		}

		if strings.HasPrefix(target, "socket:") {
			descriptors = append(descriptors, entry.Name())
		}
	}

	sort.Strings(descriptors)

	return os.WriteFile(path, []byte(strings.Join(descriptors, "\n")), 0o600)
}

func writePayload(writer io.Writer, typeName string, fields map[string]any, payload []byte) error {
	return writeFrameWithPayload(writer, typeName, fields, payload)
}

func writeFrameWithPayload(writer io.Writer, typeName string, fields map[string]any, payload []byte) error {
	header := map[string]json.RawMessage{"t": json.RawMessage(strconv.Quote(typeName))}

	for name, value := range fields {
		encoded, err := json.Marshal(value)
		if err != nil {
			return err
		}

		header[name] = encoded
	}

	wire, err := frame.EncodeFrame(frame.Frame{Header: header, Payload: payload})
	if err != nil {
		return err
	}

	_, err = writer.Write(wire)

	return err
}

func mustJSON(value any) []byte {
	encoded, _ := json.Marshal(value)

	return encoded
}

func messageType(value frame.Frame) string {
	var typeName string
	_ = json.Unmarshal(value.Header["t"], &typeName)

	return typeName
}

func decodeHeader(header map[string]json.RawMessage, target any) error {
	value, err := json.Marshal(header)
	if err != nil {
		return err
	}

	return json.Unmarshal(value, target)
}
