package services

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/events"
)

const (
	defaultPublishTimeout = 10 * time.Second
	publishDialTimeout    = 5 * time.Second

	// MaxNoticeFrameBytes only guards the host against a frame far over what mndwd takes; the notice rules are
	// mndwd's. A notice of 4 KiB written with \u escapes is about six times that, so the guard sits well above it and
	// well below the daemon's 64 KiB read limit, which would end the connection instead of answering.
	MaxNoticeFrameBytes = 32 << 10

	maxPublishAnswerBytes = 16 << 10

	daemonCodeLimit          = "LIMIT"
	daemonCodeInvalid        = "INVALID_MESSAGE"
	daemonSocketClosedNotice = "plugin event socket is closed"
)

// NoticeFrame wraps the JSON object of a notice in the socket's publish message. It checks only that the notice is
// one JSON object and not huge; key, level, text and limits are mndwd's to judge.
func NoticeFrame(notice []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(notice)

	if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
		return nil, newError(CodeBadRequest, "a notice must be an object with key, level and text")
	}

	frame := make([]byte, 0, len(trimmed)+40)
	frame = append(frame, `{"type":"publish","notice":`...)
	frame = append(frame, trimmed...)
	frame = append(frame, '}')

	if len(frame) > MaxNoticeFrameBytes {
		return nil, newError(CodeBadRequest, fmt.Sprintf("a notice may not be larger than %d bytes", MaxNoticeFrameBytes))
	}

	return frame, nil
}

// Publish sends one notice to mndwd over a short connection of its own, so it works while the plugin reads no
// events, while its subscription waits for credit, and while it has none. One notice at a time uses the connection;
// the call, the wait for its turn included, ends within the configured time, and also when ctx ends.
//
// The failure says whether the notice may be out:
//   - bad_request, limit: mndwd answered and did not publish it. The message is mndwd's.
//   - closed, busy: the notice was not sent (no socket, no connection, no turn in time, mndwd closing, or mndwd
//     refused the connection because the plugin has all its connections open).
//   - timeout, or canceled once the notice was written: mndwd may have published it. The host never sends it again.
func (service *Events) Publish(ctx context.Context, notice []byte) error {
	if ctx == nil {
		ctx = context.Background()
	}

	frame, err := NoticeFrame(notice)
	if err != nil {
		return err
	}

	if service.socketPath == "" {
		return newError(CodeClosed, "event socket is unavailable; the notice was not sent")
	}

	callContext, cancel := context.WithTimeout(ctx, service.publishTimeout)

	defer cancel()

	select {
	case service.publishSlot <- struct{}{}:
		defer func() { <-service.publishSlot }()
	case <-callContext.Done():
		return notSent(ctx, CodeBusy, "another notice is still being sent")
	}

	connection, release, err := service.dialPublish(callContext)
	if err != nil {
		return notSent(ctx, CodeClosed, "event socket is unavailable: "+err.Error())
	}

	defer release()

	defer func() { _ = connection.CloseNow() }()

	connection.SetReadLimit(maxPublishAnswerBytes)

	if err := connection.Write(callContext, websocket.MessageText, frame); err != nil {
		return notSent(ctx, CodeClosed, "event socket is unavailable: "+err.Error())
	}

	return publishAnswer(ctx, callContext, connection)
}

func (service *Events) dialPublish(ctx context.Context) (*websocket.Conn, func(), error) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", service.socketPath)
		},
	}

	dialContext, cancel := context.WithTimeout(ctx, publishDialTimeout)

	defer cancel()

	connection, _, err := websocket.Dial(dialContext, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		transport.CloseIdleConnections()

		return nil, nil, err
	}

	return connection, transport.CloseIdleConnections, nil
}

// notSent is the failure before the notice was written. A call that its owner canceled says so; anything else, an
// owner's deadline included, is the socket or the queue.
func notSent(parent context.Context, code Code, reason string) error {
	if errors.Is(parent.Err(), context.Canceled) {
		return newError(CodeCanceled, "the call was canceled before the notice was sent")
	}

	return newError(code, reason+"; the notice was not sent")
}

func publishAnswer(parent, ctx context.Context, connection *websocket.Conn) error {
	for {
		_, message, err := connection.Read(ctx)
		if websocket.CloseStatus(err) == events.CloseSubscriberLimit {
			// mndwd closes the ninth connection before it reads anything.
			return newError(CodeBusy, "mndwd has no free connection for the plugin; the notice was not sent")
		}

		if err != nil {
			return outcomeUnknown(parent, err)
		}

		var answer struct {
			Type    string `json:"type"`
			Code    string `json:"code"`
			Message string `json:"message"`
		}

		if json.Unmarshal(message, &answer) != nil {
			continue
		}

		switch answer.Type {
		case "published":
			return nil
		case "error":
			return daemonRefusal(answer.Code, answer.Message)
		}
	}
}

// outcomeUnknown is the failure after the notice was written: mndwd may have published it, and the host does not
// try again, so the plugin decides.
func outcomeUnknown(parent context.Context, cause error) error {
	if errors.Is(parent.Err(), context.Canceled) {
		return newError(CodeCanceled, "the call was canceled after the notice was sent; it may have been published")
	}

	reason := "no answer"

	if !errors.Is(cause, context.DeadlineExceeded) {
		reason = "the connection ended before the answer"
	}

	return newError(CodeTimeout, reason+" from mndwd after the notice was sent; it may or may not have been published")
}

// daemonRefusal turns mndwd's error frame into the host's error, keeping mndwd's own message.
func daemonRefusal(code, message string) error {
	switch {
	case code == daemonCodeLimit:
		return newError(CodeLimit, message)
	case code == daemonCodeInvalid && message == daemonSocketClosedNotice:
		return newError(CodeClosed, message+"; the notice was not sent")
	case code == daemonCodeInvalid:
		return newError(CodeBadRequest, message)
	default:
		return newError(CodeInternal, fmt.Sprintf("mndwd answered %s: %s", code, message))
	}
}
