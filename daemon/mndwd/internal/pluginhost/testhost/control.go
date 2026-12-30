package testhost

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

const ControlPath = "/_mndw/test/clock"

const EventsControlPath = "/_mndw/test/events"

const maxControlBodyBytes = 1024

type stepClock interface {
	Now() time.Time
	Step(time.Duration) error
}

// ControlHandler returns the HTTP route that advances the test host's virtual clock.
func ControlHandler(clock stepClock, events ...http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == EventsControlPath {
			if len(events) == 0 || events[0] == nil {
				http.NotFound(writer, request)

				return
			}

			events[0].ServeHTTP(writer, request)

			return
		}

		if request.URL.Path != ControlPath {
			http.NotFound(writer, request)

			return
		}

		if request.Method != http.MethodPost {
			writer.Header().Set("Allow", http.MethodPost)
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

			return
		}

		decoder := json.NewDecoder(http.MaxBytesReader(writer, request.Body, maxControlBodyBytes))
		var fields map[string]json.RawMessage

		if err := decoder.Decode(&fields); err != nil {
			http.Error(writer, "invalid clock step", http.StatusBadRequest)

			return
		}

		value, exists := fields["advanceMs"]

		if !exists || len(fields) != 1 {
			http.Error(writer, "invalid clock step", http.StatusBadRequest)

			return
		}

		var input struct {
			AdvanceMs *int64 `json:"advanceMs"`
		}

		if err := json.Unmarshal(value, &input.AdvanceMs); err != nil || input.AdvanceMs == nil {
			http.Error(writer, "invalid clock step", http.StatusBadRequest)

			return
		}

		var extra any

		if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
			http.Error(writer, "invalid clock step", http.StatusBadRequest)

			return
		}

		maxMilliseconds := int64(1<<63-1) / int64(time.Millisecond)

		if *input.AdvanceMs < 0 || *input.AdvanceMs > maxMilliseconds {
			http.Error(writer, "clock step is out of range", http.StatusBadRequest)

			return
		}

		if err := clock.Step(time.Duration(*input.AdvanceMs) * time.Millisecond); err != nil {
			http.Error(writer, err.Error(), http.StatusBadRequest)

			return
		}

		writer.Header().Set("Cache-Control", "no-store")
		writer.Header().Set("Content-Type", "application/json")

		_ = json.NewEncoder(writer).Encode(map[string]int64{"nowMs": clock.Now().UnixMilli()})
	})
}
