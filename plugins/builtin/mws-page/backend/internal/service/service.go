// Package service implements mws-page's controller-facing behavior: node discovery, persistent-session telemetry, and
// validated write operations. It is the domain layer behind httpapi.
package service

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"time"

	rci "mndw.local/rci"
	"mws-page/internal/activity"
	"mws-page/internal/config"
	"mws-page/internal/persistent"
	"mws-page/internal/telemetry"
)

type Service struct {
	telemetry *telemetry.Collector
	activity  *activity.Tracker
	source    Source
	clock     persistent.Clock
}

// Option adjusts a Service at construction.
type Option func(*Service)

// WithSource replaces the node source New would build from the environment.
func WithSource(source Source) Option {
	return func(s *Service) { s.source = source }
}

// WithClock replaces the wall clock.
func WithClock(now persistent.Clock) Option {
	return func(s *Service) { s.clock = now }
}

type Source interface {
	Run(context.Context)
	Snapshot() []persistent.Session
	Diagnostics() persistent.Diagnostics
}

type Writer interface {
	Source
	Send(context.Context, string, persistent.Request) (persistent.Response, error)
	HasTarget(string) bool
	RefreshPower(context.Context, string)
}

type telemetryRecorder interface {
	RecordTelemetryPhase(identity, phase string, status int, err error)
}

type OperationError struct {
	status  int
	code    string
	message string
	err     error
}

func (e *OperationError) Error() string { return e.message }
func (e *OperationError) Unwrap() error { return e.err }
func (e *OperationError) Status() int   { return e.status }
func (e *OperationError) Code() string  { return e.code }

func New(cfg config.Config, options ...Option) *Service {
	service := &Service{
		telemetry: telemetry.NewCollector(),
		clock:     persistent.WallClock,
	}

	for _, option := range options {
		option(service)
	}

	service.activity = activity.New(service.clock)

	if service.source == nil {
		if socketPath := os.Getenv("MNDW_RCI_SESSION_SOCKET"); socketPath != "" {
			service.source = persistent.New(persistent.Config{
				Path:          socketPath,
				PluginID:      os.Getenv("MNDW_PLUGIN_ID"),
				Pace:          service.activity,
				IOTimeout:     cfg.IOTimeout,
				TelemetryPoll: service.pollTelemetry,
			})
		}
	}

	return service
}

func (s *Service) Run(ctx context.Context) {
	if s.source != nil {
		s.source.Run(ctx)
	}
}

// DiagnosticsSnapshot returns local service state without credentials or token material.
func (s *Service) DiagnosticsSnapshot() map[string]any {
	return map[string]any{
		"lastRefreshAt":      s.lastTargetsAt(),
		"lastNodesRequestAt": s.activity.LastRequestAt(),
		"persistent":         s.sourceDiagnostics(),
		"persistentSessions": s.diagnosticsSessionsSnapshot(),
	}
}

func (s *Service) Nodes(_ context.Context) (any, error) {
	s.activity.Touch()

	targetCount := 0
	sessionCount := 0

	if s.source != nil {
		diagnostics := s.source.Diagnostics()
		targetCount = diagnostics.TargetCount
		sessionCount = diagnostics.SessionCount
	}

	return NodesResponse{
		LastRefreshAt: s.lastTargetsAt(),
		Available:     s.source != nil,
		TargetCount:   targetCount,
		SessionCount:  sessionCount,
		Sessions:      s.sessionsSnapshot(),
	}, nil
}

func (s *Service) pollTelemetry(ctx context.Context, target persistent.Target, requester persistent.Requester) error {
	phases := []string{"system", "cpuRrd", "memoryRrd"}
	queries := []rci.Query{
		rci.Q("show.system"),
		{Path: "show.system.rrd.cpu", Data: map[string]any{"detail": 0, "attribute": "avg"}},
		{Path: "show.system.rrd.memory", Data: map[string]any{"detail": 0, "attribute": "used"}},
	}
	var last persistent.Exchange

	client, err := rci.New(persistent.RCITransport(requester, &last))
	if err != nil {
		return err
	}

	responses, clientErr := client.ExecuteMany(ctx, queries...)

	for _, phase := range phases {
		s.recordTelemetryPhase(target.Identity, phase, last.Status, last.Err)
	}

	if clientErr != nil {
		return clientErr
	}

	for index, response := range responses {
		if response == nil {
			return fmt.Errorf("persistent %s telemetry response empty", phases[index])
		}
	}

	sample, err := telemetry.ParseSample(responses[0], responses[1], responses[2], s.clock().UTC())
	if err != nil {
		s.recordTelemetryPhase(target.Identity, "system", http.StatusOK, err)

		return err
	}

	sample.WifiUtil, sample.WifiUtilMinute = s.pollWifiUtilization(ctx, client)

	s.telemetry.Store(target.Identity, sample)

	return nil
}

// pollWifiUtilization fetches both channel-utilization detail levels for each
// radio in one batched request. It is best-effort: a device without a given
// radio (or an unsupported firmware) simply contributes no series, never
// failing the poll.
func (s *Service) pollWifiUtilization(ctx context.Context, client *rci.Client) ([]telemetry.WifiUtilSeries, []telemetry.WifiUtilSeries) {
	// The frontend keys the drawer's per-band Wi-Fi utilization on the interface name.
	wifiUtilInterfaces := persistent.RadioInterfaces()
	queries := make([]rci.Query, 0, len(wifiUtilInterfaces)*2)

	for _, detail := range []int{0, 1} {
		for _, name := range wifiUtilInterfaces {
			queries = append(queries, rci.Query{
				Path: "show.interface.channel-utilization.chart",
				Data: map[string]any{"name": name, "detail": detail},
			})
		}
	}

	responses, err := client.ExecuteMany(ctx, queries...)
	if err != nil {
		return nil, nil
	}

	seconds := make([]telemetry.WifiUtilSeries, 0, len(wifiUtilInterfaces))
	minutes := make([]telemetry.WifiUtilSeries, 0, len(wifiUtilInterfaces))

	for index, response := range responses {
		times, load, parseErr := telemetry.ParseWifiUtilization(response)

		if parseErr != nil || len(load) == 0 {
			continue
		}

		series := telemetry.WifiUtilSeries{Interface: wifiUtilInterfaces[index%len(wifiUtilInterfaces)], T: times, Load: load}

		if index < len(wifiUtilInterfaces) {
			seconds = append(seconds, series)
		} else {
			minutes = append(minutes, series)
		}
	}

	if len(seconds) == 0 {
		seconds = nil
	}

	if len(minutes) == 0 {
		minutes = nil
	}

	return seconds, minutes
}

func (s *Service) recordTelemetryPhase(identity, phase string, status int, err error) {
	recorder, ok := s.source.(telemetryRecorder)

	if !ok {
		return
	}

	recorder.RecordTelemetryPhase(identity, phase, status, err)
}

func (s *Service) lastTargetsAt() *time.Time {
	if s.source == nil {
		return nil
	}

	lastTargetsAt := s.source.Diagnostics().LastTargetsAt

	if lastTargetsAt.IsZero() {
		return nil
	}

	return &lastTargetsAt
}

func (s *Service) sessionsSnapshot() []Session {
	if s.source == nil {
		return []Session{}
	}

	sessions := s.source.Snapshot()
	result := make([]Session, 0, len(sessions))
	now := s.clock()

	for _, session := range sessions {
		item := Session{
			Mac:     session.Mac,
			Live:    session.Live,
			Power2G: session.Power2G,
			Power5G: session.Power5G,
		}

		if sessionData, ok := s.telemetry.Get(session.Identity, now); ok {
			item.Telemetry = &sessionData
		}

		result = append(result, item)
	}

	return result
}

func (s *Service) sourceDiagnostics() persistent.Diagnostics {
	if s.source == nil {
		return persistent.Diagnostics{}
	}

	return s.source.Diagnostics()
}

const diagnosticsMaxRRDTicks = 60

func (s *Service) diagnosticsSessionsSnapshot() []Session {
	sessions := s.sessionsSnapshot()

	for index := range sessions {
		if sessions[index].Telemetry == nil {
			continue
		}

		sessions[index].Telemetry.CPURRD.Data = newestRRDTicks(sessions[index].Telemetry.CPURRD.Data)
		sessions[index].Telemetry.MemoryRRD.Data = newestRRDTicks(sessions[index].Telemetry.MemoryRRD.Data)
	}

	return sessions
}

func newestRRDTicks(ticks []telemetry.RrdTick) []telemetry.RrdTick {
	if len(ticks) <= diagnosticsMaxRRDTicks {
		return ticks
	}

	result := make([]telemetry.RrdTick, diagnosticsMaxRRDTicks)

	copy(result, ticks[len(ticks)-diagnosticsMaxRRDTicks:])

	return result
}

func validNodeID(value string) bool {
	if value == "" || len(value) > 128 {
		return false
	}

	for _, char := range value {
		if (char < 'a' || char > 'z') && (char < 'A' || char > 'Z') && (char < '0' || char > '9') && char != ':' && char != '-' && char != '_' && char != '.' {
			return false
		}
	}

	return true
}
