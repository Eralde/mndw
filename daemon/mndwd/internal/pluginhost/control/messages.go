// Package control holds the messages between the daemon and the shared host,
// and the connection that carries them.
//
// The leg is internal: the daemon and the shared host are one binary from one
// release, so the messages are not a contract and carry no fixtures for
// another language. The transport is the length-prefixed JSON of package
// frame, on a socket pair that the shared host inherits as descriptor 3.
//
// The life of a tenant, which the daemon's manager and the shared host both
// follow:
//
//   - A Load for a plugin that is still loaded is refused with a Loaded that
//     has a Reason. There is never a second tenant under one plugin id.
//   - Every Loaded without a Reason is followed by exactly one Exited for that
//     plugin, and only then is the tenant gone: the daemon sends no Unload
//     after an Exited. A refused Load has no Exited.
//   - Unload (graceful: the guest's own shutdown) and Kill (immediate) are
//     requests, and Exited is their only reply. Neither has a reply of its
//     own. One for a plugin that is not loaded is ignored, because the guest
//     may have exited while the request was on its way.
//   - In terms of the supervisor's process interface, Terminate is Unload,
//     Kill is Kill, and Wait ends on Exited, or on the connection dropping.
package control

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"mndwd/internal/pluginhost/frame"
)

// Version is the control protocol version. The host announces it in hello and
// a peer that sees another number ends the connection.
const Version = 1

// RemoteRunnerEnv is the variable of the remote runner's setting. It belongs
// to single-plugin hosts only, so a shared host never receives it.
const RemoteRunnerEnv = "MNDW_DEV_EXEC_SSH"

// MaxControlPayloadBytes is the maximum payload carried by one control frame.
const MaxControlPayloadBytes = 64 << 10

// MaxLogLineBytes is the longest log line one message carries. The sender
// splits a longer stderr line, and splits at every newline.
const MaxLogLineBytes = MaxControlPayloadBytes

var (
	// ErrUnknownMessage is returned for a frame whose type this version does not
	// define.
	ErrUnknownMessage = errors.New("unknown control message")
	// ErrVersionMismatch is returned when the peer's hello names another version.
	ErrVersionMismatch = errors.New("control protocol version mismatch")
	// ErrRemoteRunnerSetting is returned for a load whose environment carries
	// the remote runner's setting.
	ErrRemoteRunnerSetting = errors.New("load carries " + RemoteRunnerEnv)
)

// Message is one control message. The concrete types are Hello, Load, Loaded,
// Unload, Kill, Exited and Log, always passed by value.
type Message interface {
	messageType() string
	encode() (frame.Frame, error)
}

// Hello opens a connection. The shared host sends it first.
type Hello struct {
	Version int
}

// Load asks the shared host to start one plugin. Env is exactly what the
// daemon would give that plugin's single-plugin host, so nothing of it is
// listed field by field here.
type Load struct {
	Plugin string
	Args   []string
	Env    map[string]string
}

// Loaded answers a Load. An empty Reason is success and Pid, which is always
// positive, names the guest; otherwise the load is refused and Reason says why.
type Loaded struct {
	Plugin string
	Pid    int
	Reason string
}

// Unload asks the host to stop one plugin and release its tenant.
type Unload struct {
	Plugin string
}

// Kill asks the host to kill one plugin's guest without waiting.
type Kill struct {
	Plugin string
}

// Exited reports that a plugin's guest is gone. Code is the exit code, or -1
// when a signal ended the guest; Signal then holds the form that
// syscall.Signal.String gives ("killed"). A Signal with any other Code is
// invalid.
type Exited struct {
	Plugin string
	Code   int
	Signal string
}

// Log carries one line of a plugin's stderr. Line has no trailing newline and
// none inside; the receiver adds the newline where it needs one.
type Log struct {
	Plugin string
	Line   string
}

const (
	typeHello  = "hello"
	typeLoad   = "load"
	typeLoaded = "loaded"
	typeUnload = "unload"
	typeKill   = "kill"
	typeExited = "exited"
	typeLog    = "log"
)

// loadBody is the payload of a load frame. The environment can outgrow the
// 16 KiB header, so it travels in the 64 KiB payload.
type loadBody struct {
	Args []string          `json:"args"`
	Env  map[string]string `json:"env"`
}

// loadWire is loadBody as the decoder reads it: a pointer shows a missing or
// null member, which must not pass as an empty one.
type loadWire struct {
	Args *[]string          `json:"args"`
	Env  *map[string]string `json:"env"`
}

func (Hello) messageType() string  { return typeHello }
func (Load) messageType() string   { return typeLoad }
func (Loaded) messageType() string { return typeLoaded }
func (Unload) messageType() string { return typeUnload }
func (Kill) messageType() string   { return typeKill }
func (Exited) messageType() string { return typeExited }
func (Log) messageType() string    { return typeLog }

func (m Hello) encode() (frame.Frame, error) {
	return newFrame(typeHello, field{"v", m.Version})
}

func (m Load) encode() (frame.Frame, error) {
	if err := m.validate(); err != nil {
		return frame.Frame{}, err
	}

	body, err := json.Marshal(loadBody{Args: nonNil(m.Args), Env: nonNilEnv(m.Env)})
	if err != nil {
		return frame.Frame{}, fmt.Errorf("encode load body: %w", err)
	}

	out, err := newFrame(typeLoad, field{"plugin", m.Plugin})
	out.Payload = body

	return out, err
}

func (m Loaded) encode() (frame.Frame, error) {
	if err := m.validate(); err != nil {
		return frame.Frame{}, err
	}

	fields := []field{{"plugin", m.Plugin}}

	if m.Reason != "" {
		fields = append(fields, field{"reason", m.Reason})
	} else {
		fields = append(fields, field{"pid", m.Pid})
	}

	return newFrame(typeLoaded, fields...)
}

func (m Unload) encode() (frame.Frame, error) {
	if err := requirePlugin(m.Plugin); err != nil {
		return frame.Frame{}, err
	}

	return newFrame(typeUnload, field{"plugin", m.Plugin})
}

func (m Kill) encode() (frame.Frame, error) {
	if err := requirePlugin(m.Plugin); err != nil {
		return frame.Frame{}, err
	}

	return newFrame(typeKill, field{"plugin", m.Plugin})
}

func (m Exited) encode() (frame.Frame, error) {
	if err := m.validate(); err != nil {
		return frame.Frame{}, err
	}

	fields := []field{{"plugin", m.Plugin}, {"code", m.Code}}

	if m.Signal != "" {
		fields = append(fields, field{"signal", m.Signal})
	}

	return newFrame(typeExited, fields...)
}

func (m Log) encode() (frame.Frame, error) {
	if err := requirePlugin(m.Plugin); err != nil {
		return frame.Frame{}, err
	}

	out, err := newFrame(typeLog, field{"plugin", m.Plugin})
	out.Payload = []byte(m.Line)

	return out, err
}

func (m Loaded) validate() error {
	if err := requirePlugin(m.Plugin); err != nil {
		return err
	}

	if m.Reason == "" && m.Pid <= 0 {
		return fmt.Errorf("loaded has no positive pid: %d", m.Pid)
	}

	return nil
}

func (m Exited) validate() error {
	if err := requirePlugin(m.Plugin); err != nil {
		return err
	}

	if m.Signal != "" && m.Code != -1 {
		return fmt.Errorf("exited names signal %q with code %d, want -1", m.Signal, m.Code)
	}

	return nil
}

func (m Load) validate() error {
	if err := requirePlugin(m.Plugin); err != nil {
		return err
	}

	if _, ok := m.Env[RemoteRunnerEnv]; ok {
		return ErrRemoteRunnerSetting
	}

	return nil
}

// decode turns a frame into a message. A frame of another type, or one with a
// missing or mistyped field, is an error: the connection is not usable after
// it, because the two ends no longer agree on the protocol.
func decode(in frame.Frame) (Message, error) {
	var messageType string

	if err := readField(in, "t", &messageType, true); err != nil {
		return nil, err
	}

	switch messageType {
	case typeHello:
		var m Hello

		if err := readField(in, "v", &m.Version, true); err != nil {
			return nil, err
		}

		return m, nil
	case typeLoad:
		return decodeLoad(in)
	case typeLoaded:
		return decodeLoaded(in)
	case typeUnload:
		plugin, err := readPlugin(in)

		return Unload{Plugin: plugin}, err
	case typeKill:
		plugin, err := readPlugin(in)

		return Kill{Plugin: plugin}, err
	case typeExited:
		return decodeExited(in)
	case typeLog:
		plugin, err := readPlugin(in)

		return Log{Plugin: plugin, Line: string(in.Payload)}, err
	default:
		return nil, fmt.Errorf("%w: %q", ErrUnknownMessage, messageType)
	}
}

func decodeLoad(in frame.Frame) (Message, error) {
	plugin, err := readPlugin(in)
	if err != nil {
		return nil, err
	}

	var body loadWire

	if err := json.Unmarshal(in.Payload, &body); err != nil {
		return nil, fmt.Errorf("decode load body: %w", err)
	}

	// A load with no environment would build a tenant without PATH and
	// MNDW_PLUGIN_*, and the guest would fail far from the cause.
	if body.Args == nil || body.Env == nil {
		return nil, errors.New("load body needs both args and env")
	}

	m := Load{Plugin: plugin, Args: *body.Args, Env: *body.Env}

	return m, m.validate()
}

func decodeLoaded(in frame.Frame) (Message, error) {
	m := Loaded{}

	if err := readField(in, "plugin", &m.Plugin, true); err != nil {
		return nil, err
	}

	if err := readField(in, "reason", &m.Reason, false); err != nil {
		return nil, err
	}

	// A refusal has no guest, so it carries no pid.
	if m.Reason == "" {
		if err := readField(in, "pid", &m.Pid, true); err != nil {
			return nil, err
		}
	}

	return m, m.validate()
}

func decodeExited(in frame.Frame) (Message, error) {
	m := Exited{}

	if err := readField(in, "plugin", &m.Plugin, true); err != nil {
		return nil, err
	}

	if err := readField(in, "code", &m.Code, true); err != nil {
		return nil, err
	}

	if err := readField(in, "signal", &m.Signal, false); err != nil {
		return nil, err
	}

	return m, m.validate()
}

func requirePlugin(plugin string) error {
	if plugin == "" {
		return errors.New("control message has no plugin id")
	}

	return nil
}

func readPlugin(in frame.Frame) (string, error) {
	var plugin string

	if err := readField(in, "plugin", &plugin, true); err != nil {
		return "", err
	}

	return plugin, requirePlugin(plugin)
}

func readField(in frame.Frame, name string, dst any, required bool) error {
	raw, ok := in.Header[name]

	if !ok {
		if required {
			return fmt.Errorf("control message has no %q field", name)
		}

		return nil
	}

	// Unmarshal leaves the zero value for null and reports nothing, so a
	// garbled report would read as a clean exit 0.
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return fmt.Errorf("control message field %q is null", name)
	}

	if err := json.Unmarshal(raw, dst); err != nil {
		return fmt.Errorf("control message field %q: %w", name, err)
	}

	return nil
}

type field struct {
	name  string
	value any
}

// newFrame builds a frame with the type and the fields in its header.
func newFrame(messageType string, fields ...field) (frame.Frame, error) {
	header := make(map[string]json.RawMessage, len(fields)+1)

	for _, f := range append([]field{{"t", messageType}}, fields...) {
		raw, err := json.Marshal(f.value)
		if err != nil {
			return frame.Frame{}, fmt.Errorf("encode %s field %q: %w", messageType, f.name, err)
		}

		header[f.name] = raw
	}

	return frame.Frame{Header: header}, nil
}

func nonNil(args []string) []string {
	if args == nil {
		return []string{}
	}

	return args
}

func nonNilEnv(env map[string]string) map[string]string {
	if env == nil {
		return map[string]string{}
	}

	return env
}
