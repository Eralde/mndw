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
}

// Session is one node as the page sees it.
type Session struct {
	Mac       string                `json:"mac"`
	Live      bool                  `json:"live"`
	Power2G   persistent.PowerState `json:"power2g"`
	Power5G   persistent.PowerState `json:"power5g"`
	Telemetry *telemetry.Sample     `json:"telemetry,omitempty"`
}
