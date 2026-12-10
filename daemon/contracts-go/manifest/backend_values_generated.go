// GENERATED from frontend/sdk-internal/src/manifest-schema.ts — do not edit by hand.
package manifest

type BackendRuntime string

const (
	BackendRuntimeNativeStandalone BackendRuntime = "native-standalone"
	BackendRuntimeNativeGuest      BackendRuntime = "native-guest"
	BackendRuntimeEmbeddedLua      BackendRuntime = "embedded-lua"
)

type BackendTransport string

const (
	BackendTransportHTTP      BackendTransport = "http"
	BackendTransportWebSocket BackendTransport = "websocket"
)

type BackendAccess string

const (
	BackendAccessSession BackendAccess = "session"
	BackendAccessPublic  BackendAccess = "public"
)
