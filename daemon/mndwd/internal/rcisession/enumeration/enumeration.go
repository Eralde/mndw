// Package enumeration lists the controller's mesh members, caching the result
// for a short TTL so a burst of session operations costs one upstream call.
package enumeration

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	rci "mndw.local/rci"
	"mndwd/internal/mwsmembers"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/status"
)

const DefaultCacheTTL = 30 * time.Second

// ErrTargetUnreachable is the shared sentinel the socket maps to target-unreachable.
var ErrTargetUnreachable = proxy.ErrTargetUnreachable

type Member struct {
	Identity             string
	Name                 string
	Firmware             string
	IP                   string
	FQDN                 string
	MAC                  string
	Parent               string
	LinkType             string
	HasBackhaul          bool
	SystemUptime         float64
	HasSystemUptime      bool
	FQDNCertificateValid bool
	AuthTokenCapable     bool
}

type Source interface {
	Enumerate(context.Context) ([]Member, error)
}

type ControllerSnapshot struct {
	Active  bool
	BaseURL string
	Token   string
	Epoch   uint64
}

type ControllerHTTPError struct {
	Status int
	Epoch  uint64
}

func (e ControllerHTTPError) Error() string { return "controller request unauthorized" }

var ErrStaleResult = errors.New("stale controller result")

type CacheStatus struct {
	Stale           bool
	LastError       status.Category
	LastErrorAt     *time.Time
	LastGoodMembers []Member
}

type ListResult struct {
	Members []Member
	Skipped int
	Fresh   bool
}

type DetailedSource interface {
	EnumerateWithSkipped(context.Context) ([]Member, int, error)
}

type Cache struct {
	mu          sync.Mutex
	refresh     chan struct{}
	source      Source
	ttl         time.Duration
	now         func() time.Time
	members     []Member
	skipped     int
	fetched     time.Time
	valid       bool
	generation  uint64
	stale       bool
	lastError   status.Category
	lastErrorAt *time.Time
}

func NewCache(source Source, ttl time.Duration, now func() time.Time) *Cache {
	if ttl <= 0 {
		ttl = DefaultCacheTTL
	}

	if now == nil {
		now = time.Now
	}

	return &Cache{source: source, ttl: ttl, now: now, refresh: make(chan struct{}, 1)}
}

func (c *Cache) List(ctx context.Context) ([]Member, error) {
	result, err := c.ListWithDetails(ctx)

	return result.Members, err
}

func (c *Cache) ListWithDetails(ctx context.Context) (ListResult, error) {
	c.mu.Lock()

	result, fresh := c.freshResult()

	c.mu.Unlock()

	if fresh {
		return result, nil
	}

	if err := ctx.Err(); err != nil {
		return ListResult{}, err
	}

	select {
	case c.refresh <- struct{}{}:
	case <-ctx.Done():
		return ListResult{}, ctx.Err()
	}

	defer func() { <-c.refresh }()

	if err := ctx.Err(); err != nil {
		return ListResult{}, err
	}

	c.mu.Lock()

	result, fresh = c.freshResult()
	generation := c.generation
	source := c.source

	c.mu.Unlock()

	if fresh {
		return result, nil
	}

	if source == nil {
		c.mu.Lock()

		if c.generation == generation {
			now := c.now()
			c.stale = true
			c.lastError = status.ControllerUnavailable
			c.lastErrorAt = &now
		}

		c.mu.Unlock()

		return ListResult{Fresh: true}, fmt.Errorf("%w: enumeration source unavailable", ErrTargetUnreachable)
	}

	var members []Member
	var skipped int
	var err error

	if detailed, ok := source.(DetailedSource); ok {
		members, skipped, err = detailed.EnumerateWithSkipped(ctx)
	} else {
		members, err = source.Enumerate(ctx)
	}

	if err != nil {
		if !errors.Is(err, ErrStaleResult) {
			c.mu.Lock()

			if c.generation == generation {
				now := c.now()
				c.stale = true
				c.lastError = categorize(err)
				c.lastErrorAt = &now
			}

			c.mu.Unlock()
		}

		var controllerError ControllerHTTPError

		if errors.As(err, &controllerError) {
			return ListResult{Fresh: true}, fmt.Errorf("%w: %w", ErrTargetUnreachable, controllerError)
		}

		return ListResult{Fresh: true}, fmt.Errorf("%w: enumeration failed", ErrTargetUnreachable)
	}

	if err := validateMembers(members); err != nil {
		c.mu.Lock()

		if c.generation == generation {
			now := c.now()
			c.stale = true
			c.lastError = status.MalformedResponse
			c.lastErrorAt = &now
		}

		c.mu.Unlock()

		return ListResult{Fresh: true}, fmt.Errorf("%w: enumeration response invalid", ErrTargetUnreachable)
	}

	c.mu.Lock()

	if c.generation == generation {
		c.members = cloneMembers(members)
		c.skipped = skipped
		c.fetched = c.now()
		c.valid = true
		c.stale = false
		c.lastError = ""
		c.lastErrorAt = nil
	}

	result = ListResult{Members: cloneMembers(members), Skipped: skipped, Fresh: true}

	c.mu.Unlock()

	return result, nil
}

func (c *Cache) freshResult() (ListResult, bool) {
	if !c.valid || c.ttl <= 0 || c.now().Sub(c.fetched) >= c.ttl {
		return ListResult{}, false
	}

	return ListResult{Members: cloneMembers(c.members), Skipped: c.skipped}, true
}

func (c *Cache) Invalidate() {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.valid = false
	c.generation++
}

func (c *Cache) Status() CacheStatus {
	c.mu.Lock()

	defer c.mu.Unlock()

	return CacheStatus{
		Stale:           c.stale,
		LastError:       c.lastError,
		LastErrorAt:     cloneTime(c.lastErrorAt),
		LastGoodMembers: cloneMembers(c.members),
	}
}

// ParseMembers decodes the show.mws.member reply into the daemon member view.
// A member with an invalid MAC or no identity is skipped and logged once
// instead of failing the whole listing; the remaining members are served.
func ParseMembers(data []byte, logger *slog.Logger) ([]Member, error) {
	members, _, err := ParseMembersWithSkipped(data, logger)

	return members, err
}

func ParseMembersWithSkipped(data []byte, logger *slog.Logger) ([]Member, int, error) {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	members, skipped, err := mwsmembers.ParseMembers(data)
	if err != nil {
		return nil, 0, err
	}

	for _, skip := range skipped {
		logger.Warn("controller member skipped", "member", skip.Index, "identity", skip.Identity, "reason", skip.Reason)
	}

	result := make([]Member, 0, len(members))

	for _, member := range members {
		result = append(result, Member{
			Identity:             member.Identity(),
			Name:                 member.Name,
			Firmware:             member.Firmware,
			IP:                   member.IP,
			FQDN:                 member.FQDN,
			MAC:                  member.MAC,
			Parent:               member.Parent,
			LinkType:             member.LinkType,
			HasBackhaul:          member.HasBackhaul,
			SystemUptime:         member.SystemUptime,
			HasSystemUptime:      member.HasSystemUptime,
			FQDNCertificateValid: member.FQDNCertificateValid,
			AuthTokenCapable:     member.AuthTokenCapable(),
		})
	}

	if err := validateMembers(result); err != nil {
		return nil, 0, fmt.Errorf("%w: member validation failed", rci.ErrInvalidResponse)
	}

	return result, len(skipped), nil
}

func validateMembers(members []Member) error {
	seen := make(map[string]struct{}, len(members))

	for _, member := range members {
		mac, macOK := mwsmembers.NormalizeMAC(member.MAC)

		if member.Identity == "" || !macOK || mac != member.MAC || (member.IP != "" && net.ParseIP(member.IP) == nil) {
			return fmt.Errorf("member identity and MAC are required; IP must be valid when present")
		}

		if _, exists := seen[member.Identity]; exists {
			return fmt.Errorf("member identity is ambiguous")
		}

		seen[member.Identity] = struct{}{}
	}

	return nil
}

func cloneMembers(members []Member) []Member {
	return append([]Member(nil), members...)
}

type HTTPSource struct {
	Client            *http.Client
	CaptureController func() ControllerSnapshot
	CurrentEpoch      func() uint64
	MaxResponseBytes  int64
	Logger            *slog.Logger
}

func (s HTTPSource) Enumerate(ctx context.Context) ([]Member, error) {
	members, _, err := s.EnumerateWithSkipped(ctx)

	return members, err
}

func (s HTTPSource) EnumerateWithSkipped(ctx context.Context) ([]Member, int, error) {
	if s.CaptureController == nil {
		return nil, 0, fmt.Errorf("controller session unavailable")
	}

	snapshot := s.CaptureController()

	if !snapshot.Active {
		return nil, 0, fmt.Errorf("controller session unavailable")
	}

	controllerURL := strings.TrimRight(snapshot.BaseURL, "/")

	if controllerURL == "" {
		controllerURL = "http://127.0.0.1:79"
	}

	limit := s.MaxResponseBytes

	if limit <= 0 {
		limit = model.MaxResponseBytes
	}

	options := []rci.HTTPOption{rci.WithMaxResponseBytes(limit)}

	if snapshot.Token != "" {
		options = append(options, rci.WithHeader("X-Ndma-Tkn", func() string { return snapshot.Token }))
	}

	if s.Client != nil {
		options = append(options, rci.WithHTTPClient(s.Client))
	}

	transport, err := rci.NewHTTPTransport(controllerURL, options...)
	if err != nil {
		return nil, 0, err
	}

	client, err := rci.New(transport)
	if err != nil {
		return nil, 0, err
	}

	values, body, err := client.ExecuteRaw(ctx, rci.Q("show.mws.member"))
	if err != nil {
		var httpErr *rci.HTTPError

		if errors.As(err, &httpErr) && (httpErr.StatusCode == http.StatusUnauthorized || httpErr.StatusCode == http.StatusForbidden) {
			return nil, 0, ControllerHTTPError{Status: httpErr.StatusCode, Epoch: snapshot.Epoch}
		}

		if !errors.Is(err, rci.ErrInvalidResponse) {
			return nil, 0, err
		}
	}

	if s.CurrentEpoch != nil && s.CurrentEpoch() != snapshot.Epoch {
		return nil, 0, ErrStaleResult
	}

	data := body

	if len(values) > 0 && values[0] != nil {
		data = values[0]
	}

	return ParseMembersWithSkipped(data, s.Logger)
}

func categorize(err error) status.Category {
	var controllerError ControllerHTTPError

	if errors.As(err, &controllerError) {
		if controllerError.Status == http.StatusUnauthorized || controllerError.Status == http.StatusForbidden {
			return status.Unauthorized
		}

		return status.ControllerUnavailable
	}

	var httpErr *rci.HTTPError

	if errors.As(err, &httpErr) {
		if httpErr.StatusCode == http.StatusUnauthorized || httpErr.StatusCode == http.StatusForbidden {
			return status.Unauthorized
		}

		return status.ControllerUnavailable
	}

	if errors.Is(err, rci.ErrInvalidResponse) {
		return status.MalformedResponse
	}

	return status.ControllerUnavailable
}

func cloneTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}

	clone := *value

	return &clone
}
