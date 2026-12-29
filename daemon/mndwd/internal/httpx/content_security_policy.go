package httpx

import (
	"net/http"
	"strings"
)

// ContentSecurityPolicyHeaders returns the two headers for an mndw page in the configured mode.
// An empty or unknown mode fails closed as enforce so it cannot silently remove framing protection.
func ContentSecurityPolicyHeaders(mode string, inlineScriptHashes []string) (content, reportOnly string, enabled bool) {
	switch mode {
	case "off":
		return "", "", false
	case "report":
		return contentSecurityPolicyFrameAncestors,
			appendInlineScriptHashes(contentSecurityPolicyEnforceWithoutFrameAncestors, inlineScriptHashes) + "; " + contentSecurityPolicyReportOnly,
			true
	default:
		return appendInlineScriptHashes(contentSecurityPolicyEnforce, inlineScriptHashes), contentSecurityPolicyReportOnly, true
	}
}

func appendInlineScriptHashes(policy string, inlineScriptHashes []string) string {
	if len(inlineScriptHashes) == 0 {
		return policy
	}

	return policy + " " + strings.Join(inlineScriptHashes, " ")
}

type contentSecurityPolicyWriter struct {
	http.ResponseWriter
	mode        string
	wroteHeader bool
}

func (w *contentSecurityPolicyWriter) addPolicy() {
	if w.Header().Get("Content-Security-Policy") != "" {
		return
	}

	content, reportOnly, enabled := ContentSecurityPolicyHeaders(w.mode, nil)

	if !enabled {
		return
	}

	w.Header().Set("Content-Security-Policy", content)
	w.Header().Set("Content-Security-Policy-Report-Only", reportOnly)
}

func (w *contentSecurityPolicyWriter) WriteHeader(status int) {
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

func (w *contentSecurityPolicyWriter) Write(data []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}

	return w.ResponseWriter.Write(data)
}

// Unwrap lets http.ResponseController reach the real writer's Hijacker and Flusher for WebSockets and streaming proxies.
func (w *contentSecurityPolicyWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// ContentSecurityPolicyHandler applies both mndw policies to every response unless that response already carries its
// own Content-Security-Policy. The policy is added at the status line so a proxy's copied upstream policy takes
// precedence. Off mode passes responses through unchanged.
func ContentSecurityPolicyHandler(next http.Handler, mode string) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		wrapped := &contentSecurityPolicyWriter{ResponseWriter: writer, mode: mode}

		next.ServeHTTP(wrapped, request)

		// A handler that wrote nothing still gets net/http's implicit 200 once it returns.
		if !wrapped.wroteHeader {
			wrapped.addPolicy()
		}
	})
}
