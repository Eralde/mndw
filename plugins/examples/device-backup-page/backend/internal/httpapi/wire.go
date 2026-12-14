package httpapi

import (
	"time"

	"device-backup-page/internal/disk"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
)

type errorBody struct {
	Code     string          `json:"code"`
	Field    string          `json:"field,omitempty"`
	Schedule *schedule.Error `json:"schedule,omitempty"`
}

type settingsBody struct {
	Enabled   bool   `json:"enabled"`
	Cron      string `json:"cron"`
	KeepLocal int    `json:"keepLocal"`
	Disk      string `json:"disk"`
	Subfolder string `json:"subfolder"`
}

type zoneBody struct {
	Name  string `json:"name"`
	Known bool   `json:"known"`
}

type runBody struct {
	Running    bool   `json:"running"`
	Phase      string `json:"phase,omitempty"`
	StartedAt  string `json:"startedAt,omitempty"`
	ElapsedSec int64  `json:"elapsedSec"`
	RetryAt    string `json:"retryAt,omitempty"`
}

type statusBody struct {
	OK       bool         `json:"ok"`
	Settings settingsBody `json:"settings"`
	Run      runBody      `json:"run"`
	Last     *store.Run   `json:"last"`
	Missed   string       `json:"missed,omitempty"`
	Next     string       `json:"next,omitempty"`
	Zone     zoneBody     `json:"zone"`
	Now      string       `json:"now"`
}

type diskBody struct {
	UUID         string `json:"uuid"`
	Label        string `json:"label"`
	Manufacturer string `json:"manufacturer"`
	Product      string `json:"product"`
	FSType       string `json:"fsType"`
	TotalBytes   uint64 `json:"totalBytes"`
	FreeBytes    uint64 `json:"freeBytes"`
	Usable       bool   `json:"usable"`
	Problem      string `json:"problem,omitempty"`
	Entware      bool   `json:"entware"`
}

type copyBody struct {
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	Time       string `json:"time"`
	DurationMs int64  `json:"durationMs"`
	// Unconfirmed: the router did not confirm this copy (see store.Copy).
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

func settingsOf(settings store.Settings) settingsBody {
	return settingsBody{
		Enabled: settings.Enabled, Cron: settings.Cron, KeepLocal: settings.KeepLocal, Disk: settings.Disk,
		Subfolder: settings.Subfolder,
	}
}

func diskOf(found disk.Disk) diskBody {
	return diskBody{
		UUID: found.UUID, Label: found.Label, Manufacturer: found.Manufacturer, Product: found.Product,
		FSType: found.FSType, TotalBytes: found.TotalBytes, FreeBytes: found.FreeBytes, Usable: found.Usable,
		Problem: found.Problem, Entware: found.Entware,
	}
}

func copyOf(entry store.Copy) copyBody {
	return copyBody{
		Name: entry.Name, Size: entry.Size, Time: entry.Time.UTC().Format(time.RFC3339), DurationMs: entry.DurationMs,
		Unconfirmed: entry.Unconfirmed,
	}
}

// formatIn writes a time with the router zone's offset; empty for zero.
func formatIn(at time.Time, location *time.Location) string {
	if at.IsZero() {
		return ""
	}

	return at.In(location).Format(time.RFC3339)
}
