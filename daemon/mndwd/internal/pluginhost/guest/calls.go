package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

type oversizedAnswerCause uint8

const (
	oversizedAnswerPayloadLimit oversizedAnswerCause = iota
	oversizedAnswerBudget
)

type pendingCall struct {
	handle      core.Handle
	op          string
	diagnostics chan json.RawMessage
	scope       *core.Scope
	streamID    uint64
	finished    chan struct{}
}

func callFrame(typeName string, id uint64, operation string, fields map[string]any, payload []byte) (frame.Frame, error) {
	if len(payload) > maxCallPayload {
		return frame.Frame{}, fmt.Errorf("call payload exceeds %d bytes", maxCallPayload)
	}

	header := make(map[string]any, len(fields)+2)

	for name, value := range fields {
		header[name] = value
	}

	header["id"] = id

	if typeName == "call" {
		header["op"] = operation
	}

	return makeFrame(typeName, header, payload), nil
}

func (guest *Guest) handleCallOrAnswer(value frame.Frame) error {
	typeName := messageType(value)
	var header struct {
		ID uint64 `json:"id"`
		Op string `json:"op"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid %s header: %w", typeName, err)
	}

	if header.ID == 0 {
		return fmt.Errorf("guest protocol: %s has no positive call id", typeName)
	}

	if len(value.Payload) > maxCallPayload {
		if typeName == "call" {
			return guest.writeError(header.ID, "limit", fmt.Sprintf("call payload exceeds %d bytes", maxCallPayload))
		}

		guest.completeOversizedAnswer(header.ID, oversizedAnswerPayloadLimit)

		return nil
	}

	var release func()

	if typeName == "call" {
		if header.Op == "storage.put" {
			if preflightErr := guest.preflightStoragePut(int64(len(value.Payload))); preflightErr != nil {
				return guest.writeError(header.ID, string(services.CodeOf(preflightErr)), preflightErr.Error())
			}
		}

		var accepted bool
		release, accepted = guest.reservePayload(int64(len(value.Payload)))

		if !accepted {
			return guest.writeError(header.ID, "busy", "guest call payload budget is full")
		}
	} else {
		var accepted bool
		var reserveErr error
		release, accepted, reserveErr = guest.reserveAnswer(header.ID, int64(len(value.Payload)))

		if reserveErr != nil {
			return reserveErr
		}

		if !accepted {
			guest.completeOversizedAnswer(header.ID, oversizedAnswerBudget)

			return nil
		}
	}

	return guest.finishMessage(typeName, header.ID, value.Header, value.Payload, release)
}

func (guest *Guest) completeOversizedAnswer(id uint64, cause oversizedAnswerCause) {
	pending, ok := guest.removePending(id)

	if !ok {
		return
	}

	switch pending.op {
	case "http.request":
		if cause == oversizedAnswerBudget {
			guest.host.RecordBudgetRefusedAnswer()
		}

		guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend response exceeds host buffer budget\n")})
	case "diagnostics":
		pending.diagnostics <- json.RawMessage(`{}`)
	case "ws.open":
		if cause == oversizedAnswerBudget {
			guest.host.RecordBudgetRefusedAnswer()
		}

		guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "WebSocket answer exceeds host buffer budget")

		if stream, ok := guest.stream(pending.streamID); ok {
			guest.removeStream(stream)
		}

		if pending.scope != nil {
			pending.scope.End()
		}
	}
}

func (guest *Guest) preflightStoragePut(size int64) error {
	if guest.config.GateService == nil {
		return &services.Error{Code: services.CodeNotPermitted, Message: fmt.Sprintf("service %q is not declared in hostServices", services.ServiceStorage)}
	}

	if err := guest.config.GateService(services.ServiceStorage); err != nil {
		return err
	}

	if guest.config.Storage == nil {
		return &services.Error{Code: services.CodeNotPermitted, Message: "storage service is not configured"}
	}

	if size > services.MaxDocumentBytes {
		return &services.Error{Code: services.CodeLimit, Message: fmt.Sprintf("storage.put exceeds %d bytes", services.MaxDocumentBytes)}
	}

	return nil
}

func (guest *Guest) finishMessage(typeName string, id uint64, fields map[string]json.RawMessage, payload []byte, release func()) error {
	if typeName == "call" {
		var call struct {
			ID uint64 `json:"id"`
			Op string `json:"op"`
		}

		if err := decodeHeader(fields, &call); err != nil {
			if release != nil {
				release()
			}

			return fmt.Errorf("guest protocol: invalid call header: %w", err)
		}

		if call.ID == 0 {
			if release != nil {
				release()
			}

			return errors.New("guest protocol: call has no positive call id")
		}

		if call.Op == "" {
			if release != nil {
				defer release()
			}

			return guest.writeError(call.ID, "bad_request", "call operation is required")
		}

		if isServiceCall(call.Op) {
			return guest.handleServiceCall(call.ID, call.Op, fields, payload, release)
		}

		if release != nil {
			defer release()
		}

		return guest.handleHostCall(call.ID, call.Op, fields, payload)
	}

	return guest.finishAnswer(id, fields, payload, release)
}

func isServiceCall(operation string) bool {
	switch operation {
	case "storage.get", "storage.put", "storage.remove", "storage.list", "rci.targets", "rci.request",
		"history.samples", "history.event", "history.query", "history.events", "history.status",
		"events.subscribe", "events.unsubscribe", "events.publish":
		return true
	default:
		return false
	}
}

func (guest *Guest) reserveAnswer(id uint64, size int64) (func(), bool, error) {
	guest.mu.Lock()

	pending, ok := guest.pending[id]

	guest.mu.Unlock()

	if !ok {
		if guest.wasIgnored(id) {
			return nil, false, nil
		}

		return nil, false, fmt.Errorf("guest protocol: answer for unknown call %d", id)
	}

	if pending.op == "diagnostics" && size > core.MaxPluginDiagnosticsBytes {
		return nil, false, nil
	}

	if guest.host == nil {
		return nil, false, errors.New("guest protocol: answer arrived before host load")
	}

	if pending.op == "http.request" {
		// The request body's charge ends when its answer arrives, before the answer is charged.
		guest.host.ReleaseRequestBody(pending.handle)
	}

	release, accepted := guest.reservePayload(size)

	return release, accepted, nil
}

// reservePayload charges a call or answer payload to the plugin's one budget (the host's, taken at Load).
func (guest *Guest) reservePayload(size int64) (func(), bool) {
	if guest.budget == nil {
		return nil, false
	}

	return guest.budget.Hold(size)
}

func (guest *Guest) finishAnswer(id uint64, fields map[string]json.RawMessage, payload []byte, release func()) error {
	transferred := false

	defer func() {
		if release != nil && !transferred {
			release()
		}
	}()

	pending, ok := guest.removePending(id)

	if !ok {
		if guest.wasIgnored(id) {
			return nil
		}

		return fmt.Errorf("guest protocol: answer for unknown call %d", id)
	}

	if pending.op == "diagnostics" {
		value := json.RawMessage(`{}`)

		if json.Valid(payload) {
			value = append(json.RawMessage(nil), payload...)
		}

		pending.diagnostics <- value

		return nil
	}

	var answer struct {
		Status   int                 `json:"status"`
		Headers  map[string][]string `json:"headers"`
		Window   *uint64             `json:"window"`
		Protocol string              `json:"protocol"`
	}

	if err := decodeHeader(fields, &answer); err != nil {
		return fmt.Errorf("guest protocol: invalid ok header: %w", err)
	}

	if pending.op == "ws.open" {
		stream, exists := guest.stream(pending.streamID)

		if !exists {
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "invalid WebSocket response")

			if pending.scope != nil {
				pending.scope.End()
			}

			return nil
		}

		if err := stream.setWindow(answer.Window); err != nil {
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "invalid WebSocket response")
			guest.endStream(stream, makeFrame("close", map[string]any{"sid": stream.id, "code": 1006}, nil), true)

			return nil
		}

		stream.mu.Lock()

		stream.accepted = true

		stream.mu.Unlock()

		if !guest.host.AcceptSocket(pending.handle) {
			guest.endStream(stream, makeFrame("close", map[string]any{"sid": stream.id, "code": 1006}, nil), true)

			return nil
		}

		stream.start(guest)

		return nil
	}

	if answer.Status < 100 || answer.Status > 999 {
		answer.Status = http.StatusOK
	}

	headers := make(http.Header, len(answer.Headers))

	for name, values := range answer.Headers {
		for _, value := range values {
			headers.Add(name, value)
		}
	}

	transferred = guest.host.Respond(pending.handle, core.Response{Status: answer.Status, Headers: headers, Body: payload, Release: release})

	if pending.scope != nil {
		pending.scope.End()
	}

	return nil
}

func (guest *Guest) handleError(value frame.Frame) error {
	var answer struct {
		ID      uint64 `json:"id"`
		Code    string `json:"code"`
		Message string `json:"message"`
		Status  int    `json:"status"`
	}

	if err := decodeHeader(value.Header, &answer); err != nil {
		return fmt.Errorf("guest protocol: invalid err header: %w", err)
	}

	if answer.ID == 0 {
		return errors.New("guest protocol: err has no positive call id")
	}

	pending, ok := guest.removePending(answer.ID)

	if !ok {
		if guest.wasIgnored(answer.ID) {
			return nil
		}

		return fmt.Errorf("guest protocol: error for unknown call %d", answer.ID)
	}

	switch pending.op {
	case "diagnostics":
		pending.diagnostics <- json.RawMessage(`{}`)

		return nil
	case "http.request":
		if answer.Code == "busy" {
			guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend is busy")})
		} else {
			guest.host.Respond(pending.handle, core.Response{Status: http.StatusInternalServerError, Body: []byte("backend request failed\n")})
		}
	case "ws.open":
		status := answer.Status

		if status == 0 {
			status = http.StatusServiceUnavailable
		}

		guest.host.RefuseSocket(pending.handle, status, answer.Message)

		if stream, ok := guest.stream(pending.streamID); ok {
			guest.removeStream(stream)
		}
	}

	if pending.scope != nil {
		pending.scope.End()
	}

	return nil
}

func (guest *Guest) writeError(id uint64, code, message string) error {
	_, err := guest.writer.queueControl(makeFrame("err", map[string]any{"id": id, "code": code, "message": message}, nil))

	return err
}

func (guest *Guest) handleHostCall(id uint64, operation string, fields map[string]json.RawMessage, payload []byte) error {
	if id == 0 {
		return errors.New("guest protocol: call has no positive call id")
	}

	switch operation {
	case "process.start", "process.stop", "process.signal", "process.capture":
		if err := guest.gateService(services.ServiceProcess); err != nil {
			return guest.writeError(id, string(services.CodeOf(err)), err.Error())
		}

		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		switch operation {
		case "process.start":
			return guest.handleProcessStart(id, fields)
		case "process.stop":
			return guest.handleProcessStop(id, fields)
		case "process.signal":
			return guest.handleProcessSignal(id, fields)
		default:
			return guest.handleProcessCapture(id, fields)
		}
	case "timer.set":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleTimerSet(id, fields)
	case "timer.cancel":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleTimerCancel(id, fields)
	default:
		return guest.writeError(id, "unsupported", "unsupported host operation: "+operation)
	}
}

func (guest *Guest) gateService(service string) error {
	if guest.config.GateService == nil {
		return &services.Error{
			Code:    services.CodeNotPermitted,
			Message: fmt.Sprintf("service %q is not declared in hostServices", service),
		}
	}

	return guest.config.GateService(service)
}

func (guest *Guest) handleServiceCall(id uint64, operation string, fields map[string]json.RawMessage, payload []byte, release func()) error {
	if operation == "events.subscribe" || operation == "events.unsubscribe" {
		return guest.handleEventsCall(id, operation, fields, payload, release)
	}

	if operation == "events.publish" {
		return guest.handleEventsPublish(id, fields, payload, release)
	}

	transferred := false

	if release != nil {
		defer func() {
			if !transferred {
				release()
			}
		}()
	}

	service := services.ServiceStorage

	if operation == "rci.targets" || operation == "rci.request" {
		service = services.ServiceRCI
	} else if strings.HasPrefix(operation, "history.") {
		service = services.ServiceHistory
	}

	if err := guest.gateService(service); err != nil {
		return guest.writeError(id, string(services.CodeOf(err)), err.Error())
	}

	if service == services.ServiceStorage && guest.config.Storage == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "storage service is not configured")
	}

	if service == services.ServiceRCI && guest.config.RCI == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "RCI service is not configured")
	}

	if service == services.ServiceHistory && guest.config.History == nil {
		if !guest.config.HistoryDeclared {
			return guest.writeError(id, string(services.CodeNotPermitted), "manifest declares no history series")
		}

		return guest.writeError(id, string(services.CodeBusy), "history socket is unavailable")
	}

	if operation == "history.status" && len(payload) != 0 {
		return guest.writeError(id, "bad_request", "history.status does not accept a payload")
	}

	var name string
	var series string
	var request services.RCIRequest
	var rciTimeout time.Duration

	switch operation {
	case "storage.get", "storage.put", "storage.remove":
		var values struct {
			Name string `json:"name"`
		}

		if err := decodeHeader(fields, &values); err != nil {
			return guest.writeError(id, "bad_request", "invalid storage call")
		}

		name = values.Name
	case "history.samples", "history.event", "history.query", "history.events":
		var values struct {
			Series string `json:"series"`
		}

		if err := decodeHeader(fields, &values); err != nil {
			return guest.writeError(id, "bad_request", "invalid history call")
		}

		series = values.Series
	case "rci.request":
		var values struct {
			Target    string `json:"target"`
			Method    string `json:"method"`
			Path      string `json:"path"`
			TimeoutMS *int64 `json:"timeoutMs"`
		}

		if err := decodeHeader(fields, &values); err != nil {
			return guest.writeError(id, "bad_request", "invalid rci.request call")
		}

		request = services.RCIRequest{Target: values.Target, Method: values.Method, Path: values.Path, Body: payload}

		if values.TimeoutMS != nil {
			var err error
			rciTimeout, err = milliseconds(*values.TimeoutMS)
			if err != nil {
				return guest.writeError(id, "bad_request", err.Error())
			}

			request.Timeout = rciTimeout
		}
	}

	callContext, cancel := context.WithCancel(context.Background())

	switch registration := guest.registerHostCall(id, cancel); registration {
	case hostCallBusy:
		cancel()

		return guest.writeError(id, "busy", "maximum number of guest calls in flight reached")
	case hostCallDuplicate:
		cancel()

		return fmt.Errorf("guest protocol: duplicate host call id %d", id)
	}

	transferred = true

	go func() {

		var responseFields map[string]any
		var responsePayload []byte
		var callErr error

		switch operation {
		case "storage.get":
			responsePayload, callErr = guest.config.Storage.Get(name)
		case "storage.put":
			callErr = guest.config.Storage.Put(name, payload)
		case "storage.remove":
			callErr = guest.config.Storage.Remove(name)
		case "storage.list":
			var names []string
			names, callErr = guest.config.Storage.List()

			if callErr == nil {
				responsePayload, callErr = json.Marshal(names)
			}
		case "rci.targets":
			var targets []services.RCITarget
			targets, callErr = guest.config.RCI.Targets(callContext)

			if callErr == nil {
				responsePayload, callErr = json.Marshal(targets)
			}
		case "rci.request":
			var response services.RCIResponse
			response, callErr = guest.config.RCI.Request(callContext, request)

			if callErr == nil {
				responseFields = map[string]any{"status": response.Status}
				responsePayload = response.Body
			}
		case "history.samples":
			callErr = guest.config.History.WriteSamples(callContext, series, payload)
		case "history.event":
			callErr = guest.config.History.WriteEvent(callContext, series, payload)
		case "history.query":
			responsePayload, callErr = guest.config.History.Query(callContext, series, payload)
		case "history.events":
			responsePayload, callErr = guest.config.History.Events(callContext, series, payload)
		case "history.status":
			responsePayload, callErr = guest.config.History.Status(callContext)
		}

		if callErr == nil && len(responsePayload) > 0 {
			responseRelease, accepted := guest.reservePayload(int64(len(responsePayload)))

			if !accepted {
				callErr = &services.Error{Code: services.CodeBusy, Message: "guest call payload budget is full"}
				responsePayload = nil
				responseFields = nil
			} else {
				requestRelease := release
				release = func() {
					responseRelease()

					if requestRelease != nil {
						requestRelease()
					}
				}
			}
		}

		guest.finishHostCall(id)
		guest.queueServiceAnswer(id, responseFields, responsePayload, callErr, release)
	}()

	return nil
}

func (guest *Guest) queueServiceAnswer(id uint64, fields map[string]any, payload []byte, callErr error, release func()) {
	if release != nil {
		defer release()
	}

	var response frame.Frame

	if callErr != nil {
		response, _ = callFrame("err", id, "", map[string]any{
			"code": string(services.CodeOf(callErr)), "message": callErr.Error(),
		}, nil)
	} else {
		var encodeErr error
		response, encodeErr = callFrame("ok", id, "", fields, payload)

		if encodeErr != nil {
			response, _ = callFrame("err", id, "", map[string]any{
				"code": string(services.CodeLimit), "message": encodeErr.Error(),
			}, nil)
		}
	}

	done, err := guest.writer.queueControl(response)
	if err != nil {
		return
	}

	select {
	case writeErr := <-done:
		_ = writeErr
	case <-guest.writer.done:
	}
}

const (
	// maxTimers is the number of active timers one guest may hold.
	maxTimers = 64
	// minTimerPeriod is the smallest period of a repeating timer.
	minTimerPeriod = 100 * time.Millisecond
)

type guestTimer struct {
	handle    core.Handle
	repeating bool
	// queued is set while a firing of a repeating timer waits in the control lane, not yet taken for writing; the
	// next firings are dropped until then. The writer clears it, so it is atomic rather than under timerMu.
	queued atomic.Bool
}

func (guest *Guest) handleTimerSet(callID uint64, fields map[string]json.RawMessage) error {
	var request struct {
		TimerID uint64 `json:"timerId"`
		AfterMs int64  `json:"afterMs"`
		EveryMs int64  `json:"everyMs"`
	}

	if err := decodeHeader(fields, &request); err != nil || request.TimerID == 0 {
		return guest.writeError(callID, "bad_request", "timer.set requires a positive timerId")
	}

	after, err := milliseconds(request.AfterMs)
	if err != nil {
		return guest.writeError(callID, "bad_request", "timer.set afterMs is out of range")
	}

	every, err := milliseconds(request.EveryMs)
	if err != nil {
		return guest.writeError(callID, "bad_request", "timer.set everyMs is out of range")
	}

	if every != 0 && every < minTimerPeriod {
		return guest.writeError(callID, "bad_request", fmt.Sprintf("timer.set everyMs is below %d ms", minTimerPeriod.Milliseconds()))
	}

	guest.timerMu.Lock()

	if _, exists := guest.timers[request.TimerID]; exists {
		guest.timerMu.Unlock()

		return guest.writeError(callID, "bad_request", "timerId is already active")
	}

	if len(guest.timers) >= maxTimers {
		guest.timerMu.Unlock()

		return guest.writeError(callID, "limit", fmt.Sprintf("guest already has %d active timers", maxTimers))
	}

	handle := guest.host.StartTimer(after, every)

	if handle == 0 {
		guest.timerMu.Unlock()

		return guest.writeError(callID, "closed", "host could not start timer")
	}

	guest.timers[request.TimerID] = &guestTimer{handle: handle, repeating: every > 0}
	guest.timerIDs[handle] = request.TimerID

	_, err = guest.writer.queueControl(makeFrame("ok", map[string]any{"id": callID}, nil))
	if err != nil {
		delete(guest.timers, request.TimerID)
		delete(guest.timerIDs, handle)
		guest.timerMu.Unlock()

		_ = guest.host.CancelTimer(handle)

		return err
	}

	guest.timerMu.Unlock()

	return nil
}

func (guest *Guest) handleTimerCancel(callID uint64, fields map[string]json.RawMessage) error {
	if testTimerCancelEntry != nil {
		testTimerCancelEntry()
	}

	var request struct {
		TimerID uint64 `json:"timerId"`
	}

	if err := decodeHeader(fields, &request); err != nil || request.TimerID == 0 {
		return guest.writeError(callID, "bad_request", "timer.cancel requires a positive timerId")
	}

	guest.timerMu.Lock()

	timer, exists := guest.timers[request.TimerID]

	if exists {
		delete(guest.timers, request.TimerID)
		delete(guest.timerIDs, timer.handle)
	}

	guest.timerMu.Unlock()

	cancelled := exists && guest.host.CancelTimer(timer.handle)
	_, err := guest.writer.queueControl(makeFrame("ok", map[string]any{"id": callID, "cancelled": cancelled}, nil))

	return err
}

func (guest *Guest) handleProcessStart(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		Path         string          `json:"path"`
		Args         []string        `json:"args"`
		Env          []string        `json:"env"`
		TimeoutMS    int64           `json:"timeoutMs"`
		MaxLineBytes int64           `json:"maxLineBytes"`
		Stdout       string          `json:"stdout"`
		Window       *uint64         `json:"window"`
		Scope        json.RawMessage `json:"scope"`
	}

	if err := decodeHeader(fields, &request); err != nil {
		return guest.writeError(id, "bad_request", "invalid process.start request")
	}

	if request.TimeoutMS < 0 || request.MaxLineBytes < 0 {
		return guest.writeError(id, "bad_request", "process limits cannot be negative")
	}

	if request.MaxLineBytes > int64(maxProcessLine) {
		return guest.writeError(id, "limit", "maxLineBytes exceeds the process line limit")
	}

	window, err := newCreditWindow(request.Window)
	if err != nil {
		return guest.writeError(id, "bad_request", err.Error())
	}

	scope, err := guest.resolveScope(request.Scope)
	if err != nil {
		return guest.writeError(id, "bad_request", err.Error())
	}

	timeout, err := milliseconds(request.TimeoutMS)
	if err != nil {
		return guest.writeError(id, "bad_request", err.Error())
	}

	if request.Stdout == "" {
		request.Stdout = "lines"
	}

	if request.Stdout != "lines" && request.Stdout != "bytes" && request.Stdout != "discard" {
		return guest.writeError(id, "bad_request", "stdout mode must be lines, bytes or discard")
	}

	guest.processStartMu.Lock()

	handle, err := guest.host.StartProcess(core.ProcessSpec{
		Path: request.Path, Args: request.Args, Env: request.Env, Timeout: timeout,
		MaxLineBytes: int(request.MaxLineBytes), Stdout: request.Stdout, Scope: scope,
	})
	if err != nil {
		guest.processStartMu.Unlock()

		return guest.writeProcessError(id, err)
	}

	// The ok is queued before the stream is registered, so no data or close of this sid can be queued ahead of it:
	// a process event that comes earlier finds no stream and waits on processStartMu in handleEvent. processStartMu
	// stays held until addStream: an event that took it earlier would find no stream and be lost.
	pid, ok := guest.host.ProcessPID(handle)

	if !ok || pid <= 0 {
		guest.processStartMu.Unlock()
		guest.host.StopProcess(handle, 0)

		return guest.writeError(id, "internal", "process did not return a pid")
	}

	streamID := guest.nextStreamID.Add(1)

	if _, err := guest.writer.queueControl(makeFrame("ok", map[string]any{"id": id, "sid": streamID, "pid": pid}, nil)); err != nil {
		guest.processStartMu.Unlock()
		guest.host.StopProcess(handle, 0)

		return err
	}

	stream := newGuestStreamWithCredits(streamID, streamProcess, handle, scope, request.Stdout, window)

	guest.addStream(stream)
	guest.processStartMu.Unlock()

	if request.Stdout != "discard" {
		stream.start(guest)
	}

	return nil
}

func (guest *Guest) handleProcessStop(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		SID     uint64 `json:"sid"`
		GraceMS *int64 `json:"graceMs"`
	}

	if err := decodeHeader(fields, &request); err != nil || request.SID == 0 {
		return guest.writeError(id, "bad_request", "process.stop requires a stream id")
	}

	stream, ok := guest.stream(request.SID)

	if !ok || stream.kind != streamProcess {
		return guest.writeError(id, "not_found", "process stream was not found")
	}

	grace := 2 * time.Second

	if request.GraceMS != nil {
		var err error
		grace, err = milliseconds(*request.GraceMS)
		if err != nil {
			return guest.writeError(id, "bad_request", err.Error())
		}
	}

	if !guest.host.StopProcess(stream.handle, grace) {
		return guest.writeError(id, "not_found", "process was not running")
	}

	_, err := guest.writer.queueControl(makeFrame("ok", map[string]any{"id": id}, nil))

	return err
}

func (guest *Guest) handleProcessSignal(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		SID  uint64 `json:"sid"`
		Name string `json:"name"`
	}

	if err := decodeHeader(fields, &request); err != nil || request.SID == 0 {
		return guest.writeError(id, "bad_request", "process.signal requires a stream id")
	}

	stream, ok := guest.stream(request.SID)

	if !ok || stream.kind != streamProcess {
		return guest.writeError(id, "not_found", "process stream was not found")
	}

	var signal runner.Signal

	switch strings.ToLower(strings.TrimPrefix(request.Name, "SIG")) {
	case "term":
		signal = runner.SignalTerm
	case "kill":
		signal = runner.SignalKill
	default:
		return guest.writeError(id, "bad_request", "process signal must be TERM or KILL")
	}

	if !guest.host.SignalProcess(stream.handle, signal) {
		return guest.writeError(id, "not_found", "process was not running")
	}

	_, err := guest.writer.queueControl(makeFrame("ok", map[string]any{"id": id}, nil))

	return err
}

func (guest *Guest) handleProcessCapture(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		Path           string          `json:"path"`
		Args           []string        `json:"args"`
		Env            []string        `json:"env"`
		TimeoutMS      int64           `json:"timeoutMs"`
		MaxStdoutBytes int64           `json:"maxStdoutBytes"`
		MaxStderrBytes int64           `json:"maxStderrBytes"`
		Scope          json.RawMessage `json:"scope"`
	}

	if err := decodeHeader(fields, &request); err != nil {
		return guest.writeError(id, "bad_request", "invalid process.capture request")
	}

	if request.TimeoutMS < 0 || request.MaxStdoutBytes < 0 || request.MaxStderrBytes < 0 {
		return guest.writeError(id, "bad_request", "capture limits cannot be negative")
	}

	if request.MaxStdoutBytes > maxCallPayload || request.MaxStderrBytes > maxCallPayload-request.MaxStdoutBytes {
		return guest.writeError(id, "limit", "capture output exceeds the call payload limit")
	}

	scope, err := guest.resolveScope(request.Scope)
	if err != nil {
		return guest.writeError(id, "bad_request", err.Error())
	}

	timeout, err := milliseconds(request.TimeoutMS)
	if err != nil {
		return guest.writeError(id, "bad_request", err.Error())
	}

	maxStdoutBytes := request.MaxStdoutBytes

	if maxStdoutBytes == 0 {
		maxStdoutBytes = core.DefaultCaptureStdoutBytes
	}

	maxStderrBytes := request.MaxStderrBytes

	if maxStderrBytes == 0 {
		maxStderrBytes = core.DefaultCaptureStderrBytes
	}

	release, accepted := guest.reservePayload(maxStdoutBytes + maxStderrBytes)

	if !accepted {
		return guest.writeError(id, "busy", "plugin message budget is full")
	}

	base := context.Background()

	if scope != nil {
		base = scope.Context()
	}

	callContext, cancel := context.WithCancel(base)

	switch registration := guest.registerHostCall(id, cancel); registration {
	case hostCallBusy:
		release()
		cancel()

		return guest.writeError(id, "busy", "maximum number of guest calls in flight reached")
	case hostCallDuplicate:
		release()
		cancel()

		return errors.New("guest protocol: duplicate process.capture id")
	}

	go func() {
		result, captureErr := guest.host.Capture(callContext, core.CaptureSpec{
			ProcessSpec: core.ProcessSpec{Path: request.Path, Args: request.Args, Env: request.Env, Scope: scope},
			Timeout:     timeout, MaxStdoutBytes: request.MaxStdoutBytes, MaxStderrBytes: request.MaxStderrBytes,
		})
		var response frame.Frame

		if captureErr != nil {
			response, _ = guest.captureErrorFrame(id, captureErr)
		} else {
			payload := append(append([]byte(nil), result.Stdout...), result.Stderr...)
			var encodeErr error
			response, encodeErr = callFrame("ok", id, "", map[string]any{
				"exitCode": result.ExitCode, "signal": result.Signal, "stdoutBytes": len(result.Stdout),
			}, payload)

			if encodeErr != nil {
				response, _ = callFrame("err", id, "", map[string]any{
					"code": string(core.ErrorOutputLimit), "message": encodeErr.Error(),
				}, nil)
			}
		}

		guest.finishHostCall(id)

		done, queueErr := guest.writer.queueControl(response)

		if queueErr != nil {
			release()
		} else {
			select {
			case writeErr := <-done:
				_ = writeErr

				release()
			case <-guest.writer.done:
				release()
			}
		}
	}()

	return nil
}

func (guest *Guest) captureErrorFrame(id uint64, err error) (frame.Frame, error) {
	var processError *core.ProcessError
	code := string(core.ErrorInternal)
	var payload []byte

	if errors.As(err, &processError) {
		code = string(processError.Code)
		payload = processError.Stderr
	}

	response, encodeErr := callFrame("err", id, "", map[string]any{"code": code, "message": err.Error()}, payload)

	if encodeErr != nil {
		return callFrame("err", id, "", map[string]any{
			"code": string(core.ErrorOutputLimit), "message": encodeErr.Error(),
		}, nil)
	}

	return response, nil
}

func (guest *Guest) writeProcessError(id uint64, err error) error {
	var processError *core.ProcessError
	code := string(core.ErrorInternal)
	message := err.Error()

	if errors.As(err, &processError) {
		code = string(processError.Code)
		message = processError.Error()
	}

	return guest.writeError(id, code, message)
}

func (guest *Guest) resolveScope(raw json.RawMessage) (*core.Scope, error) {
	if len(raw) == 0 {
		return nil, errors.New("scope is required")
	}

	var name string

	if err := json.Unmarshal(raw, &name); err == nil {
		if name == "plugin" {
			return nil, nil
		}

		return nil, errors.New("scope name is invalid")
	}

	var value struct {
		Call *uint64 `json:"call"`
		SID  *uint64 `json:"sid"`
	}

	if err := json.Unmarshal(raw, &value); err != nil || (value.Call == nil) == (value.SID == nil) {
		return nil, errors.New("scope must name exactly one call or stream")
	}

	if value.Call != nil {
		guest.mu.Lock()

		pending, ok := guest.pending[*value.Call]

		guest.mu.Unlock()

		if !ok || pending.op != "http.request" || pending.scope == nil {
			return nil, errors.New("request scope was not found")
		}

		return pending.scope, nil
	}

	stream, ok := guest.stream(*value.SID)

	if !ok || stream.kind != streamWebSocket || stream.scope == nil {
		return nil, errors.New("connection scope was not found")
	}

	stream.mu.Lock()

	closing := stream.closing

	stream.mu.Unlock()

	if closing {
		return nil, errors.New("connection scope is closing")
	}

	return stream.scope, nil
}

func milliseconds(value int64) (time.Duration, error) {
	if value < 0 || value > int64(^uint64(0)>>1)/int64(time.Millisecond) {
		return 0, errors.New("millisecond value is out of range")
	}

	return time.Duration(value) * time.Millisecond, nil
}

type hostCallRegistration uint8

const (
	hostCallRegistered hostCallRegistration = iota
	hostCallDuplicate
	hostCallBusy
)

func (guest *Guest) registerHostCall(id uint64, cancel context.CancelFunc) hostCallRegistration {
	guest.hostCallMu.Lock()

	defer guest.hostCallMu.Unlock()

	if _, exists := guest.hostCalls[id]; exists {
		return hostCallDuplicate
	}

	if len(guest.hostCalls) >= maxCalls {
		return hostCallBusy
	}

	guest.hostCalls[id] = cancel

	return hostCallRegistered
}

func (guest *Guest) finishHostCall(id uint64) {
	guest.hostCallMu.Lock()

	cancel := guest.hostCalls[id]

	delete(guest.hostCalls, id)
	guest.hostCallMu.Unlock()

	if cancel != nil {
		cancel()
	}
}

func (guest *Guest) handleCancel(value frame.Frame) error {
	var request struct {
		ID uint64 `json:"id"`
	}

	if err := decodeHeader(value.Header, &request); err != nil || request.ID == 0 {
		return errors.New("guest protocol: invalid cancel header")
	}

	guest.hostCallMu.Lock()

	cancel := guest.hostCalls[request.ID]

	guest.hostCallMu.Unlock()

	if cancel != nil {
		cancel()
	}

	return nil
}

func (guest *Guest) removePending(id uint64) (pendingCall, bool) {
	guest.mu.Lock()

	pending, ok := guest.pending[id]

	delete(guest.pending, id)

	if ok && pending.finished != nil {
		close(pending.finished)
	}

	guest.mu.Unlock()

	if ok && guest.liveness != nil {
		guest.liveness.callFinished(id)
	}

	return pending, ok
}

func (guest *Guest) cancelPending(id uint64) (pendingCall, bool) {
	guest.mu.Lock()

	pending, ok := guest.pending[id]

	if !ok {
		guest.mu.Unlock()

		return pendingCall{}, false
	}

	delete(guest.pending, id)

	if pending.finished != nil {
		close(pending.finished)
	}

	guest.rememberIgnoredLocked(id)
	guest.mu.Unlock()

	if guest.liveness != nil {
		guest.liveness.callFinished(id)
	}

	return pending, true
}

// rememberIgnoredLocked keeps the most recent ignored call IDs in insertion order, evicting the oldest when
// the set is full. Caller holds guest.mu.
func (guest *Guest) rememberIgnoredLocked(id uint64) {
	if _, exists := guest.ignored[id]; exists {
		return
	}

	if len(guest.ignoredOrder) == maxIgnoredCalls {
		delete(guest.ignored, guest.ignoredOrder[0])
		copy(guest.ignoredOrder, guest.ignoredOrder[1:])

		guest.ignoredOrder = guest.ignoredOrder[:len(guest.ignoredOrder)-1]
	}

	guest.ignored[id] = struct{}{}
	guest.ignoredOrder = append(guest.ignoredOrder, id)
}

func (guest *Guest) addPending(id uint64, pending pendingCall) bool {
	guest.mu.Lock()

	if len(guest.pending) >= maxCalls {
		guest.mu.Unlock()

		return false
	}

	guest.pending[id] = pending

	guest.mu.Unlock()

	if guest.liveness != nil {
		guest.liveness.callStarted(id)
	}

	return true
}

func (guest *Guest) wasIgnored(id uint64) bool {
	guest.mu.Lock()

	defer guest.mu.Unlock()

	if _, ok := guest.ignored[id]; ok {
		delete(guest.ignored, id)

		for index, value := range guest.ignoredOrder {
			if value == id {
				guest.ignoredOrder = append(guest.ignoredOrder[:index], guest.ignoredOrder[index+1:]...)

				break
			}
		}

		return true
	}

	return false
}
