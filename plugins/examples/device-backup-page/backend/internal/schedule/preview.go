package schedule

import (
	"time"

	"device-backup-page/internal/zone"
)

// Preview limits for the number of runs listed.
const (
	DefaultPreviewCount = 5
	MaxPreviewCount     = 10
)

// Preview is the answer of the schedule preview route.
type Preview struct {
	OK        bool     `json:"ok"`
	Fields    *Fields  `json:"fields,omitempty"`
	Next      []string `json:"next,omitempty"`
	Zone      string   `json:"zone,omitempty"`
	ZoneKnown *bool    `json:"zoneKnown,omitempty"`
	Notes     []string `json:"notes,omitempty"`
	Error     *Error   `json:"error,omitempty"`
}

// PreviewOf checks text and lists the next count runs after now in the router's
// zone, as ISO 8601 with the zone's offset. count 0 means DefaultPreviewCount.
func PreviewOf(text string, count int, now time.Time, z zone.Zone) Preview {
	if count <= 0 {
		count = DefaultPreviewCount
	}

	count = min(count, MaxPreviewCount)

	schedule, err := Parse(text, z.Location, now)
	if err != nil {
		return Preview{Error: err}
	}

	runs := schedule.NextN(now, count)
	next := make([]string, len(runs))

	for index, run := range runs {
		next[index] = run.Format(time.RFC3339)
	}

	fields := schedule.Fields()
	known := z.Known

	return Preview{
		OK:        true,
		Fields:    &fields,
		Next:      next,
		Zone:      z.Name,
		ZoneKnown: &known,
		Notes:     schedule.Notes(),
	}
}
