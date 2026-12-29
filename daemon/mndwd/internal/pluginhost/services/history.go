package services

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"
	"unicode/utf8"
)

const (
	// HistorySocketEnv names the per-plugin Unix HTTP socket that serves history.
	HistorySocketEnv = "MNDW_HISTORY_SOCKET"
	// MaxHistoryAnswerBytes bounds JSON expanded into Lua and guest memory on 128 MiB devices.
	MaxHistoryAnswerBytes = 256 << 10
	maxHistoryErrorBytes  = 16 << 10
	historyRequestTimeout = 30 * time.Second
)

// LimitHistoryAnswer applies the per-answer bound before JSON expands into a guest runtime.
func LimitHistoryAnswer(answer []byte) ([]byte, error) {
	if len(answer) > MaxHistoryAnswerBytes {
		return nil, newError(CodeLimit, fmt.Sprintf("history answer exceeds %d bytes; use a coarser step, fewer keys or fields, or a shorter range", MaxHistoryAnswerBytes))
	}

	return answer, nil
}

// HistoryService is the per-plugin history socket client used by Lua and native guest hosts.
type HistoryService interface {
	Close() error
	WriteSamples(context.Context, string, []byte) error
	WriteEvent(context.Context, string, []byte) error
	Query(context.Context, string, []byte) ([]byte, error)
	Events(context.Context, string, []byte) ([]byte, error)
	Status(context.Context) ([]byte, error)
}

// HistoryConfig is everything one hosted backend needs to call its daemon-owned history socket.
type HistoryConfig struct {
	// SocketPath is MNDW_HISTORY_SOCKET. The daemon sets it only for a plugin with a history declaration.
	SocketPath string
	// Dial replaces Unix dialing in tests.
	Dial func(context.Context) (net.Conn, error)
	// Timeout bounds one socket call. Zero uses 30 seconds.
	Timeout time.Duration
}

// History calls the existing daemon history API over the plugin's private Unix socket.
type History struct {
	client    *http.Client
	transport *http.Transport
	config    HistoryConfig
}

// NewHistory returns the client of one plugin's history API.
func NewHistory(config HistoryConfig) *History {
	if config.Timeout <= 0 {
		config.Timeout = historyRequestTimeout
	}

	if config.Dial == nil && config.SocketPath != "" {
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		config.Dial = func(ctx context.Context) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", config.SocketPath)
		}
	}

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		if config.Dial == nil {
			return nil, errors.New("history socket is not configured")
		}

		return config.Dial(ctx)
	}}

	return &History{
		client:    &http.Client{Transport: transport},
		transport: transport,
		config:    config,
	}
}

// WriteSamples writes one JSON sample array to the plugin's history socket.
func (history *History) WriteSamples(ctx context.Context, series string, samples []byte) error {
	body, err := history.writeBody(series, samples, "samples")
	if err != nil {
		return err
	}

	_, err = history.request(ctx, http.MethodPost, "/v1/samples", body, false)

	return err
}

// WriteEvent writes one JSON event object to the plugin's history socket.
func (history *History) WriteEvent(ctx context.Context, series string, event []byte) error {
	body, err := history.writeBody(series, event, "event")
	if err != nil {
		return err
	}

	_, err = history.request(ctx, http.MethodPost, "/v1/events", body, false)

	return err
}

// Query reads one declared gauge or counter series. query is a URL-encoded query string.
func (history *History) Query(ctx context.Context, series string, query []byte) ([]byte, error) {
	return history.readSeries(ctx, series, query, false)
}

// Events reads one declared event series. query is a URL-encoded query string.
func (history *History) Events(ctx context.Context, series string, query []byte) ([]byte, error) {
	return history.readSeries(ctx, series, query, true)
}

// Status returns this plugin's history status JSON.
func (history *History) Status(ctx context.Context) ([]byte, error) {
	return history.request(ctx, http.MethodGet, "/v1/status", nil, true)
}

// Close releases idle HTTP connections.
func (history *History) Close() error {
	history.transport.CloseIdleConnections()

	return nil
}

func (history *History) writeBody(series string, value []byte, field string) ([]byte, error) {
	if !validHistorySeriesID(series) {
		return nil, newError(CodeBadRequest, "history series id must match [a-z][a-z0-9-]{0,31}")
	}

	if !json.Valid(value) {
		return nil, newError(CodeBadRequest, "history "+field+" payload must be valid JSON")
	}

	if field == "samples" {
		return json.Marshal(struct {
			Series  string          `json:"series"`
			Samples json.RawMessage `json:"samples"`
		}{Series: series, Samples: value})
	}

	var event map[string]json.RawMessage

	if err := json.Unmarshal(value, &event); err != nil || event == nil {
		return nil, newError(CodeBadRequest, "history event payload must be a JSON object")
	}

	seriesValue, err := json.Marshal(series)
	if err != nil {
		return nil, newError(CodeInternal, "history event payload could not be encoded")
	}

	event["series"] = seriesValue

	return json.Marshal(event)
}

func (history *History) readSeries(ctx context.Context, series string, query []byte, events bool) ([]byte, error) {
	if !validHistorySeriesID(series) {
		return nil, newError(CodeBadRequest, "history series id must match [a-z][a-z0-9-]{0,31}")
	}

	if !utf8.Valid(query) {
		return nil, newError(CodeBadRequest, "history query must be UTF-8")
	}
	if bytes.IndexByte(query, ' ') >= 0 {
		return nil, newError(CodeBadRequest, "history query must URL-encode spaces")
	}

	if _, err := url.ParseQuery(string(query)); err != nil {
		return nil, newError(CodeBadRequest, "history query must be a valid URL query")
	}

	path := "/v1/series/" + url.PathEscape(series)

	if events {
		path += "/events"
	}

	if len(query) > 0 {
		path += "?" + string(query)
	}

	return history.request(ctx, http.MethodGet, path, nil, true)
}

func (history *History) request(
	ctx context.Context,
	method string,
	path string,
	body []byte,
	wantPayload bool,
) ([]byte, error) {
	if history.config.Dial == nil {
		return nil, newError(CodeBusy, "history socket is unavailable")
	}

	if ctx == nil {
		ctx = context.Background()
	}

	ctx, cancel := context.WithTimeout(ctx, history.config.Timeout)

	defer cancel()

	request, err := http.NewRequestWithContext(ctx, method, "http://history"+path, bytes.NewReader(body))
	if err != nil {
		return nil, newError(CodeBadRequest, "history request is invalid")
	}

	if method == http.MethodPost {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := history.client.Do(request)
	if err != nil {
		return nil, historyRequestError(ctx, err)
	}

	defer func() {
		_ = response.Body.Close()
	}()

	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, historyResponseError(ctx, response)
	}

	if !wantPayload {
		if response.StatusCode != http.StatusNoContent {
			return nil, newError(CodeInternal, "history socket returned an unexpected write answer")
		}

		return nil, nil
	}

	if response.StatusCode != http.StatusOK {
		return nil, newError(CodeInternal, "history socket returned an unexpected read answer")
	}

	answer, err := io.ReadAll(io.LimitReader(response.Body, MaxHistoryAnswerBytes+1))
	if err != nil {
		return nil, historyRequestError(ctx, err)
	}

	answer = bytes.TrimSuffix(answer, []byte("\n"))

	return LimitHistoryAnswer(answer)
}

func historyRequestError(ctx context.Context, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return wrapError(CodeCanceled, "history request canceled", err)
	}

	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return wrapError(CodeTimeout, "history request timed out", err)
	}

	return wrapError(CodeBusy, "history socket is unavailable", err)
}

func historyResponseError(ctx context.Context, response *http.Response) error {
	message, readErr := io.ReadAll(io.LimitReader(response.Body, maxHistoryErrorBytes+1))

	if readErr != nil {
		return historyRequestError(ctx, readErr)
	}

	if len(message) > maxHistoryErrorBytes {
		return newError(CodeInternal, "history error answer is too large")
	}

	var answer struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}

	if err := json.Unmarshal(message, &answer); err != nil || answer.Error.Code == "" {
		return newError(CodeInternal, fmt.Sprintf("history socket returned HTTP %d", response.StatusCode))
	}

	code := historyServiceCode(response.StatusCode, answer.Error.Code)

	return newError(code, answer.Error.Message)
}

func validHistorySeriesID(value string) bool {
	if len(value) < 1 || len(value) > 32 || value[0] < 'a' || value[0] > 'z' {
		return false
	}

	for index := 1; index < len(value); index++ {
		character := value[index]
		if character != '-' && (character < 'a' || character > 'z') && (character < '0' || character > '9') {
			return false
		}
	}

	return true
}

func historyServiceCode(status int, code string) Code {
	switch code {
	case "BAD_REQUEST":
		return CodeBadRequest
	case "history_disabled":
		return CodeNotPermitted
	case "history_unavailable", "BACKEND_UNAVAILABLE":
		return CodeBusy
	case "TOO_MANY_REQUESTS":
		return CodeBusy
	case "BODY_TOO_LARGE", "history_full", "STORAGE_FULL", "HISTORY_RANGE_TOO_LARGE":
		return CodeLimit
	case "NOT_FOUND":
		return CodeNotFound
	case "INTERNAL":
		return CodeInternal
	}

	switch {
	case status == http.StatusBadRequest:
		return CodeBadRequest
	case status == http.StatusNotFound:
		return CodeNotFound
	case status == http.StatusTooManyRequests:
		return CodeBusy
	case status == http.StatusRequestEntityTooLarge || status == http.StatusInsufficientStorage:
		return CodeLimit
	case status == http.StatusServiceUnavailable:
		return CodeBusy
	default:
		return CodeInternal
	}
}
