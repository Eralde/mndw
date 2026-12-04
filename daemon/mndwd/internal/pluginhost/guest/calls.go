package guest

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
)

type callKey struct {
	typeName string
	id       uint64
}

type pendingCall struct {
	handle      core.Handle
	op          string
	diagnostics chan json.RawMessage
}

type partialCall struct {
	size     int64
	buffer   []byte
	discard  bool
	reserved bool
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

			if partial.size > maxCallPayload {
				partial.discard = true
			}

			if !partial.discard && typeName == "call" {
				partial.reserved = guest.callBudget.reserve(partial.size)
				partial.discard = !partial.reserved
			}

			if typeName == "ok" && partial.size > maxCallPayload {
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
			}

			if partial.discard {
				guest.rejectOversized(typeName, header.ID)
			}

			guest.inbound[key] = partial
		} else {
			if header.Size != nil {
				return fmt.Errorf("guest protocol: unfragmented %s has a size field", typeName)
			}

			if typeName == "call" && !guest.callBudget.reserve(int64(len(value.Payload))) {
				return guest.writeError(header.ID, "busy", "guest call payload budget is full")
			}

			if typeName == "ok" && len(value.Payload) > maxCallPayload {
				guest.completeOversizedAnswer(header.ID)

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
					guest.completeOversizedAnswer(header.ID)

					return nil
				}
			}

			return guest.finishMessage(key, value.Header, value.Payload, int64(len(value.Payload)), typeName == "call", release)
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
		}

		return nil
	}

	if int64(len(partial.buffer))+int64(len(value.Payload)) > partial.size {
		if partial.reserved {
			guest.callBudget.release(partial.size)
		}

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
		if partial.reserved {
			guest.callBudget.release(partial.size)
		}

		if partial.release != nil {
			partial.release()
		}

		return fmt.Errorf("guest protocol: %s payload ended at %d bytes, declared %d", typeName, len(partial.buffer), partial.size)
	}

	return guest.finishMessage(key, partial.fields, partial.buffer, partial.size, partial.reserved, partial.release)
}

func isPieceHeader(header map[string]json.RawMessage, typeName string) bool {
	allowed := map[string]struct{}{"t": {}, "id": {}, "more": {}}
	known := map[string]struct{}{
		"proto": {}, "plugin": {}, "args": {}, "limits": {}, "services": {}, "capabilities": {}, "clock": {}, "types": {},
		"op": {}, "route": {}, "method": {}, "query": {}, "headers": {}, "size": {}, "status": {}, "code": {}, "message": {},
		"sid": {}, "window": {}, "protocol": {}, "path": {}, "scope": {}, "name": {}, "bytes": {}, "kind": {}, "reason": {},
		"signal": {}, "dropped": {}, "deadlineMs": {},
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

func (guest *Guest) rejectOversized(typeName string, id uint64) {
	if typeName == "call" {
		_ = guest.writeError(id, "busy", "guest call payload budget is full")

		return
	}

	guest.completeOversizedAnswer(id)
}

func (guest *Guest) completeOversizedAnswer(id uint64) {
	pending, ok := guest.removePending(id)

	if !ok {
		return
	}

	if pending.op == "http.request" {
		guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend response exceeds host buffer budget\n")})
	} else if pending.op == "diagnostics" {
		pending.diagnostics <- json.RawMessage(`{}`)
	}
}

func (guest *Guest) finishMessage(key callKey, fields map[string]json.RawMessage, payload []byte, size int64, reserved bool, release func()) error {
	if reserved {
		defer guest.callBudget.release(size)
	}

	if key.typeName == "call" {
		var call struct {
			ID uint64 `json:"id"`
			Op string `json:"op"`
		}

		if err := decodeHeader(fields, &call); err != nil {
			return fmt.Errorf("guest protocol: invalid call header: %w", err)
		}

		if call.Op == "" {
			return guest.writeError(call.ID, "bad_request", "call operation is required")
		}

		return guest.writeError(call.ID, "unsupported", "unsupported host operation: "+call.Op)
	}

	return guest.finishAnswer(key.id, fields, payload, release)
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

	if pending.op != "http.request" {
		return nil, true, nil
	}

	if guest.host == nil {
		return nil, false, errors.New("guest protocol: HTTP answer arrived before host load")
	}

	release, accepted := guest.host.HoldOutboundBytes(size)

	return release, accepted, nil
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
		SID      uint64              `json:"sid"`
		Window   int                 `json:"window"`
		Protocol string              `json:"protocol"`
	}

	if err := decodeHeader(fields, &answer); err != nil {
		return fmt.Errorf("guest protocol: invalid ok header: %w", err)
	}

	if pending.op == "ws.open" {
		if answer.SID == 0 || answer.Window < 0 {
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "invalid WebSocket response")

			return nil
		}

		guest.host.AcceptSocket(pending.handle)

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

	return nil
}

func (guest *Guest) handleError(value frame.Frame) error {
	var answer struct {
		ID      uint64 `json:"id"`
		Code    string `json:"code"`
		Message string `json:"message"`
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
		guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "backend request failed")
	}

	return nil
}

func (guest *Guest) writeError(id uint64, code, message string) error {
	return guest.writer.writeControl(makeFrame("err", map[string]any{"id": id, "code": code, "message": message}, nil))
}

func (guest *Guest) removePending(id uint64) (pendingCall, bool) {
	guest.mu.Lock()

	defer guest.mu.Unlock()

	pending, ok := guest.pending[id]

	delete(guest.pending, id)

	return pending, ok
}

func (guest *Guest) addPending(id uint64, pending pendingCall) bool {
	guest.mu.Lock()

	defer guest.mu.Unlock()

	if len(guest.pending) >= maxCalls {
		return false
	}

	guest.pending[id] = pending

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
