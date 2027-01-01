// Command history-client writes to and reads from the history of a plugin over the socket that mndwd gives to a
// service backend. It is the connection monitor of the History guide, written as a standalone program.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"time"
)

// historyError is a failure that the daemon reported. Code is the code of the daemon, so a caller can branch on it:
// HISTORY_DISABLED, BAD_REQUEST, TOO_MANY_REQUESTS, BODY_TOO_LARGE, HISTORY_FULL, HISTORY_RANGE_TOO_LARGE,
// HISTORY_UNAVAILABLE or INTERNAL.
type historyError struct {
	Code    string
	Message string
}

func (e *historyError) Error() string {
	return "history: " + e.Code + ": " + e.Message
}

// historyClient talks to the history socket of one plugin.
type historyClient struct {
	http *http.Client
}

func newHistoryClient(socketPath string) *historyClient {
	return &historyClient{http: &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
			},
		},
	}}
}

// call sends one request and returns the body of the answer. A failure of the daemon is a *historyError.
func (c *historyClient) call(method, path string, body any) ([]byte, error) {
	var payload io.Reader

	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}

		payload = bytes.NewReader(data)
	}

	// The host name is not used: every connection goes to the socket.
	request, err := http.NewRequest(method, "http://history"+path, payload)
	if err != nil {
		return nil, err
	}

	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := c.http.Do(request)
	if err != nil {
		return nil, err
	}

	defer response.Body.Close()

	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}

	if response.StatusCode >= 300 {
		var failure struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}

		_ = json.Unmarshal(data, &failure)

		return nil, &historyError{Code: failure.Error.Code, Message: failure.Error.Message}
	}

	return data, nil
}

// writeSample writes one sample of "wan". A nil round trip time is JSON null: no value, which is not 0.
func (c *historyClient) writeSample(rttMs *float64) error {
	up := 0

	if rttMs != nil {
		up = 1
	}

	_, err := c.call(http.MethodPost, "/v1/samples", map[string]any{
		"series":  "wan",
		"samples": []any{map[string]any{"values": map[string]any{"up": up, "rtt": rttMs}}},
	})

	return err
}

// writeEvent writes "down" or "up" to "outages".
func (c *historyClient) writeEvent(up bool) error {
	eventType := "down"

	if up {
		eventType = "up"
	}

	_, err := c.call(http.MethodPost, "/v1/events", map[string]any{"series": "outages", "type": eventType})

	return err
}

// minutesDown counts the minutes of the last hour in which at least one probe failed.
func (c *historyClient) minutesDown(now time.Time) (int, error) {
	query := url.Values{}

	query.Set("from", fmt.Sprint(now.Add(-time.Hour).UnixMilli()))
	query.Set("to", fmt.Sprint(now.UnixMilli()))
	query.Set("step", "1m")
	query.Set("fields", "up")

	data, err := c.call(http.MethodGet, "/v1/series/wan?"+query.Encode(), nil)
	if err != nil {
		return 0, err
	}

	var answer struct {
		Keys map[string]map[string]struct {
			Avg []*float64 `json:"avg"`
		} `json:"keys"`
	}

	if err := json.Unmarshal(data, &answer); err != nil {
		return 0, err
	}

	down := 0

	// A minute with no samples has null here, which decodes to nil. It is not counted.
	for _, avg := range answer.Keys[""]["up"].Avg {
		if avg != nil && *avg < 1 {
			down++
		}
	}

	return down, nil
}

func main() {
	socketPath := os.Getenv("MNDW_HISTORY_SOCKET")

	if socketPath == "" {
		log.Fatal("MNDW_HISTORY_SOCKET is not set: the manifest declares no history series")
	}

	client := newHistoryClient(socketPath)
	rtt := 12.5

	// A real service does this from a ticker, once a minute. Here it is one pass: an answer, a lost probe, an event.
	for _, step := range []func() error{
		func() error { return client.writeSample(&rtt) },
		func() error { return client.writeSample(nil) },
		func() error { return client.writeEvent(false) },
	} {
		if err := step(); err != nil {
			// Do not stop for a failed write: the next tick tries again.
			log.Print(err)
		}
	}

	down, err := client.minutesDown(time.Now())
	if err != nil {
		// With Background telemetry off every call fails with HISTORY_DISABLED. That is not a reason to stop.
		log.Print(err)

		return
	}

	fmt.Printf("minutes down in the last hour: %d\n", down)
}
