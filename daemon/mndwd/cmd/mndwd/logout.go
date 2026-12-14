package main

import (
	"net/http"

	"mndwd/internal/authz"
	"mndwd/internal/events"
)

// endSessionOnLogout closes the event sockets of a session when its device logout passes through the
// proxy. The device owns the session; mndwd only sees the DELETE. It acts after the device answered,
// whatever the answer was: a failed logout only costs the tab a reconnect, a missed one leaves a socket
// open past the logout.
func endSessionOnLogout(next http.Handler, verifier *authz.Verifier, sessions *events.Sessions) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodDelete || request.URL.Path != "/auth" {
			next.ServeHTTP(writer, request)

			return
		}

		key := authz.SessionKey(request)

		next.ServeHTTP(writer, request)

		if key == "" {
			return
		}

		verifier.Forget(key)
		sessions.End(key)
	})
}
