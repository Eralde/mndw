// Package service implements mws-page's controller-facing behavior: node discovery, persistent-session telemetry, and
// validated write operations. It is the domain layer behind httpapi.
package service

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	rci "mndw.local/rci"
	"mws-page/internal/activity"
	"mws-page/internal/config"
	"mws-page/internal/parenthistory"
	"mws-page/internal/persistent"
	"mws-page/internal/telemetry"
)

type Service struct {
	telemetry *telemetry.Collector
	activity  *activity.Tracker
	source    Source
	clock     persistent.Clock
	history   *parenthistory.History
	rebootMu  sync.Mutex
	rebooting map[string]struct{}
	rebootAt  map[string]time.Time

	historyNudge   chan struct{}
	historyTimings historyTimings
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

// WithHistory replaces the history recorder used by New.
func WithHistory(history *parenthistory.History) Option {
	return func(s *Service) { s.history = history }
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
		telemetry:      telemetry.NewCollector(),
		clock:          persistent.WallClock,
		historyNudge:   make(chan struct{}, 1),
		historyTimings: defaultHistoryTimings,
	}

	for _, option := range options {
		option(service)
	}

	if service.history == nil {
		history, err := parenthistory.Open(os.Getenv("MNDW_PLUGIN_DATA_DIR"))
		if err != nil {
			_, _ = fmt.Fprintf(os.Stderr, "parent history: %v\n", err)
		}

		if history == nil {
			history = parenthistory.New()
		}

		service.history = history
	}

	service.activity = activity.New(service.clock)

	if service.source == nil {
		if socketPath := os.Getenv("MNDW_RCI_SESSION_SOCKET"); socketPath != "" {
			service.source = persistent.New(service.persistentConfig(socketPath, cfg))
		}
	}

	return service
}

// persistentConfig is the config of the session client: the pace, the telemetry poll and the hook that makes the
// history read soon after an event of the mesh.
func (s *Service) persistentConfig(socketPath string, cfg config.Config) persistent.Config {
	return persistent.Config{
		Path:          socketPath,
		PluginID:      os.Getenv("MNDW_PLUGIN_ID"),
		Pace:          s.activity,
		IOTimeout:     cfg.IOTimeout,
		TelemetryPoll: s.pollTelemetry,
		OnMeshEvent:   s.nudgeHistory,
	}
}

func (s *Service) Run(ctx context.Context) {
	serviceContext, cancelService := context.WithCancel(ctx)
	pollDone := make(chan struct{})

	if s.source != nil {
		go func() {
			defer close(pollDone)

			s.pollHistoryLoop(serviceContext)
		}()
	} else {
		close(pollDone)
	}

	flushContext, cancelFlush := context.WithCancel(ctx)
	flushDone := make(chan struct{})

	go func() {
		defer close(flushDone)

		runHistoryFlushLoop(flushContext, time.Minute, 5*time.Minute, func() error {
			_, err := s.history.FlushIfDue(s.clock().UTC())

			return err
		}, func(err error) {
			_, _ = fmt.Fprintf(os.Stderr, "parent history flush: %v\n", err)
		})
	}()

	if s.source != nil {
		s.source.Run(serviceContext)
	}

	cancelService()

	// An in-flight dispatcher read uses a cancellation-independent context; its response checks serviceContext before Observe.
	select {
	case <-pollDone:
	case <-time.After(100 * time.Millisecond):
	}

	cancelFlush()
	<-flushDone

	if err := s.history.Flush(s.clock().UTC()); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "parent history flush: %v\n", err)
	}
}

func runHistoryFlushLoop(ctx context.Context, interval, retry time.Duration, flush func() error, report func(error)) {
	wait := interval
	failureReported := false

	for {
		timer := time.NewTimer(wait)

		select {
		case <-ctx.Done():
			timer.Stop()

			return
		case <-timer.C:
		}

		if err := flush(); err != nil {
			if !failureReported {
				report(err)

				failureReported = true
			}

			wait = retry

			continue
		}

		failureReported = false
		wait = interval
	}
}

// FlushHistory persists pending history during service shutdown.
func (s *Service) FlushHistory() error {
	return s.history.Flush(s.clock().UTC())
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
	reboots := []Reboot{}

	if s.source != nil {
		diagnostics := s.source.Diagnostics()
		targetCount = diagnostics.TargetCount
		sessionCount = diagnostics.SessionCount
		reboots = s.recentReboots(diagnostics.Targets, s.clock())
	}

	return NodesResponse{
		LastRefreshAt: s.lastTargetsAt(),
		Available:     s.source != nil,
		TargetCount:   targetCount,
		SessionCount:  sessionCount,
		Sessions:      s.sessionsSnapshot(),
		Reboots:       reboots,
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

// newestRRDTicks keeps the diagnosticsMaxRRDTicks ticks with the latest time, in the order they came. The device lists
// the newest tick first, so a tail cut would keep the oldest.
func newestRRDTicks(ticks []telemetry.RrdTick) []telemetry.RrdTick {
	if len(ticks) <= diagnosticsMaxRRDTicks {
		return ticks
	}

	times := make([]float64, len(ticks))

	for index, tick := range ticks {
		times[index] = tickTime(tick)
	}

	sorted := append([]float64(nil), times...)

	sort.Float64s(sorted)

	oldestKept := sorted[len(sorted)-diagnosticsMaxRRDTicks]
	result := make([]telemetry.RrdTick, 0, diagnosticsMaxRRDTicks)

	for index, tick := range ticks {
		if times[index] >= oldestKept && len(result) < diagnosticsMaxRRDTicks {
			result = append(result, tick)
		}
	}

	return result
}

// tickTime reads the tick's time, a JSON number or a numeric string. A tick without a readable time counts as the
// oldest.
func tickTime(tick telemetry.RrdTick) float64 {
	value, err := strconv.ParseFloat(strings.Trim(string(tick.T), `"`), 64)

	if err != nil || math.IsNaN(value) {
		return math.Inf(-1)
	}

	return value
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
