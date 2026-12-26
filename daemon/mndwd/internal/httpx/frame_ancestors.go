package httpx

import "net/http"

// FrameAncestorsPolicy lets only mndw itself put its pages in a frame.
const FrameAncestorsPolicy = "frame-ancestors 'self'"

type frameAncestorsWriter struct {
	http.ResponseWriter
	wroteHeader bool
}

func (w *frameAncestorsWriter) addPolicy() {
	if w.Header().Get("Content-Security-Policy") == "" {
		w.Header().Set("Content-Security-Policy", FrameAncestorsPolicy)
	}
}

func (w *frameAncestorsWriter) WriteHeader(status int) {
	// A 1xx other than 101 is followed by the real status line, which carries the headers that count.
	if status >= http.StatusContinue && status < http.StatusOK && status != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(status)

		return
	}

	if !w.wroteHeader {
		w.wroteHeader = true

		w.addPolicy()
	}

	w.ResponseWriter.WriteHeader(status)
}

func (w *frameAncestorsWriter) Write(data []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}

	return w.ResponseWriter.Write(data)
}

// Unwrap lets http.ResponseController reach the Hijacker and Flusher of the real writer, which the WebSocket
// gateway and the streaming device proxy need.
func (w *frameAncestorsWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// FrameAncestorsHandler keeps every response mndwd sends out of other sites' frames: static files, the API, plugin
// backends and the device proxy alike. A response that already carries its own Content-Security-Policy (a plugin
// backend or the device chose one on purpose) keeps it; the policy is added at the moment the status line is
// written, because a reverse proxy copies upstream headers after the handler starts and an up-front value would sit
// next to the upstream's own policy instead of yielding to it.
func FrameAncestorsHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		wrapped := &frameAncestorsWriter{ResponseWriter: writer}

		next.ServeHTTP(wrapped, request)

		// A handler that wrote nothing still gets net/http's implicit 200 once it returns.
		if !wrapped.wroteHeader {
			wrapped.addPolicy()
		}
	})
}
