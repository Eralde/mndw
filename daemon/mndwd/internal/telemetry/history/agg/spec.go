// Package agg holds the pure aggregation rules for plugin history: gauge, counter, and event series,
// fixed downsampling tiers, and the boot-time buffer that holds buckets until the clock is anchored.
// It performs no file or socket I/O.
package agg

import (
	"errors"
	"fmt"
)

const (
	// Step1m and Step5m are the allowed series base steps.
	Step1m int64 = 60_000
	Step5m int64 = 5 * 60_000
	// Step1h is the T2 tier step.
	Step1h int64 = 60 * 60_000

	// MaxFields is the maximum number of fields in a gauge or counter series.
	MaxFields = 8
	// MaxEventTypes is the maximum number of event types in an event series.
	MaxEventTypes = 32
	// UnanchoredWindowMs is how much boot-time detail the unanchored buffer keeps.
	UnanchoredWindowMs int64 = 12 * 60 * 60 * 1000
)

// ErrInvalidSpec reports a series layout that cannot be aggregated.
var ErrInvalidSpec = errors.New("agg: invalid spec")

// Kind is the aggregation rule of a series.
type Kind uint8

const (
	// KindGauge stores min, max, last, average, and sample count.
	KindGauge Kind = 1
	// KindCounter stores the sum of cumulative-counter deltas.
	KindCounter Kind = 2
	// KindEvent stores event records as written.
	KindEvent Kind = 3
)

// String returns the manifest name of the kind.
func (k Kind) String() string {
	switch k {
	case KindGauge:
		return "gauge"
	case KindCounter:
		return "counter"
	case KindEvent:
		return "event"
	default:
		return fmt.Sprintf("kind(%d)", k)
	}
}

// Tier identifies one fixed downsampling tier.
type Tier uint8

const (
	// Tier0 is the 1-minute tier, used only by 1m gauge and counter series.
	Tier0 Tier = iota
	// Tier1 is the 5-minute tier.
	Tier1
	// Tier2 is the 1-hour tier.
	Tier2
)

// TierDefinition contains the storage and aggregation facts for one tier.
type TierDefinition struct {
	Tier            Tier
	StepMs          int64
	SegmentSpanMs   int64
	RetentionMs     int64
	Directory       string
	FilenamePattern string
	UpperTier       Tier
	HasUpperTier    bool
}

var tierDefinitions = [...]TierDefinition{
	{
		Tier:            Tier0,
		StepMs:          Step1m,
		SegmentSpanMs:   6 * 60 * 60 * 1000,
		RetentionMs:     2 * 24 * 60 * 60 * 1000,
		Directory:       "t0",
		FilenamePattern: "20060102T15",
		UpperTier:       Tier1,
		HasUpperTier:    true,
	},
	{
		Tier:            Tier1,
		StepMs:          Step5m,
		SegmentSpanMs:   24 * 60 * 60 * 1000,
		RetentionMs:     35 * 24 * 60 * 60 * 1000,
		Directory:       "t1",
		FilenamePattern: "20060102",
		UpperTier:       Tier2,
		HasUpperTier:    true,
	},
	{
		Tier:            Tier2,
		StepMs:          Step1h,
		SegmentSpanMs:   7 * 24 * 60 * 60 * 1000,
		RetentionMs:     100 * 24 * 60 * 60 * 1000,
		Directory:       "t2",
		FilenamePattern: "iso-week",
	},
}

// TierInfo returns the fixed properties for a tier.
func TierInfo(t Tier) (TierDefinition, bool) {
	if int(t) >= len(tierDefinitions) {
		return TierDefinition{}, false
	}

	return tierDefinitions[t], true
}

// TierForStep returns the tier whose rows answer a query of the given bucket width: the hourly tier for 1h and for
// 1d, which is built from it on the fly.
func TierForStep(stepMs int64) (Tier, bool) {
	switch stepMs {
	case Step1m:
		return Tier0, true
	case Step5m:
		return Tier1, true
	case Step1h, 24 * 60 * 60 * 1000:
		return Tier2, true
	default:
		return 0, false
	}
}

// StepMs returns the tier's bucket width in milliseconds.
func (t Tier) StepMs() int64 {
	info, ok := TierInfo(t)

	if !ok {
		return 0
	}

	return info.StepMs
}

// Spec describes the aggregation layout of one series.
type Spec struct {
	Kind       Kind
	StepMs     int64
	Fields     []string
	EventTypes []string
	Keyed      bool
}

// Validate checks the structural rules the aggregator relies on.
func (s Spec) Validate() error {
	switch s.Kind {
	case KindGauge, KindCounter:
		if s.StepMs != Step1m && s.StepMs != Step5m {
			return fmt.Errorf("%w: step must be 1m or 5m", ErrInvalidSpec)
		}

		if len(s.Fields) < 1 || len(s.Fields) > MaxFields {
			return fmt.Errorf("%w: field count %d", ErrInvalidSpec, len(s.Fields))
		}

		for _, field := range s.Fields {
			if field == "" {
				return fmt.Errorf("%w: empty field name", ErrInvalidSpec)
			}
		}

		if len(s.EventTypes) != 0 {
			return fmt.Errorf("%w: non-event series has event types", ErrInvalidSpec)
		}
	case KindEvent:
		if s.StepMs != 0 {
			return fmt.Errorf("%w: event series has a step", ErrInvalidSpec)
		}

		if len(s.Fields) != 0 {
			return fmt.Errorf("%w: event series has fields", ErrInvalidSpec)
		}

		if s.Keyed {
			return fmt.Errorf("%w: event series cannot be keyed", ErrInvalidSpec)
		}

		if len(s.EventTypes) < 1 || len(s.EventTypes) > MaxEventTypes {
			return fmt.Errorf("%w: event type count %d", ErrInvalidSpec, len(s.EventTypes))
		}

		for _, eventType := range s.EventTypes {
			if eventType == "" {
				return fmt.Errorf("%w: empty event type", ErrInvalidSpec)
			}
		}
	default:
		return fmt.Errorf("%w: unknown kind %d", ErrInvalidSpec, s.Kind)
	}

	return nil
}

// BaseTier returns the first tier samples of this series feed.
func (s Spec) BaseTier() (Tier, bool) {
	switch s.Kind {
	case KindGauge, KindCounter:
		if s.StepMs == Step5m {
			return Tier1, true
		}

		return Tier0, true
	default:
		return 0, false
	}
}

// Tiers returns the tiers this series uses, fine to coarse.
func (s Spec) Tiers() []Tier {
	base, ok := s.BaseTier()

	if !ok {
		return nil
	}

	tiers := make([]Tier, 0, len(tierDefinitions)-int(base))

	for tier := base; ; {
		tiers = append(tiers, tier)
		info, ok := TierInfo(tier)

		if !ok || !info.HasUpperTier {
			break
		}

		tier = info.UpperTier
	}

	return tiers
}
