package service

import (
	"time"

	"mws-page/internal/persistent"
	"mws-page/internal/telemetry"
)

// NodesResponse is the /nodes body. The JSON names keep their persistent prefix:
// the frontend reads them.
type NodesResponse struct {
	LastRefreshAt *time.Time `json:"lastRefreshAt"`
	Available     bool       `json:"persistentAvailable"`
	TargetCount   int        `json:"persistentTargetCount"`
	SessionCount  int        `json:"persistentSessionCount"`
	Sessions      []Session  `json:"persistentSessions"`
	// Reboots lists the extenders whose reboot was accepted less than rebootStateWindow ago. It does not depend on
	// the sessions: an extender that reboots usually loses its session entry, and the page still has to show it,
	// also after a reload or in another browser.
	Reboots []Reboot `json:"reboots"`
}

// Reboot is one accepted reboot, by the extender's MAC.
type Reboot struct {
	Mac        string    `json:"mac"`
	AcceptedAt time.Time `json:"acceptedAt"`
	// AgeMs is how long ago the reboot was accepted, by mwsd's own clock. The page uses it and not AcceptedAt,
	// because the device's clock and the browser's clock may differ.
	AgeMs int64 `json:"ageMs"`
}

// Session is one node as the page sees it.
type Session struct {
	Mac       string                `json:"mac"`
	Live      bool                  `json:"live"`
	Power2G   persistent.PowerState `json:"power2g"`
	Power5G   persistent.PowerState `json:"power5g"`
	Telemetry *telemetry.Sample     `json:"telemetry,omitempty"`
}
