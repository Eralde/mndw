package telemetry

import (
	"encoding/json"
	"time"
)

type RrdTick struct {
	T json.RawMessage `json:"t"`
	V float64         `json:"v"`
}

type RrdResponse struct {
	Data []RrdTick `json:"data"`
}

type System struct {
	Uptime   json.RawMessage `json:"uptime,omitempty"`
	CPULoad  float64         `json:"cpuload"`
	MemTotal uint64          `json:"memtotal"`
	Memory   string          `json:"memory"`
}

// WifiUtilSeries carries the channel-utilization load history for one radio
// interface. Load values are percentages (0..100) ordered oldest-to-newest; T
// holds each sample's relative timestamp (device seconds) in the same order.
type WifiUtilSeries struct {
	Interface string    `json:"interface"`
	T         []float64 `json:"t"`
	Load      []float64 `json:"load"`
}

type Sample struct {
	SampledAt      time.Time        `json:"sampledAt"`
	System         System           `json:"system"`
	CPURRD         RrdResponse      `json:"cpuRrd"`
	MemoryRRD      RrdResponse      `json:"memoryRrd"`
	WifiUtil       []WifiUtilSeries `json:"wifiUtil,omitempty"`
	WifiUtilMinute []WifiUtilSeries `json:"wifiUtilMinute,omitempty"`
}
