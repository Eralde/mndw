package httpx

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"testing"

	"github.com/coder/websocket"
)

func TestFrameAncestorsHandlerAddsThePolicyUnlessTheResponseHasItsOwn(t *testing.T) {
	for _, test := range []struct {
		name   string
		handle http.HandlerFunc
		want   string
	}{
		{
			name: "json body",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "application/json")

				_, _ = writer.Write([]byte("{}"))
			},
			want: FrameAncestorsPolicy,
		},
		{
			name: "html from a plugin backend",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "text/html; charset=utf-8")
				writer.WriteHeader(http.StatusAccepted)

				_, _ = writer.Write([]byte("<p>plugin</p>"))
			},
			want: FrameAncestorsPolicy,
		},
		{
			name: "status only",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(http.StatusNotModified)
			},
			want: FrameAncestorsPolicy,
		},
		{
			name:   "nothing written",
			handle: func(http.ResponseWriter, *http.Request) {},
			want:   FrameAncestorsPolicy,
		},
		{
			name: "own policy",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Security-Policy", "default-src 'none'")

				_, _ = writer.Write([]byte("<p>own</p>"))
			},
			want: "default-src 'none'",
		},
		{
			name: "early hints before the final status",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(http.StatusEarlyHints)
				writer.WriteHeader(http.StatusOK)
			},
			want: FrameAncestorsPolicy,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(FrameAncestorsHandler(test.handle))

			t.Cleanup(server.Close)

			response, err := http.Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}

			_ = response.Body.Close()

			if got := response.Header.Values("Content-Security-Policy"); len(got) != 1 || got[0] != test.want {
				t.Fatalf("Content-Security-Policy = %q, want one value %q", got, test.want)
			}
		})
	}
}

func TestFrameAncestorsHandlerKeepsTheUpstreamPolicyOfAProxiedResponse(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/own" {
			writer.Header().Set("Content-Security-Policy", "default-src 'none'")
		}

		_, _ = writer.Write([]byte("device"))
	}))

	t.Cleanup(upstream.Close)

	target, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}

	server := httptest.NewServer(FrameAncestorsHandler(httputil.NewSingleHostReverseProxy(target)))

	t.Cleanup(server.Close)

	for path, want := range map[string]string{"/own": "default-src 'none'", "/plain": FrameAncestorsPolicy} {
		response, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatal(err)
		}

		_ = response.Body.Close()

		if got := response.Header.Values("Content-Security-Policy"); len(got) != 1 || got[0] != want {
			t.Errorf("%s Content-Security-Policy = %q, want one value %q", path, got, want)
		}
	}
}

func TestFrameAncestorsHandlerLetsAWebSocketUpgrade(t *testing.T) {
	server := httptest.NewServer(FrameAncestorsHandler(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, nil)
		if err != nil {
			return
		}

		_ = connection.Close(websocket.StatusNormalClosure, "")
	})))

	t.Cleanup(server.Close)

	connection, response, err := websocket.Dial(context.Background(), "ws"+server.URL[len("http"):], nil)
	if err != nil {
		t.Fatalf("upgrade through the wrapper failed: %v", err)
	}

	_ = connection.CloseNow()

	if response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("status = %d, want 101", response.StatusCode)
	}
}
