package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/httpx"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/store"
)

const (
	maxRequestBytes      = 256 << 10
	maxSamples           = 1024
	maxEventLimit        = 1000
	maxResponseValue     = 200_000
	maxExactCounterValue = 1 << 53
	step1d               = int64(24 * 60 * 60 * 1000)
)

const (
	historyCodeBadRequest   = "bad_request"
	historyCodeNotPermitted = "not_permitted"
	historyCodeBusy         = "busy"
	historyCodeLimit        = "limit"
	historyCodeInternal     = "internal"
)

// queryErrorCode is the error code of a query that could not be turned into an answer.
func queryErrorCode(err error) string {
	if errors.Is(err, errRangeTooLarge) {
		return httpx.CodeHistoryRangeTooLarge
	}

	return httpx.CodeBadRequest
}

// errRangeTooLarge is a query that asks for more values than one answer holds.
var errRangeTooLarge = errors.New("query range is too large")

var historyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)

type Handler struct {
	service     *Service
	pluginID    string
	logger      *slog.Logger
	browserRead bool
}

func NewPluginHandler(service *Service, pluginID string, logger *slog.Logger) *Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Handler{service: service, pluginID: pluginID, logger: logger}
}

func (s *Service) RegisterBrowser(mux *http.ServeMux, logger *slog.Logger) {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	// Series have a level of their own, so a series may be called "status".
	mux.Handle("GET /api/mndw/history/{plugin}/status", NewBrowserHandler(s, logger, browserStatus))
	mux.Handle("GET /api/mndw/history/{plugin}/series/{series}/events", NewBrowserHandler(s, logger, browserEvents))
	mux.Handle("GET /api/mndw/history/{plugin}/series/{series}", NewBrowserHandler(s, logger, browserQuery))
}

type browserRoute int

const (
	browserStatus browserRoute = iota
	browserQuery
	browserEvents
)

func NewBrowserHandler(service *Service, logger *slog.Logger, route browserRoute) http.Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		pluginID := request.PathValue("plugin")

		if !validID(pluginID) {
			writeHistoryError(writer, logger, true, http.StatusBadRequest, httpx.CodeBadRequest, "invalid plugin ID")

			return
		}

		if !service.HasPlugin(pluginID) {
			writeHistoryError(writer, logger, true, http.StatusNotFound, httpx.CodeNotFound, "")

			return
		}

		handler := &Handler{service: service, pluginID: pluginID, logger: logger, browserRead: true}

		switch route {
		case browserStatus:
			handler.getStatus(writer, request)
		case browserQuery:
			handler.getQuery(writer, request, request.PathValue("series"), false)
		case browserEvents:
			handler.getQuery(writer, request, request.PathValue("series"), true)
		}
	})
}

func (h *Handler) RegisterSocket(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/samples", h.postSamples)
	mux.HandleFunc("POST /v1/events", h.postEvent)
	mux.HandleFunc("GET /v1/series/{series}", func(writer http.ResponseWriter, request *http.Request) {
		h.getQuery(writer, request, request.PathValue("series"), false)
	})
	mux.HandleFunc("GET /v1/series/{series}/events", func(writer http.ResponseWriter, request *http.Request) {
		h.getQuery(writer, request, request.PathValue("series"), true)
	})
	mux.HandleFunc("GET /v1/status", h.getStatus)
}

func (h *Handler) postSamples(writer http.ResponseWriter, request *http.Request) {
	if !h.service.CanWrite(h.pluginID) {
		writeHistoryDisabled(writer, h.logger)

		return
	}

	if !h.allowRequest(writer) {
		return
	}

	var body sampleRequest

	if !decodeBody(writer, request, &body, h) {
		return
	}

	if len(body.Samples) == 0 {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "sample request must contain at least one sample")

		return
	}

	if len(body.Samples) > maxSamples {
		h.writeError(writer, http.StatusRequestEntityTooLarge, httpx.CodeBodyTooLarge, "sample request is outside the size limit")

		return
	}

	if !h.validateSeries(body.Series, false) {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "series is not declared")

		return
	}

	series, _ := h.service.FindSeries(h.pluginID, body.Series)
	samples := make([]store.Sample, 0, len(body.Samples))

	for _, sample := range body.Samples {
		if sample.Key != "" && !historyKeyPattern.MatchString(sample.Key) {
			h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "key is invalid")

			return
		}

		if series.Kind == manifest.HistoryKindCounter {
			counters := make(map[string]uint64, len(sample.Values))
			maximum := new(big.Rat).SetInt64(maxExactCounterValue)

			for field, rawValue := range sample.Values {
				value, ok := new(big.Rat).SetString(string(rawValue))

				if !ok || !value.IsInt() || value.Sign() < 0 || value.Cmp(maximum) > 0 {
					h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "")

					return
				}

				counters[field] = value.Num().Uint64()
			}

			samples = append(samples, store.Sample{Key: sample.Key, Counters: counters})

			continue
		}

		values := make(map[string]float64, len(sample.Values))
		withValue := 0

		for field, rawValue := range sample.Values {
			// null is "no value" for this field (NaN in the store), e.g. a round trip time while the line is down.
			if string(rawValue) == "null" {
				values[field] = math.NaN()

				continue
			}

			value, err := strconv.ParseFloat(string(rawValue), 64)
			if err != nil {
				h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "")

				return
			}

			// The store keeps gauge values as 32 bit floats: a larger one would turn into infinity there.
			if math.Abs(value) > math.MaxFloat32 {
				h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "gauge value does not fit a 32 bit float")

				return
			}

			values[field] = value
			withValue++
		}

		if withValue == 0 && len(sample.Values) > 0 {
			h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "a sample needs a value for at least one field")

			return
		}

		samples = append(samples, store.Sample{Key: sample.Key, Values: values})
	}

	dataStore := h.service.Store()

	if dataStore == nil {
		h.writeNoStore(writer)

		return
	}

	_, err := dataStore.EnqueueSamples(request.Context(), h.pluginID, body.Series, samples)
	if err != nil {
		writeStoreError(writer, h.logger, err, h.browserRead)

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}

func (h *Handler) postEvent(writer http.ResponseWriter, request *http.Request) {
	if !h.service.CanWrite(h.pluginID) {
		writeHistoryDisabled(writer, h.logger)

		return
	}

	if !h.allowRequest(writer) {
		return
	}

	var body eventRequest

	if !decodeBody(writer, request, &body, h) {
		return
	}

	if !h.validateSeries(body.Series, true) {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "event series is not declared")

		return
	}

	series, _ := h.service.FindSeries(h.pluginID, body.Series)

	if !slices.Contains(series.Types, body.Type) || body.AgoMs < 0 || body.AgoMs > 600_000 ||
		(body.Key != "" && !historyKeyPattern.MatchString(body.Key)) || !h.service.HasActiveSeries(h.pluginID, body.Series) {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "event does not match its declaration")

		return
	}

	if !h.service.AllowEvent(h.pluginID, body.Series) {
		writeRateLimited(writer, h.logger)

		return
	}

	dataStore := h.service.Store()

	if dataStore == nil {
		h.writeNoStore(writer)

		return
	}

	err := dataStore.EnqueueEvents(request.Context(), h.pluginID, body.Series, []store.Event{{
		Type: body.Type, Key: body.Key, Value: body.Value, Ago: time.Duration(body.AgoMs) * time.Millisecond,
	}})
	if err != nil {
		writeStoreError(writer, h.logger, err, h.browserRead)

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}

func (h *Handler) getStatus(writer http.ResponseWriter, request *http.Request) {
	if !h.browserRead && !h.allowRequest(writer) {
		return
	}

	dataStore := h.service.Store()

	if dataStore == nil {
		h.writeNoStore(writer)

		return
	}

	status, err := dataStore.PluginStatus(request.Context(), h.pluginID)
	if err != nil {
		writeStoreError(writer, h.logger, err, h.browserRead)

		return
	}

	writer.Header().Set("Cache-Control", "no-store")
	writeJSONChecked(writer, h.logger, h.browserRead, statusResponse{
		Enabled:  h.service.CanWrite(h.pluginID),
		Anchored: status.Anchored,
		MainArea: mainAreaStatus{UsedBytes: status.UsedBytes, LimitBytes: status.LimitBytes},
		Dropped: DroppedCounts{
			Samples: status.Dropped.Samples,
			Keys:    status.Dropped.Keys,
			Events:  status.Dropped.Events,
		},
	})
}

func (h *Handler) getQuery(writer http.ResponseWriter, request *http.Request, seriesID string, events bool) {
	if !h.browserRead && !h.allowRequest(writer) {
		return
	}

	if !validID(seriesID) {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "invalid series ID")

		return
	}

	series, declared := h.service.FindSeries(h.pluginID, seriesID)

	if !declared {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "series is not declared")

		return
	}

	values, err := url.ParseQuery(request.URL.RawQuery)
	if err != nil {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "malformed query string")

		return
	}

	options, fromMs, toMs, step, parseErr := parseQuery(values, series, events, h.service.nowMs())

	if parseErr != nil {
		h.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, parseErr.Error())

		return
	}

	if !h.browserRead && !h.service.CanWrite(h.pluginID) {
		writeHistoryDisabled(writer, h.logger)

		return
	}

	dataStore := h.service.Store()

	if dataStore == nil {
		h.writeNoStore(writer)

		return
	}

	result, queryErr := dataStore.Query(request.Context(), h.pluginID, seriesID, options)

	if queryErr != nil {
		writeStoreError(writer, h.logger, queryErr, h.browserRead)

		return
	}

	writer.Header().Set("Cache-Control", "no-store")

	if events {
		writeJSONChecked(writer, h.logger, h.browserRead, eventQueryResponse{
			Series: seriesID, FromMs: fromMs, ToMs: toMs, Events: eventRecords(result.Events), Clock: clockResponse{Anchored: result.Anchored},
		})

		return
	}

	response, responseErr := formatQueryResponse(result, fromMs, toMs, step, options.Keys, series.Keyed)

	if responseErr != nil {
		h.writeError(writer, http.StatusBadRequest, queryErrorCode(responseErr), responseErr.Error())

		return
	}

	writeJSONChecked(writer, h.logger, h.browserRead, response)
}

func (h *Handler) validateSeries(seriesID string, event bool) bool {
	series, exists := h.service.FindSeries(h.pluginID, seriesID)

	if !exists || !h.service.HasActiveSeries(h.pluginID, seriesID) {
		return false
	}

	if event {
		return series.Kind == manifest.HistoryKindEvent
	}

	return series.Kind == manifest.HistoryKindGauge || series.Kind == manifest.HistoryKindCounter
}

func (h *Handler) allowRequest(writer http.ResponseWriter) bool {
	if h.service.AllowRequest(h.pluginID) {
		return true
	}

	writeRateLimited(writer, h.logger)

	return false
}

type sampleRequest struct {
	Series  string          `json:"series"`
	Samples []samplePayload `json:"samples"`
}

type samplePayload struct {
	Key    string                     `json:"key,omitempty"`
	Values map[string]json.RawMessage `json:"values,omitempty"`
}

type eventRequest struct {
	Series string   `json:"series"`
	Type   string   `json:"type"`
	AgoMs  int64    `json:"agoMs"`
	Key    string   `json:"key,omitempty"`
	Value  *float64 `json:"value,omitempty"`
}

type clockResponse struct {
	Anchored bool `json:"anchored"`
}

type mainAreaStatus struct {
	UsedBytes  int64 `json:"usedBytes"`
	LimitBytes int64 `json:"limitBytes"`
}

type statusResponse struct {
	Enabled  bool           `json:"enabled"`
	Anchored bool           `json:"anchored"`
	MainArea mainAreaStatus `json:"mainArea"`
	Dropped  DroppedCounts  `json:"dropped"`
}

type eventQueryResponse struct {
	Series string          `json:"series"`
	FromMs int64           `json:"fromMs"`
	ToMs   int64           `json:"toMs"`
	Events []eventResponse `json:"events"`
	Clock  clockResponse   `json:"clock"`
}

type eventResponse struct {
	TimeMs int64    `json:"timeMs"`
	Type   string   `json:"type"`
	Key    string   `json:"key,omitempty"`
	Value  *float64 `json:"value,omitempty"`
}

type queryResponse struct {
	Series string                                 `json:"series"`
	Kind   string                                 `json:"kind"`
	Step   string                                 `json:"step"`
	FromMs int64                                  `json:"fromMs"`
	ToMs   int64                                  `json:"toMs"`
	Fields []string                               `json:"fields"`
	Times  []int64                                `json:"times"`
	Keys   map[string]map[string]map[string][]any `json:"keys"`
	Clock  clockResponse                          `json:"clock"`
}

func decodeBody(writer http.ResponseWriter, request *http.Request, target any, handler *Handler) bool {
	request.Body = http.MaxBytesReader(writer, request.Body, maxRequestBytes)
	decoder := json.NewDecoder(request.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(target); err != nil {
		var maxBytesErr *http.MaxBytesError

		if errors.As(err, &maxBytesErr) {
			handler.writeError(writer, http.StatusRequestEntityTooLarge, httpx.CodeBodyTooLarge, "request body is too large")
		} else {
			handler.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "request body must be valid JSON")
		}

		return false
	}

	var extra any

	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		handler.writeError(writer, http.StatusBadRequest, httpx.CodeBadRequest, "request body must contain one JSON value")

		return false
	}

	return true
}

func parseQuery(values url.Values, series manifest.HistorySeries, events bool, nowMs int64) (store.QueryOptions, int64, int64, int64, error) {
	allowed := []string{"from", "to", "keys", "types", "limit"}

	if !events {
		allowed = []string{"from", "to", "keys", "fields", "step"}
	}

	for key := range values {
		if !slices.Contains(allowed, key) {
			return store.QueryOptions{}, 0, 0, 0, errors.New("query parameter is not supported")
		}
	}

	fromMs, err := singleInt64(values, "from")
	if err != nil {
		return store.QueryOptions{}, 0, 0, 0, errors.New("from must be one UTC millisecond value")
	}

	toMs, err := singleInt64(values, "to")
	if err != nil || fromMs >= toMs {
		return store.QueryOptions{}, 0, 0, 0, errors.New("to must be after from")
	}

	keys, err := listParameter(values, "keys")
	if err != nil {
		return store.QueryOptions{}, 0, 0, 0, errors.New("keys must be a comma-separated list")
	}

	for _, key := range keys {
		if key != "" && !historyKeyPattern.MatchString(key) {
			return store.QueryOptions{}, 0, 0, 0, errors.New("key is invalid")
		}

		if series.Kind != manifest.HistoryKindEvent && !series.Keyed && key != "" {
			return store.QueryOptions{}, 0, 0, 0, errors.New("unkeyed series does not accept keys")
		}
	}

	types, err := listParameter(values, "types")
	if err != nil {
		return store.QueryOptions{}, 0, 0, 0, errors.New("types must be a comma-separated list")
	}

	for _, eventType := range types {
		if !slices.Contains(series.Types, eventType) {
			return store.QueryOptions{}, 0, 0, 0, errors.New("event type is not declared")
		}
	}

	limit := maxEventLimit

	if raw, present := values["limit"]; present {
		if len(raw) != 1 {
			return store.QueryOptions{}, 0, 0, 0, errors.New("limit must appear once")
		}

		parsed, parseErr := strconv.Atoi(raw[0])

		if parseErr != nil || parsed < 1 || parsed > maxEventLimit {
			return store.QueryOptions{}, 0, 0, 0, errors.New("limit must be from 1 to 1000")
		}

		limit = parsed
	}

	stepMs := int64(0)

	if events {
		if series.Kind != "event" {
			return store.QueryOptions{}, 0, 0, 0, errors.New("events require an event series")
		}

		if _, present := values["step"]; present {
			return store.QueryOptions{}, 0, 0, 0, errors.New("event queries do not accept step")
		}
	} else {
		if series.Kind == "event" {
			return store.QueryOptions{}, 0, 0, 0, errors.New("event series require the events route")
		}

		requested, stepErr := singleOptional(values, "step")

		if stepErr != nil {
			return store.QueryOptions{}, 0, 0, 0, errors.New("step must appear once")
		}

		stepMs = formatStep(requested, series, fromMs, toMs, len(keys), nowMs)

		if stepMs == 0 {
			return store.QueryOptions{}, 0, 0, 0, errors.New("step must be 1m, 5m, 1h, 1d or auto")
		}
	}

	fields, err := listParameter(values, "fields")
	if err != nil {
		return store.QueryOptions{}, 0, 0, 0, errors.New("fields must be a comma-separated list")
	}

	if len(fields) > 0 {
		for _, field := range fields {
			if !seriesHasField(series, field) {
				return store.QueryOptions{}, 0, 0, 0, errors.New("field is not declared")
			}
		}
	}

	return store.QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: stepMs, Keys: keys, Fields: fields, EventTypes: types, EventLimit: limit}, fromMs, toMs, stepMs, nil
}

func formatQueryResponse(result store.QueryResult, fromMs, toMs, stepMs int64, selectedKeys []string, keyed bool) (queryResponse, error) {
	if stepMs <= 0 {
		return queryResponse{}, errors.New("query step is invalid")
	}

	span := toMs - fromMs
	bucketCount := span / stepMs

	if span%stepMs != 0 {
		bucketCount++
	}

	fieldCount := max(1, len(result.Fields))
	keyNames := slices.Clone(selectedKeys)
	keySet := make(map[string]struct{})

	for _, key := range keyNames {
		keySet[key] = struct{}{}
	}

	for _, row := range result.Rows {
		if _, exists := keySet[row.Key]; !exists {
			keySet[row.Key] = struct{}{}
			keyNames = append(keyNames, row.Key)
		}
	}

	if !keyed && len(keySet) == 0 {
		keyNames = []string{""}
	}

	if bucketCount > maxResponseValue || bucketCount*int64(max(1, len(keyNames)))*int64(fieldCount) > maxResponseValue {
		return queryResponse{}, errRangeTooLarge
	}

	start := fromMs - fromMs%stepMs
	times := make([]int64, 0, bucketCount)

	for at := start; at < toMs; at += stepMs {
		if at >= fromMs || at+stepMs > fromMs {
			times = append(times, at)
		}
	}

	if len(times) > maxResponseValue {
		return queryResponse{}, errRangeTooLarge
	}

	timeIndexes := make(map[int64]int, len(times))

	for index, at := range times {
		timeIndexes[at] = index
	}

	keys := make(map[string]map[string]map[string][]any, len(keyNames))

	for _, key := range keyNames {
		keys[key] = make(map[string]map[string][]any, len(result.Fields))

		for _, field := range result.Fields {
			values := make(map[string][]any)

			if result.Kind == "gauge" {
				for _, name := range []string{"avg", "min", "max", "last", "count"} {
					values[name] = nullValues(len(times))
				}
			} else {
				values["sum"] = nullValues(len(times))
				values["count"] = nullValues(len(times))
				values["reset"] = nullValues(len(times))
			}

			keys[key][field] = values
		}
	}

	for _, row := range result.Rows {
		index, exists := timeIndexes[row.TimeMs]

		if !exists {
			continue
		}

		for fieldIndex, field := range result.Fields {
			if result.Kind == "gauge" {
				if fieldIndex >= len(row.Gauge) {
					continue
				}

				value := row.Gauge[fieldIndex]
				keys[row.Key][field]["avg"][index] = finiteOrNil(value.Average)

				if value.Count > 0 {
					keys[row.Key][field]["min"][index] = finiteOrNil(value.Minimum)
					keys[row.Key][field]["max"][index] = finiteOrNil(value.Maximum)
					keys[row.Key][field]["last"][index] = finiteOrNil(value.Last)
				}

				keys[row.Key][field]["count"][index] = value.Count

				continue
			}

			if fieldIndex < len(row.CounterSums) {
				keys[row.Key][field]["sum"][index] = row.CounterSums[fieldIndex]
				keys[row.Key][field]["count"][index] = row.Count
				keys[row.Key][field]["reset"][index] = row.Reset
			}
		}
	}

	return queryResponse{
		Series: result.SeriesID, Kind: result.Kind, Step: stepName(stepMs), FromMs: fromMs, ToMs: toMs,
		Fields: result.Fields, Times: times, Keys: keys, Clock: clockResponse{Anchored: result.Anchored},
	}, nil
}

// finiteOrNil keeps a number JSON cannot hold (NaN, infinity) out of an answer: it becomes null, an empty value.
func finiteOrNil(value float64) any {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return nil
	}

	return value
}

// writeJSONChecked encodes the answer before anything is sent, so a body that cannot be encoded is a 500 and never a
// 200 with an empty body.
func writeJSONChecked(writer http.ResponseWriter, logger *slog.Logger, browserRead bool, body any) {
	encoded, err := json.Marshal(body)

	if err != nil {
		logger.Error("history answer could not be encoded", "error", err)

		writeHistoryError(writer, logger, browserRead, http.StatusInternalServerError, httpx.CodeInternal, "history answer could not be encoded")

		return
	}

	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(http.StatusOK)

	if _, err := writer.Write(append(encoded, '\n')); err != nil {
		logger.Error("failed to write history answer", "error", err)
	}
}

func nullValues(length int) []any {
	values := make([]any, length)

	for index := range values {
		values[index] = nil
	}

	return values
}

func stepName(stepMs int64) string {
	switch stepMs {
	case agg.Step1m:
		return "1m"
	case agg.Step5m:
		return "5m"
	case agg.Step1h:
		return "1h"
	case step1d:
		return "1d"
	default:
		return strconv.FormatInt(stepMs, 10) + "ms"
	}
}

func singleInt64(values url.Values, key string) (int64, error) {
	value, err := singleOptional(values, key)
	if err != nil || value == "" {
		return 0, fmt.Errorf("%s is required", key)
	}

	return strconv.ParseInt(value, 10, 64)
}

func singleOptional(values url.Values, key string) (string, error) {
	items, exists := values[key]

	if !exists {
		return "", nil
	}

	if len(items) != 1 {
		return "", errors.New("parameter must appear once")
	}

	return items[0], nil
}

func listParameter(values url.Values, key string) ([]string, error) {
	items, exists := values[key]

	if !exists {
		return nil, nil
	}

	if len(items) != 1 {
		return nil, errors.New("parameter must appear once")
	}

	if items[0] == "" {
		return []string{}, nil
	}

	result := strings.Split(items[0], ",")
	seen := make(map[string]struct{}, len(result))

	for _, item := range result {
		if item == "" {
			return nil, errors.New("empty filter")
		}

		if _, duplicate := seen[item]; duplicate {
			return nil, errors.New("duplicate filter")
		}

		seen[item] = struct{}{}
	}

	return result, nil
}

func seriesHasField(series manifest.HistorySeries, name string) bool {
	for _, field := range series.Fields {
		if field.Name == name {
			return true
		}
	}

	return false
}

func writeUnavailable(writer http.ResponseWriter, logger *slog.Logger, browserRead bool) {
	writeUnavailableMessage(writer, logger, browserRead, "history is unavailable")
}

// writeNoStore answers a call that finds no store: the reason when the service knows that none will open.
func (h *Handler) writeNoStore(writer http.ResponseWriter) {
	message := h.service.noStoreMessage()

	if message == "" {
		message = "history is unavailable"
	}

	writeUnavailableMessage(writer, h.logger, h.browserRead, message)
}

func writeUnavailableMessage(writer http.ResponseWriter, logger *slog.Logger, browserRead bool, message string) {
	writeHistoryError(writer, logger, browserRead, http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, message)
}

func writeHistoryDisabled(writer http.ResponseWriter, logger *slog.Logger) {
	writeHistoryError(writer, logger, false, http.StatusServiceUnavailable, historyCodeNotPermitted, "history is disabled")
}

func writeRateLimited(writer http.ResponseWriter, logger *slog.Logger) {
	writer.Header().Set("Retry-After", "1")
	writeHistoryError(writer, logger, false, http.StatusTooManyRequests, httpx.CodeTooManyRequests, "history request rate exceeded")
}

func writeStoreError(writer http.ResponseWriter, logger *slog.Logger, err error, browserRead bool) {
	switch {
	case errors.Is(err, store.ErrUnknownSeries), errors.Is(err, store.ErrInvalidSample), errors.Is(err, store.ErrInvalidEvent), errors.Is(err, store.ErrInvalidRange):
		writeHistoryError(writer, logger, browserRead, http.StatusBadRequest, httpx.CodeBadRequest, "history request does not match the declaration")
	case errors.Is(err, store.ErrRangeTooLarge):
		writeHistoryError(writer, logger, browserRead, http.StatusBadRequest, httpx.CodeHistoryRangeTooLarge, "history query range is too large")
	case errors.Is(err, store.ErrFull):
		writeHistoryError(writer, logger, browserRead, http.StatusInsufficientStorage, httpx.CodeStorageFull, "history storage is full")
	case errors.Is(err, store.ErrUnavailable), errors.Is(err, store.ErrClosed):
		writeUnavailable(writer, logger, browserRead)
	default:
		writeHistoryError(writer, logger, browserRead, http.StatusInternalServerError, httpx.CodeInternal, "history request failed")
	}
}

func (h *Handler) writeError(writer http.ResponseWriter, status int, code, message string) {
	writeHistoryError(writer, h.logger, h.browserRead, status, code, message)
}

func writeHistoryError(writer http.ResponseWriter, logger *slog.Logger, browserRead bool, status int, code, message string) {
	if logger == nil {
		logger = slog.Default()
	}

	httpx.WriteError(writer, logger, httpx.NewError(status, historyResponseCode(browserRead, code), message))
}

func historyResponseCode(browserRead bool, code string) string {
	if browserRead {
		return code
	}

	switch code {
	case httpx.CodeBadRequest:
		return historyCodeBadRequest
	case httpx.CodeBackendUnavailable, httpx.CodeTooManyRequests:
		return historyCodeBusy
	case httpx.CodeBodyTooLarge, httpx.CodeHistoryRangeTooLarge, httpx.CodeStorageFull:
		return historyCodeLimit
	case httpx.CodeInternal:
		return historyCodeInternal
	case historyCodeBadRequest, historyCodeNotPermitted, historyCodeBusy, historyCodeLimit, historyCodeInternal:
		return code
	default:
		return historyCodeInternal
	}
}

func parseStepValue(value string) int64 {
	switch value {
	case "1m":
		return agg.Step1m
	case "5m":
		return agg.Step5m
	case "1h":
		return agg.Step1h
	case "1d":
		return step1d
	default:
		return 0
	}
}

// retentionSlack is added to how long rows count as kept when auto picks a step: a page that asks for "the last 2
// days" sends from = its own now - 2 days, and the request arrives later than that.
const retentionSlack = 10 * time.Minute

// formatStep resolves the step of a query. For an explicit step it only parses it. For auto it picks the finest step,
// from the series' own, whose answer stays within the limit of values and whose rows are kept long enough to reach
// back to fromMs from now (plus retentionSlack). Now is the later of nowMs and toMs, so a device clock that is not
// set (1970) does not make every range look kept. When no step reaches that far, it picks the one kept longest that
// still fits.
func formatStep(value string, series manifest.HistorySeries, fromMs, toMs int64, keys int, nowMs int64) int64 {
	if value != "" && value != "auto" {
		return parseStepValue(value)
	}

	base := agg.Step5m

	if series.Step == "1m" {
		base = agg.Step1m
	}

	if keys <= 0 {
		keys = 1

		if series.Keyed {
			keys = series.MaxKeys

			if keys == 0 {
				keys = 64
			}
		}
	}

	fieldCount := max(1, len(series.Fields))
	nowMs = max(nowMs, toMs)
	fits := func(step int64) bool {
		buckets := (toMs - fromMs + step - 1) / step

		return buckets*int64(keys*fieldCount) <= maxResponseValue
	}
	retention := func(step int64) int64 {
		tier, _ := agg.TierForStep(step)
		info, _ := agg.TierInfo(tier)

		return info.RetentionMs
	}
	candidates := make([]int64, 0, 4)

	for _, step := range []int64{base, agg.Step5m, agg.Step1h, step1d} {
		if step >= base && !slices.Contains(candidates, step) {
			candidates = append(candidates, step)
		}
	}

	for _, step := range candidates {
		if fits(step) && nowMs-fromMs <= retention(step)+retentionSlack.Milliseconds() {
			return step
		}
	}

	longest := int64(0)

	for _, step := range candidates {
		if fits(step) && (longest == 0 || retention(step) > retention(longest)) {
			longest = step
		}
	}

	if longest != 0 {
		return longest
	}

	return step1d
}

func eventRecords(records []store.EventRecord) []eventResponse {
	result := make([]eventResponse, len(records))

	for index, record := range records {
		result[index] = eventResponse{TimeMs: record.TimeMs, Type: record.Type, Key: record.Key, Value: record.Value}
	}

	return result
}
