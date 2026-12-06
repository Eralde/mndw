package backend

import (
	"maps"
	"slices"
	"strconv"
	"strings"

	"mndwd/internal/pluginhost/services"
)

// HostTable is what this mndwd's host offers: each service and its version. The daemon and the host are one binary,
// so the default is the host's own table.
type HostTable struct {
	Services map[string]int
}

// MissingService is one thing a hosted plugin needs that this mndwd's host lacks. Supported is 0 when the host has
// no such service at all.
type MissingService struct {
	Name      string `json:"name"`
	Required  int    `json:"required"`
	Supported int    `json:"supported"`
}

func defaultHostTable() HostTable {
	return HostTable{Services: services.Versions()}
}

func (table HostTable) isZero() bool {
	return table.Services == nil
}

// missing lists what a plugin's declarations ask for beyond the table. A version is met when the table's is the
// same or higher: versions only add. A plugin that is its own process declares nothing, so nothing is missing.
func (table HostTable) missing(hostServices map[string]int) []MissingService {
	var missing []MissingService

	for _, name := range slices.Sorted(maps.Keys(hostServices)) {
		if required := hostServices[name]; required > table.Services[name] {
			missing = append(missing, MissingService{Name: name, Required: required, Supported: table.Services[name]})
		}
	}

	return missing
}

// describeMissing renders the list for an error message: "process v2 (host has v1), rci v1 (host has none)".
func describeMissing(missing []MissingService) string {
	parts := make([]string, 0, len(missing))

	for _, item := range missing {
		have := "none"

		if item.Supported > 0 {
			have = "v" + strconv.Itoa(item.Supported)
		}

		parts = append(parts, item.Name+" v"+strconv.Itoa(item.Required)+" (host has "+have+")")
	}

	return strings.Join(parts, ", ")
}
