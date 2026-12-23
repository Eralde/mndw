package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"mndw.local/rcisock"
	"mws-page/internal/persistent"
)

const rebootGuardWindow = time.Minute

func (s *Service) writeReboot(ctx context.Context, writer Writer, request WriteRequest) (WriteResult, error) {
	if request.NodeID == "controller" || !validNodeID(request.NodeID) {
		return WriteResult{}, writeBadRequest("invalid node id")
	}

	if !writer.HasTarget(request.NodeID) {
		return WriteResult{}, writeBadRequest("target is not in the current mesh")
	}

	if err := validateRebootParams(request.Params); err != nil {
		return WriteResult{}, writeBadRequest(err.Error())
	}

	if err := s.beginReboot(request.NodeID); err != nil {
		return WriteResult{}, err
	}

	defer s.finishReboot(request.NodeID)

	response, err := writer.Send(ctx, request.NodeID, persistent.Request{
		Method: "POST",
		Path:   "rci/",
		Body:   []byte(`[{"system":{"reboot":{}}}]`),
	})

	if err != nil {
		operationErr := classifyRebootTransportError(err)

		if operationErr.Code() == "DEVICE_UNCONFIRMED" {
			s.acceptReboot(request.NodeID)
		}

		return WriteResult{}, operationErr
	}

	if response.Status != 200 {
		return WriteResult{}, &OperationError{status: 502, code: "DEVICE_WRITE_FAILED", message: fmt.Sprintf("device returned HTTP %d", response.Status)}
	}

	steps, err := persistent.UnwrapStatus(response.Body, 1)
	if err != nil {
		s.acceptReboot(request.NodeID)

		return WriteResult{}, &OperationError{status: 502, code: "DEVICE_RESPONSE_INVALID", message: "device returned an invalid write response", err: err}
	}

	result := WriteResult{
		OK:    steps[0].OK,
		Steps: []WriteStep{{Step: "reboot", OK: steps[0].OK, Status: steps[0].Status}},
	}

	if result.OK {
		s.acceptReboot(request.NodeID)
	}

	return result, nil
}

func validateRebootParams(raw json.RawMessage) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}

	decoder := json.NewDecoder(bytes.NewReader(raw))
	var params map[string]json.RawMessage

	if err := decoder.Decode(&params); err != nil || params == nil {
		return errors.New("params must be an empty object")
	}

	if err := ensureEOF(decoder); err != nil {
		return errors.New("params must contain one JSON object")
	}

	if len(params) != 0 {
		return errors.New("params must be an empty object")
	}

	return nil
}

func (s *Service) beginReboot(nodeID string) error {
	s.rebootMu.Lock()

	defer s.rebootMu.Unlock()

	now := s.clock()

	if acceptedAt, ok := s.rebootAt[nodeID]; ok {
		if now.Sub(acceptedAt) < rebootGuardWindow {
			return rebootInProgress()
		}

		delete(s.rebootAt, nodeID)
	}

	if _, ok := s.rebooting[nodeID]; ok {
		return rebootInProgress()
	}

	if s.rebooting == nil {
		s.rebooting = make(map[string]struct{})
	}

	s.rebooting[nodeID] = struct{}{}

	return nil
}

func (s *Service) acceptReboot(nodeID string) {
	s.rebootMu.Lock()

	defer s.rebootMu.Unlock()

	if s.rebootAt == nil {
		s.rebootAt = make(map[string]time.Time)
	}

	s.rebootAt[nodeID] = s.clock()
}

func (s *Service) finishReboot(nodeID string) {
	s.rebootMu.Lock()

	defer s.rebootMu.Unlock()

	delete(s.rebooting, nodeID)
}

func rebootInProgress() error {
	return &OperationError{status: 409, code: "REBOOT_IN_PROGRESS", message: "reboot is already in progress"}
}

func classifyRebootTransportError(err error) *OperationError {
	var remote *rcisock.RemoteError

	if errors.Is(err, persistent.ErrNoSession) {
		return classifyWriteTransportError(err)
	}

	if errors.As(err, &remote) {
		switch remote.Code {
		case "session-invalid", "no-session-for-target":
			return &OperationError{status: 503, code: "PERSISTENT_SESSION_UNAVAILABLE", message: "persistent RCI session unavailable", err: err}
		case "write-not-permitted":
			return classifyWriteTransportError(err)
		case "bad-request", "unsupported-firmware", "resolver-unavailable", "secure-endpoint-unavailable",
			"redirect-rejected", "tls-verification-failed":
			return classifyWriteTransportError(err)
		}
	}

	return &OperationError{status: 502, code: "DEVICE_UNCONFIRMED", message: "device did not confirm the reboot", err: err}
}
