package httpx

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/coder/websocket"
)

func TestContentSecurityPolicyHandlerUsesHeadersForEachMode(t *testing.T) {
	for _, test := range []struct {
		name       string
		mode       string
		wantPolicy string
		wantReport string
	}{
		{name: "enforce", mode: "enforce", wantPolicy: contentSecurityPolicyEnforce, wantReport: contentSecurityPolicyReportOnly},
		{name: "report", mode: "report", wantPolicy: contentSecurityPolicyFrameAncestors, wantReport: contentSecurityPolicyEnforceWithoutFrameAncestors + "; " + contentSecurityPolicyReportOnly},
		{name: "off", mode: "off"},
		{name: "empty mode defaults to enforce", wantPolicy: contentSecurityPolicyEnforce, wantReport: contentSecurityPolicyReportOnly},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(ContentSecurityPolicyHandler(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				_, _ = writer.Write([]byte("ok"))
			}), test.mode))

			t.Cleanup(server.Close)

			response, err := http.Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}

			_ = response.Body.Close()

			assertPolicyHeaders(t, response.Header, test.wantPolicy, test.wantReport)
		})
	}
}

func TestContentSecurityPolicyHandlerAddsHeadersForStatusOnlyAndEmptyHandlers(t *testing.T) {
	for _, test := range []struct {
		name   string
		handle http.HandlerFunc
	}{
		{
			name: "status only",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(http.StatusNotModified)
			},
		},
		{name: "nothing written", handle: func(http.ResponseWriter, *http.Request) {}},
		{
			name: "early hints before final status",
			handle: func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(http.StatusEarlyHints)
				writer.WriteHeader(http.StatusOK)
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(ContentSecurityPolicyHandler(test.handle, "enforce"))

			t.Cleanup(server.Close)

			response, err := http.Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}

			_ = response.Body.Close()

			assertPolicyHeaders(t, response.Header, contentSecurityPolicyEnforce, contentSecurityPolicyReportOnly)
		})
	}
}

func TestContentSecurityPolicyHandlerKeepsAnOwnPolicyAndDoesNotAddTheOtherHeader(t *testing.T) {
	for _, mode := range []string{"enforce", "report", "off"} {
		t.Run(mode, func(t *testing.T) {
			server := httptest.NewServer(ContentSecurityPolicyHandler(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Security-Policy", "default-src 'none'")

				_, _ = writer.Write([]byte("own"))
			}), mode))

			t.Cleanup(server.Close)

			response, err := http.Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}

			_ = response.Body.Close()

			assertPolicyHeaders(t, response.Header, "default-src 'none'", "")
		})
	}
}

func TestContentSecurityPolicyHandlerKeepsProxiedPoliciesByMode(t *testing.T) {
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

	for _, test := range []struct {
		name       string
		mode       string
		wantPolicy string
		wantReport string
	}{
		{name: "enforce", mode: "enforce", wantPolicy: contentSecurityPolicyEnforce, wantReport: contentSecurityPolicyReportOnly},
		{name: "report", mode: "report", wantPolicy: contentSecurityPolicyFrameAncestors, wantReport: contentSecurityPolicyEnforceWithoutFrameAncestors + "; " + contentSecurityPolicyReportOnly},
		{name: "off", mode: "off"},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(ContentSecurityPolicyHandler(httputil.NewSingleHostReverseProxy(target), test.mode))

			t.Cleanup(server.Close)

			plainResponse, plainErr := http.Get(server.URL + "/plain")

			if plainErr != nil {
				t.Fatal(plainErr)
			}

			_ = plainResponse.Body.Close()

			assertPolicyHeaders(t, plainResponse.Header, test.wantPolicy, test.wantReport)

			ownResponse, ownErr := http.Get(server.URL + "/own")

			if ownErr != nil {
				t.Fatal(ownErr)
			}

			_ = ownResponse.Body.Close()

			assertPolicyHeaders(t, ownResponse.Header, "default-src 'none'", "")
		})
	}
}

func TestContentSecurityPolicyHandlerOnWebSocketUpgradeByMode(t *testing.T) {
	for _, test := range []struct {
		name       string
		mode       string
		wantPolicy string
		wantReport string
	}{
		{name: "enforce", mode: "enforce", wantPolicy: contentSecurityPolicyEnforce, wantReport: contentSecurityPolicyReportOnly},
		{name: "report", mode: "report", wantPolicy: contentSecurityPolicyFrameAncestors, wantReport: contentSecurityPolicyEnforceWithoutFrameAncestors + "; " + contentSecurityPolicyReportOnly},
		{name: "off", mode: "off"},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(ContentSecurityPolicyHandler(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				connection, acceptErr := websocket.Accept(writer, request, nil)

				if acceptErr != nil {
					return
				}

				_ = connection.Close(websocket.StatusNormalClosure, "")
			}), test.mode))

			t.Cleanup(server.Close)

			connection, response, dialErr := websocket.Dial(context.Background(), "ws"+server.URL[len("http"):], nil)

			if dialErr != nil {
				t.Fatalf("upgrade through the wrapper failed: %v", dialErr)
			}

			_ = connection.CloseNow()

			if response.StatusCode != http.StatusSwitchingProtocols {
				t.Fatalf("status = %d, want 101", response.StatusCode)
			}

			assertPolicyHeaders(t, response.Header, test.wantPolicy, test.wantReport)
		})
	}
}

func TestContentSecurityPolicyHeadersKeepWebAssemblyAndInlineScriptHashes(t *testing.T) {
	hashes := []string{"'sha256-first'", "'sha256-second'"}
	content, reportOnly, enabled := ContentSecurityPolicyHeaders("enforce", hashes)

	if !enabled || !strings.Contains(content, "'wasm-unsafe-eval'") {
		t.Fatalf("enforced policy = %q, enabled %v; want WebAssembly permission", content, enabled)
	}

	if !strings.HasSuffix(content, strings.Join(hashes, " ")) {
		t.Fatalf("enforced policy = %q, want hashes at end", content)
	}

	if reportOnly != contentSecurityPolicyReportOnly {
		t.Fatalf("report-only policy = %q, want %q", reportOnly, contentSecurityPolicyReportOnly)
	}
}

func TestContentSecurityPolicyReportModeKeepsFrameProtectionAndHashesScripts(t *testing.T) {
	hashes := []string{"'sha256-first'", "'sha256-second'"}
	content, reportOnly, enabled := ContentSecurityPolicyHeaders("report", hashes)
	wantReportOnly := contentSecurityPolicyEnforceWithoutFrameAncestors + " " + strings.Join(hashes, " ") + "; " + contentSecurityPolicyReportOnly

	if !enabled || content != contentSecurityPolicyFrameAncestors {
		t.Fatalf("report mode Content-Security-Policy = %q, enabled %v", content, enabled)
	}

	if reportOnly != wantReportOnly {
		t.Fatalf("report mode Content-Security-Policy-Report-Only = %q, want %q", reportOnly, wantReportOnly)
	}
}

func assertPolicyHeaders(t *testing.T, headers http.Header, wantPolicy, wantReport string) {
	t.Helper()

	want := http.Header{}

	if wantPolicy != "" {
		want.Set("Content-Security-Policy", wantPolicy)
	}

	if wantReport != "" {
		want.Set("Content-Security-Policy-Report-Only", wantReport)
	}

	for _, name := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
		if got := headers.Values(name); !reflect.DeepEqual(got, want.Values(name)) {
			t.Errorf("%s = %q, want %q", name, got, want.Values(name))
		}
	}
}
