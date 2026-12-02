// Package protocol defines WebSocket close codes shared by the daemon and SDK.
package protocol

// BackendSocketCloseCodes maps daemon error codes to the application close
// codes defined by contracts/protocol/backend-websocket-close-codes.json.
// Keep it aligned with that fixture; BACKEND_BUSY is reserved and not sent yet.
var BackendSocketCloseCodes = map[string]int{
	"NOT_APPROVED":         4001,
	"DISABLED":             4002,
	"BACKEND_STARTING":     4003,
	"BACKEND_UNAVAILABLE":  4004,
	"BACKEND_INCOMPATIBLE": 4005,
	"BACKEND_MAINTENANCE":  4006,
	"BACKEND_BLOCKED":      4007,
	"BAD_GATEWAY":          4008,
	"BACKEND_BUSY":         4009,
}
