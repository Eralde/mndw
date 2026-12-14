package router

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// usableBuses are the media the plugin offers: a USB disk, and the NVMe drive
// of a router with a built-in slot, which the router reports as `pcie`. The
// internal flash is `mtd` and is never offered.
var usableBuses = map[string]bool{"usb": true, "pcie": true}

// Partition is one partition of an external medium in `show media`.
type Partition struct {
	// Medium is the key of the medium, for example Media0.
	Medium       string
	Manufacturer string
	Product      string
	// Name is the block device name (sda1) when the answer has it.
	Name       string
	UUID       string
	Label      string
	FSType     string
	Mounted    bool
	TotalBytes int64
}

// Media reads `show media` and returns the partitions of external media. The
// internal flash is left out by its bus, not by its file system. A swap
// partition is left out too: it is not a place for files.
func (r *Router) Media(ctx context.Context) ([]Partition, error) {
	body, err := r.get(ctx, "show/media")
	if err != nil {
		return nil, err
	}

	return ParseMedia(body)
}

// ParseMedia reads a `show media` answer: one object per medium, each with its
// partitions under `partition`. An answer wrapped in `device` or `media` is
// read too.
func ParseMedia(body []byte) ([]Partition, error) {
	var top map[string]any

	if err := json.Unmarshal(body, &top); err != nil {
		return nil, fmt.Errorf("router: media: %w", err)
	}

	media := mediaObjects(top)

	if len(media) == 0 {
		for _, wrapper := range []string{"device", "media"} {
			if inner, ok := top[wrapper].(map[string]any); ok {
				media = mediaObjects(inner)
			}
		}
	}

	keys := make([]string, 0, len(media))

	for key := range media {
		keys = append(keys, key)
	}

	sort.Strings(keys)

	var partitions []Partition

	for _, key := range keys {
		medium := media[key]

		if bus, _ := medium["bus"].(string); !usableBuses[strings.ToLower(bus)] {
			continue
		}

		partitions = append(partitions, partitionsOf(key, medium)...)
	}

	return partitions, nil
}

// mediaObjects keeps the entries that look like a medium: an object with a bus.
func mediaObjects(object map[string]any) map[string]map[string]any {
	media := map[string]map[string]any{}

	for key, value := range object {
		if medium, ok := value.(map[string]any); ok {
			if _, hasBus := medium["bus"]; hasBus {
				media[key] = medium
			}
		}
	}

	return media
}

func partitionsOf(key string, medium map[string]any) []Partition {
	base := Partition{Medium: key, Manufacturer: text(medium["manufacturer"]), Product: text(medium["product"])}

	raw, ok := medium["partition"].(map[string]any)

	if !ok {
		return nil
	}

	keyed := false

	for _, value := range raw {
		if _, isObject := value.(map[string]any); isObject {
			keyed = true
		}
	}

	if !keyed {
		return storable([]Partition{fillPartition(base, raw)})
	}

	names := make([]string, 0, len(raw))

	for name := range raw {
		names = append(names, name)
	}

	sort.Strings(names)

	var partitions []Partition

	for _, name := range names {
		if object, isObject := raw[name].(map[string]any); isObject {
			partitions = append(partitions, fillPartition(base, object))
		}
	}

	return storable(partitions)
}

// storable drops the partitions that hold no files: a router with an NVMe drive
// keeps its swap on the same medium as the data partition.
func storable(partitions []Partition) []Partition {
	kept := partitions[:0]

	for _, partition := range partitions {
		if !strings.EqualFold(partition.FSType, "swap") {
			kept = append(kept, partition)
		}
	}

	return kept
}

func fillPartition(base Partition, object map[string]any) Partition {
	base.Name = text(object["name"])
	base.UUID = text(object["uuid"])
	base.Label = text(object["label"])
	base.FSType = text(object["fstype"])
	base.Mounted = strings.EqualFold(text(object["state"]), "MOUNTED")
	base.TotalBytes = number(object["total"])

	return base
}

func text(value any) string {
	text, _ := value.(string)

	return text
}

// number reads a size the router writes as a number or as a string.
func number(value any) int64 {
	switch typed := value.(type) {
	case float64:
		return int64(typed)
	case string:
		parsed, _ := strconv.ParseInt(typed, 10, 64)

		return parsed
	}

	return 0
}
