package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

type callKey struct {
	typeName string
	id       uint64
}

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

type partialCall struct {
	size     int64
	received int64
	buffer   []byte
	discard  bool
	release  func()
	fields   map[string]json.RawMessage
}

type byteBudget struct {
	used  int64
	limit int64
}

func (budget *byteBudget) reserve(size int64) bool {
	if size < 0 || size > budget.limit-budget.used {
		return false
	}

	budget.used += size

	return true
}

func (budget *byteBudget) release(size int64) {
	budget.used -= size

	if budget.used < 0 {
		budget.used = 0
	}
}

func callFrames(typeName string, id uint64, operation string, fields map[string]any, payload []byte) ([]frame.Frame, error) {
	if len(payload) > maxCallPayload {
		return nil, fmt.Errorf("call payload exceeds %d bytes", maxCallPayload)
	}

	first := make(map[string]any, len(fields)+3)

	for name, value := range fields {
		first[name] = value
	}

	first["id"] = id

	if typeName == "call" {
		first["op"] = operation
	}

	if len(payload) <= frame.MaxPayloadBytes {
		return []frame.Frame{makeFrame(typeName, first, payload)}, nil
	}

	first["size"] = len(payload)
	frames := make([]frame.Frame, 0, (len(payload)+frame.MaxPayloadBytes-1)/frame.MaxPayloadBytes)

	for offset := 0; offset < len(payload); offset += frame.MaxPayloadBytes {
		end := offset + frame.MaxPayloadBytes

		if end > len(payload) {
			end = len(payload)
		}

		partFields := first

		if offset > 0 {
			partFields = map[string]any{"id": id, "more": end < len(payload)}
		}

		if offset == 0 {
			partFields["more"] = end < len(payload)
		}

		frames = append(frames, makeFrame(typeName, partFields, payload[offset:end]))
	}

	return frames, nil
}

func (guest *Guest) handlePiece(value frame.Frame) error {
	guest.inboundMu.Lock()

	defer guest.inboundMu.Unlock()

	typeName := messageType(value)
	var header struct {
		ID   uint64 `json:"id"`
		More bool   `json:"more"`
		Size *int64 `json:"size"`
		Op   string `json:"op"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid %s header: %w", typeName, err)
	}

	if header.ID == 0 {
		return fmt.Errorf("guest protocol: %s has no positive call id", typeName)
	}

	key := callKey{typeName: typeName, id: header.ID}
	partial := guest.inbound[key]

	if partial == nil {
		if header.More {
			if header.Size == nil || *header.Size < 0 {
				return fmt.Errorf("guest protocol: first %s piece has no valid size", typeName)
			}

			partial = &partialCall{size: *header.Size, fields: value.Header}
			preflightRejected := false

			if typeName == "call" && header.Op == "storage.put" {
				if preflightErr := guest.preflightStoragePut(partial.size); preflightErr != nil {
					partial.discard = true
					preflightRejected = true

					if writeErr := guest.writeError(header.ID, string(services.CodeOf(preflightErr)), preflightErr.Error()); writeErr != nil {
						return writeErr
					}
				}
			}

			if !preflightRejected {
				cause := oversizedAnswerPayloadLimit

				if partial.size > maxCallPayload {
					partial.discard = true
				}

				if !partial.discard && typeName == "ok" {
					var accepted bool
					var reserveErr error
					partial.release, accepted, reserveErr = guest.reserveAnswer(header.ID, partial.size)

					if reserveErr != nil {
						return reserveErr
					}

					partial.discard = !accepted

					if !accepted {
						cause = oversizedAnswerBudget
					}
				} else if !partial.discard && typeName == "call" {
					var accepted bool
					partial.release, accepted = guest.reservePayload(partial.size)
					partial.discard = !accepted

					if !accepted {
						cause = oversizedAnswerBudget
					}
				}

				if partial.discard {
					guest.rejectOversized(typeName, header.ID, cause)
				}
			}

			guest.inbound[key] = partial
		} else {
			if header.Size != nil {
				return fmt.Errorf("guest protocol: unfragmented %s has a size field", typeName)
			}

			if typeName == "ok" && len(value.Payload) > maxCallPayload {
				guest.completeOversizedAnswer(header.ID, oversizedAnswerPayloadLimit)

				return nil
			}

			var release func()

			if typeName == "ok" {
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
			} else if typeName == "call" {
				var accepted bool
				release, accepted = guest.reservePayload(int64(len(value.Payload)))

				if !accepted {
					return guest.writeError(header.ID, "busy", "guest call payload budget is full")
				}
			}

			return guest.finishMessage(key, value.Header, value.Payload, release)
		}
	} else {
		if _, ok := value.Header["more"]; !ok {
			return fmt.Errorf("guest protocol: continuation of %s %d has no more field", typeName, header.ID)
		}

		if !isPieceHeader(value.Header, typeName) {
			return fmt.Errorf("guest protocol: continuation of %s %d has extra fields", typeName, header.ID)
		}
	}

	if partial.discard {
		if !header.More {
			delete(guest.inbound, key)

			if partial.release != nil {
				partial.release()
			}
		}

		return nil
	}

	if int64(len(partial.buffer))+int64(len(value.Payload)) > partial.size {
		if partial.release != nil {
			partial.release()
		}

		delete(guest.inbound, key)

		return fmt.Errorf("guest protocol: %s payload exceeds declared size", typeName)
	}

	partial.buffer = append(partial.buffer, value.Payload...)

	if header.More {
		return nil
	}

	delete(guest.inbound, key)

	if int64(len(partial.buffer)) != partial.size {
		if partial.release != nil {
			partial.release()
		}

		return fmt.Errorf("guest protocol: %s payload ended at %d bytes, declared %d", typeName, len(partial.buffer), partial.size)
	}

	return guest.finishMessage(key, partial.fields, partial.buffer, partial.release)
}

func isPieceHeader(header map[string]json.RawMessage, typeName string) bool {
	allowed := map[string]struct{}{"t": {}, "id": {}, "more": {}}
	known := map[string]struct{}{
		"proto": {}, "plugin": {}, "args": {}, "limits": {}, "services": {}, "capabilities": {}, "clock": {}, "types": {},
		"op": {}, "route": {}, "method": {}, "query": {}, "headers": {}, "size": {}, "status": {}, "code": {}, "message": {},
		"sid": {}, "window": {}, "protocol": {}, "path": {}, "target": {}, "timeoutMs": {}, "scope": {}, "name": {}, "bytes": {}, "kind": {}, "reason": {},
		"signal": {}, "dropped": {}, "deadlineMs": {}, "env": {}, "graceMs": {}, "maxStdoutBytes": {}, "maxStderrBytes": {},
		"maxLineBytes": {}, "stdout": {}, "afterMs": {}, "everyMs": {}, "timerId": {}, "routes": {},
	}

	for name := range header {
		if _, ok := allowed[name]; ok {
			continue
		}

		if _, recognized := known[name]; recognized {
			return false
		}
	}

	return messageType(frame.Frame{Header: header}) == typeName
}

func (guest *Guest) rejectOversized(typeName string, id uint64, cause oversizedAnswerCause) {
	if typeName == "call" {
		_ = guest.writeError(id, "busy", "guest call payload budget is full")

		return
	}

	guest.completeOversizedAnswer(id, cause)
}

func (guest *Guest) completeOversizedAnswer(id uint64, cause oversizedAnswerCause) {
	pending, ok := guest.removePending(id)

	if !ok {
		return
	}

	if pending.op == "http.request" {
		if cause == oversizedAnswerBudget {
			guest.host.RecordBudgetRefusedAnswer()
		}

		guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend response exceeds host buffer budget\n")})
	} else if pending.op == "diagnostics" {
		pending.diagnostics <- json.RawMessage(`{}`)
	} else if pending.op == "ws.open" {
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

func (guest *Guest) finishMessage(key callKey, fields map[string]json.RawMessage, payload []byte, release func()) error {
	if key.typeName == "call" {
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

		if isStorageOrRCICall(call.Op) {
			return guest.handleServiceCall(call.ID, call.Op, fields, payload, release)
		}

		if release != nil {
			defer release()
		}

		return guest.handleHostCall(call.ID, call.Op, fields, payload)
	}

	return guest.finishAnswer(key.id, fields, payload, release)
}

func isStorageOrRCICall(operation string) bool {
	switch operation {
	case "storage.get", "storage.put", "storage.remove", "storage.list", "rci.targets", "rci.request":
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

	release, accepted := guest.reservePayload(size)

	return release, accepted, nil
}

func (guest *Guest) reservePayload(size int64) (func(), bool) {
	if guest.host != nil {
		return guest.host.HoldOutboundBytes(size)
	}

	if !guest.callBudget.reserve(size) {
		return nil, false
	}

	var once sync.Once

	return func() { once.Do(func() { guest.callBudget.release(size) }) }, true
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

		if !exists || answer.Window != nil && (*answer.Window == 0 || *answer.Window > uint64(maxHeldBytes)) {
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "invalid WebSocket response")

			if exists {
				guest.removeStream(stream)
			}

			if pending.scope != nil {
				pending.scope.End()
			}

			return nil
		}

		if err := stream.setWindow(answer.Window); err != nil {
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "invalid WebSocket response")
			guest.removeStream(stream)

			if pending.scope != nil {
				pending.scope.End()
			}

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

	if pending.op == "diagnostics" {
		pending.diagnostics <- json.RawMessage(`{}`)

		return nil
	}

	if pending.op == "http.request" {
		if answer.Code == "busy" {
			guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend is busy")})
		} else {
			guest.host.Respond(pending.handle, core.Response{Status: http.StatusInternalServerError, Body: []byte("backend request failed\n")})
		}
	} else if pending.op == "ws.open" {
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
	case "process.start":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleProcessStart(id, fields)
	case "process.stop":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleProcessStop(id, fields)
	case "process.signal":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleProcessSignal(id, fields)
	case "process.capture":
		if len(payload) != 0 {
			return guest.writeError(id, "bad_request", "host operation does not accept a payload")
		}

		return guest.handleProcessCapture(id, fields)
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

func (guest *Guest) handleServiceCall(id uint64, operation string, fields map[string]json.RawMessage, payload []byte, release func()) error {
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
	}

	if guest.config.GateService == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), fmt.Sprintf("service %q is not declared in hostServices", service))
	}

	if err := guest.config.GateService(service); err != nil {
		return guest.writeError(id, string(services.CodeOf(err)), err.Error())
	}

	if service == services.ServiceStorage && guest.config.Storage == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "storage service is not configured")
	}

	if service == services.ServiceRCI && guest.config.RCI == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "RCI service is not configured")
	}

	var name string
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

	var responseFrames []frame.Frame

	if callErr != nil {
		responseFrames, _ = callFrames("err", id, "", map[string]any{
			"code": string(services.CodeOf(callErr)), "message": callErr.Error(),
		}, nil)
	} else {
		var encodeErr error
		responseFrames, encodeErr = callFrames("ok", id, "", fields, payload)

		if encodeErr != nil {
			responseFrames, _ = callFrames("err", id, "", map[string]any{
				"code": string(services.CodeOf(encodeErr)), "message": encodeErr.Error(),
			}, nil)
		}
	}

	done, err := guest.writer.queueControl(responseFrames...)
	if err != nil {
		return
	}

	select {
	case <-done:
	case <-guest.writer.done:
	}
}

type guestTimer struct {
	handle    core.Handle
	repeating bool
}

func (guest *Guest) handleTimerSet(callID uint64, fields map[string]json.RawMessage) error {
	if !guest.config.HostClock {
		return guest.writeError(callID, "unsupported", "host timers are unavailable when hello.clock is local")
	}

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

	guest.timerMu.Lock()

	if _, exists := guest.timers[request.TimerID]; exists {
		guest.timerMu.Unlock()

		return guest.writeError(callID, "bad_request", "timerId is already active")
	}

	handle := guest.host.StartTimer(after, every)

	if handle == 0 {
		guest.timerMu.Unlock()

		return guest.writeError(callID, "closed", "host could not start timer")
	}

	guest.timers[request.TimerID] = guestTimer{handle: handle, repeating: every > 0}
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
	if !guest.config.HostClock {
		return guest.writeError(callID, "unsupported", "host timers are unavailable when hello.clock is local")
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

	streamID := guest.nextStreamID.Add(1)
	stream := newGuestStreamWithCredits(streamID, streamProcess, handle, scope, request.Stdout, window)

	guest.addStream(stream)
	guest.processStartMu.Unlock()

	pid, ok := guest.host.ProcessPID(handle)

	if !ok || pid <= 0 {
		guest.host.StopProcess(handle, 0)
		guest.removeStream(stream)

		return guest.writeError(id, "internal", "process did not return a pid")
	}

	if _, err := guest.writer.queueControl(makeFrame("ok", map[string]any{"id": id, "sid": streamID, "pid": pid}, nil)); err != nil {
		guest.host.StopProcess(handle, 0)
		guest.removeStream(stream)

		return err
	}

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
		var responseFrames []frame.Frame

		if captureErr != nil {
			responseFrames, _ = guest.captureErrorFrames(id, captureErr)
		} else {
			payload := append(append([]byte(nil), result.Stdout...), result.Stderr...)
			responseFrames, _ = callFrames("ok", id, "", map[string]any{
				"exitCode": result.ExitCode, "signal": result.Signal, "stdoutBytes": len(result.Stdout),
			}, payload)
		}

		guest.finishHostCall(id)

		if len(responseFrames) > 0 {
			done, queueErr := guest.writer.queueControl(responseFrames...)

			if queueErr != nil {
				release()
			} else {
				select {
				case <-done:
					release()
				case <-guest.writer.done:
					release()
				}
			}
		} else {
			release()
		}
	}()

	return nil
}

func (guest *Guest) captureErrorFrames(id uint64, err error) ([]frame.Frame, error) {
	var processError *core.ProcessError
	code := string(core.ErrorInternal)
	var payload []byte

	if errors.As(err, &processError) {
		code = string(processError.Code)
		payload = processError.Stderr
	}

	return callFrames("err", id, "", map[string]any{"code": code, "message": err.Error()}, payload)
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

	guest.ignored[id] = struct{}{}

	guest.mu.Unlock()

	if guest.liveness != nil {
		guest.liveness.callFinished(id)
	}

	return pending, true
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

		return true
	}

	return false
}
