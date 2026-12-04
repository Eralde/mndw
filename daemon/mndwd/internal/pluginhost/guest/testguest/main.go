package main

import (
	"bufio"
	"bytes"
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
	"time"

	"mndwd/internal/pluginhost/frame"
)

type script struct {
	NoReady              bool     `json:"noReady"`
	IgnoreEOF            bool     `json:"ignoreEOF"`
	UnknownType          bool     `json:"unknownType"`
	UnknownOp            bool     `json:"unknownOp"`
	BudgetReplies        bool     `json:"budgetReplies"`
	HoldRepliesUntil     int      `json:"holdRepliesUntil"`
	BusyReply            bool     `json:"busyReply"`
	Stderr               string   `json:"stderr"`
	Stdout               string   `json:"stdout"`
	FDReportFile         string   `json:"fdReportFile"`
	EnvironmentFile      string   `json:"environmentFile"`
	EOFMarkerFile        string   `json:"eofMarkerFile"`
	PIDFile              string   `json:"pidFile"`
	ExitAfterMS          int      `json:"exitAfterMs"`
	SpawnStderrChild     bool     `json:"spawnStderrChild"`
	ReadyTypes           []string `json:"readyTypes"`
	ReplyStatus          int      `json:"replyStatus"`
	ReplyBody            string   `json:"replyBody"`
	ReplyBodyBytes       int      `json:"replyBodyBytes"`
	DiagnosticsBodyBytes int      `json:"diagnosticsBodyBytes"`
	EchoRequestBody      bool     `json:"echoRequestBody"`
}

type heldReply struct {
	id     uint64
	status int
	body   []byte
}

var unknownOpResult string

var errSelfExitTimer = errors.New("test guest self-exit timer")

func main() {
	if len(os.Args) != 2 {
		println("testguest: expected one script file")

		return
	}

	if err := run(os.Args[1]); err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, errSelfExitTimer) {
		println("testguest:", err)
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
			return nil
		}
	}

	types := behavior.ReadyTypes

	if types == nil {
		types = []string{}
	}

	if err := writeFrame(hostFile, "ready", map[string]any{"proto": 1, "types": types}); err != nil {
		return err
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
			return nil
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
			Type string `json:"t"`
			ID   uint64 `json:"id"`
			Op   string `json:"op"`
			More bool   `json:"more"`
		}

		if err := json.Unmarshal(mustJSON(value.Header), &header); err != nil {
			return err
		}

		if header.Type != "call" {
			continue
		}

		payload := append([]byte(nil), value.Payload...)

		for header.More {
			part, readErr := decodeFrame(reader, exitTimer)

			if readErr != nil {
				return readErr
			}

			payload = append(payload, part.Payload...)

			if err := json.Unmarshal(mustJSON(part.Header), &header); err != nil {
				return err
			}
		}

		if header.Op == "http.request" {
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
				first := bytes.Repeat([]byte("x"), frame.MaxPayloadBytes)

				if err := writeFrameWithPayload(hostFile, "ok", map[string]any{
					"id": header.ID, "status": 200,
					"headers": map[string][]string{"content-type": {"text/plain"}},
					"size":    1 << 20, "more": true,
				}, first); err != nil {
					return err
				}

				budgetReplyIDs = append(budgetReplyIDs, header.ID)

				if len(budgetReplyIDs) == 5 {
					for _, id := range budgetReplyIDs {
						remaining := bytes.Repeat([]byte("x"), (1<<20)-frame.MaxPayloadBytes)

						for offset := 0; offset < len(remaining); offset += frame.MaxPayloadBytes {
							end := offset + frame.MaxPayloadBytes

							if end > len(remaining) {
								end = len(remaining)
							}

							if err := writeFrameWithPayload(hostFile, "ok", map[string]any{"id": id, "more": end < len(remaining)}, remaining[offset:end]); err != nil {
								return err
							}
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
			payload := []byte(`{"guest":"ready"}`)

			if behavior.DiagnosticsBodyBytes > 0 {
				payload, _ = json.Marshal(strings.Repeat("x", behavior.DiagnosticsBodyBytes))
			}

			if err := writePayload(hostFile, "ok", map[string]any{"id": header.ID}, payload); err != nil {
				return err
			}
		}
	}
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
	if len(payload) <= frame.MaxPayloadBytes {
		fields["more"] = false

		return writeFrameWithPayload(writer, typeName, fields, payload)
	}

	fields["size"] = len(payload)

	for offset := 0; offset < len(payload); offset += frame.MaxPayloadBytes {
		end := offset + frame.MaxPayloadBytes

		if end > len(payload) {
			end = len(payload)
		}

		pieceFields := fields

		if offset > 0 {
			pieceFields = map[string]any{"id": fields["id"], "more": end < len(payload)}
		} else {
			pieceFields["more"] = end < len(payload)
		}

		if err := writeFrameWithPayload(writer, typeName, pieceFields, payload[offset:end]); err != nil {
			return err
		}
	}

	return nil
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
