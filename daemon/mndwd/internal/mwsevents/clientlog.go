package mwsevents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/rcisession/proxy"
)

const (
	ClientLogStartMaxLines = 100
	ClientLogFailureLimit  = 3
	clientLogTimeout       = 10 * time.Second
)

const (
	ClientLogHealthy = "healthy"
	ClientLogFailed  = "failed"
)

type ClientLogConfig struct {
	Do         events.DoFunc
	Publisher  events.Publisher
	Normalizer *events.Normalizer
	APMap      *APMap
	Location   *time.Location
	Logger     *slog.Logger
	Now        func() time.Time
	OnHealth   func(string, time.Time)
}

type rawClientLogRecord struct {
	Timestamp string          `json:"timestamp"`
	MAC       string          `json:"mac"`
	AP        string          `json:"ap"`
	Left      json.RawMessage `json:"left"`
	Band      json.RawMessage `json:"band"`
}

type clientLogSource struct {
	cfg        ClientLogConfig
	failed     int
	health     string
	recoveryAt time.Time
	// rawByID and last hold the last read's answer; E4 parses and extracts it in the same poll goroutine.
	rawByID map[int]rawClientLogRecord
	last    map[string]events.RawLogRecord
	unknown map[string]struct{}
}

type clientSide struct {
	ap   string
	band *string
}

func RunClientLog(ctx context.Context, cfg ClientLogConfig) {
	source := &clientLogSource{cfg: cfg, rawByID: make(map[int]rawClientLogRecord), unknown: make(map[string]struct{})}
	parser := events.NewLogParser(cfg.Normalizer, cfg.Location, []events.Extractor{source.extract}, cfg.Logger)
	poller := events.NewLogPoller(events.LogPollerConfig{
		Source: source, Parser: parser, Publisher: cfg.Publisher, Logger: cfg.Logger,
		ReaderOptions: events.LogReaderOptions{
			SilentReset: true, BackfillLimit: ClientLogStartMaxLines, RequestTimeout: clientLogTimeout,
		},
	})

	poller.Run(ctx)
}

func (s *clientLogSource) Start(ctx context.Context) (map[string]events.RawLogRecord, error) {
	return s.read(ctx, http.MethodPost, []byte(fmt.Sprintf(`{"max-lines":%d}`, ClientLogStartMaxLines)))
}

func (s *clientLogSource) Next(ctx context.Context) (map[string]events.RawLogRecord, error) {
	return s.read(ctx, http.MethodGet, nil)
}

func (s *clientLogSource) Tail(context.Context) (map[string]events.RawLogRecord, error) {
	// The gap starts at the POST window this process just returned; another GET only reaches newer records.
	return s.last, nil
}

func (s *clientLogSource) Stop(ctx context.Context) error {
	_, err := s.read(ctx, http.MethodDelete, nil)

	return err
}

func (s *clientLogSource) read(ctx context.Context, method string, body []byte) (map[string]events.RawLogRecord, error) {
	if s.cfg.Do == nil {
		return nil, errors.New("MWS log request unavailable")
	}

	response, err := s.cfg.Do(ctx, proxy.Request{
		Target: "controller", Method: method, Path: "rci/show/mws/log", Body: body, AllowWrite: method != http.MethodGet,
	})
	if err == nil && response.Status == http.StatusNotFound {
		err = events.ErrLogProcessGone
	}

	if err == nil && (response.Status < http.StatusOK || response.Status >= http.StatusMultipleChoices) {
		err = fmt.Errorf("MWS log request failed with status %d", response.Status)
	}

	if err != nil {
		if method != http.MethodDelete && (!errors.Is(err, events.ErrLogProcessGone) || method == http.MethodPost) {
			s.readFailed(s.cfg.Now())
		}

		return nil, err
	}

	if method == http.MethodDelete {
		return nil, nil
	}

	raw, err := decodeClientLogRecords(response.Body)
	if err != nil {
		s.readFailed(s.cfg.Now())

		return nil, err
	}

	s.readSucceeded(s.cfg.Now())

	s.rawByID = make(map[int]rawClientLogRecord, len(raw))
	converted := make(map[string]events.RawLogRecord, len(raw))

	for id, record := range raw {
		numericID, parseErr := strconv.Atoi(id)

		if parseErr != nil || numericID < 0 {
			continue
		}

		s.rawByID[numericID] = record
		converted[id] = events.RawLogRecord{
			Timestamp: record.Timestamp,
			Ident:     "mws-client",
			Message: events.RawLogMessage{Message: strings.Join(
				[]string{record.Timestamp, record.MAC, record.AP, string(record.Left), string(record.Band)}, "\x00",
			)},
		}
	}

	s.last = converted

	return converted, nil
}

func decodeClientLogRecords(body []byte) (map[string]rawClientLogRecord, error) {
	var frame struct {
		Log map[string]rawClientLogRecord `json:"log"`
	}

	if err := json.Unmarshal(body, &frame); err != nil && len(body) > 0 {
		return nil, fmt.Errorf("decode MWS log response: %w", err)
	}

	return frame.Log, nil
}

func (s *clientLogSource) readFailed(at time.Time) {
	s.failed++

	if s.failed == ClientLogFailureLimit && s.health != ClientLogFailed {
		s.health = ClientLogFailed

		s.reportHealth(ClientLogFailed, at)
	}
}

func (s *clientLogSource) readSucceeded(at time.Time) {
	s.failed = 0

	if s.health == ClientLogFailed {
		s.recoveryAt = at
	}

	if s.health != ClientLogHealthy {
		s.health = ClientLogHealthy

		s.reportHealth(ClientLogHealthy, at)
	}
}

func (s *clientLogSource) reportHealth(status string, at time.Time) {
	if s.cfg.OnHealth != nil {
		s.cfg.OnHealth(status, at)
	}
}

func (s *clientLogSource) extract(record events.ParsedLogRecord) *events.ExtractedEvent {
	if !s.recoveryAt.IsZero() && record.Timestamp.Before(s.recoveryAt) {
		return nil
	}

	raw, ok := s.rawByID[record.ID]

	if !ok {
		return nil
	}

	mac, err := net.ParseMAC(strings.TrimSpace(raw.MAC))
	if err != nil || len(mac) != 6 {
		return nil
	}

	left, hasLeft := parseClientSide(raw.Left, raw.Band)
	next := clientSide{ap: strings.TrimSpace(raw.AP), band: clientBand(raw.Band)}
	hasNext := next.ap != ""

	return s.event(strings.ToLower(mac.String()), left, hasLeft, next, hasNext)
}

func parseClientSide(raw json.RawMessage, fallbackBand json.RawMessage) (clientSide, bool) {
	var value string

	if json.Unmarshal(raw, &value) == nil {
		return clientSide{ap: strings.TrimSpace(value), band: clientBand(fallbackBand)}, strings.TrimSpace(value) != ""
	}

	var object struct {
		AP   string          `json:"ap"`
		Band json.RawMessage `json:"band"`
	}

	if json.Unmarshal(raw, &object) != nil || strings.TrimSpace(object.AP) == "" {
		return clientSide{}, false
	}

	band := clientBand(object.Band)

	if band == nil {
		band = clientBand(fallbackBand)
	}

	return clientSide{ap: strings.TrimSpace(object.AP), band: band}, true
}

func (s *clientLogSource) event(mac string, left clientSide, hasLeft bool, next clientSide, hasNext bool) *events.ExtractedEvent {
	var old, current APLocation
	oldOK, nextOK := !hasLeft, !hasNext

	if hasLeft {
		old, oldOK = s.cfg.APMap.Resolve(left.ap)
	}

	if hasNext {
		current, nextOK = s.cfg.APMap.Resolve(next.ap)
	}

	if hasLeft && !oldOK {
		s.noteUnknown(left.ap)
	}

	if hasNext && !nextOK {
		s.noteUnknown(next.ap)
	}

	switch {
	case hasNext && nextOK && (!hasLeft || !oldOK):
		return joinEvent(mac, current, next.band)
	case hasLeft && oldOK && (!hasNext || !nextOK):
		return leaveEvent(mac, old, left.band)
	case hasLeft && hasNext && oldOK && nextOK && (!same(old.Node, current.Node) || !same(left.band, next.band)):
		return moveEvent(mac, old, left.band, current, next.band)
	}

	return nil
}

func (s *clientLogSource) noteUnknown(ap string) {
	ap = normalizeAP(ap)

	if _, noted := s.unknown[ap]; !noted {
		s.unknown[ap] = struct{}{}

		s.cfg.Logger.Debug("MWS client access point is unknown", "ap", ap)
	}
}

func joinEvent(mac string, location APLocation, band *string) *events.ExtractedEvent {
	return &events.ExtractedEvent{Topic: contractEvents.TopicWifiClientJoin, Payload: contractEvents.WifiClientJoinPayload{
		MAC: mac, Iface: location.Iface, Band: band, Node: location.Node, NodeName: location.NodeName,
	}}
}

func leaveEvent(mac string, location APLocation, band *string) *events.ExtractedEvent {
	return &events.ExtractedEvent{Topic: contractEvents.TopicWifiClientLeave, Payload: contractEvents.WifiClientLeavePayload{
		MAC: mac, Iface: location.Iface, Band: band, Node: location.Node, NodeName: location.NodeName,
	}}
}

func moveEvent(mac string, old APLocation, oldBand *string, next APLocation, nextBand *string) *events.ExtractedEvent {
	return &events.ExtractedEvent{Topic: contractEvents.TopicWifiClientMove, Payload: contractEvents.WifiClientMovePayload{
		MAC: mac, Iface: next.Iface, Band: nextBand, Node: next.Node, NodeName: next.NodeName,
		FromIface: old.Iface, FromBand: oldBand, FromNode: old.Node, FromNodeName: old.NodeName,
	}}
}

func clientBand(raw json.RawMessage) *string {
	var value int

	if json.Unmarshal(raw, &value) != nil {
		return nil
	}

	if value == 0 {
		return stringPointer("2.4GHz")
	}

	if value == 1 {
		return stringPointer("5GHz")
	}

	return nil
}

func same(left, right *string) bool {
	return left == nil && right == nil || left != nil && right != nil && *left == *right
}
