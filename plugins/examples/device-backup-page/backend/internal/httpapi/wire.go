package httpapi

import (
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/service"
	"device-backup-page/internal/store"
)

type errorBody struct {
	Code         string          `json:"code"`
	Field        string          `json:"field,omitempty"`
	Schedule     *schedule.Error `json:"schedule,omitempty"`
	RemoteStatus int             `json:"remoteStatus,omitempty"`
	Step         string          `json:"step,omitempty"`
	Host         string          `json:"host,omitempty"`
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
	Cloud    cloudBody    `json:"cloud"`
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
	CloudAt    string `json:"cloudAt,omitempty"`
	// Unconfirmed: the router did not confirm this copy (see store.Copy).
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

type cloudBody struct {
	Settings cloudSettingsBody `json:"settings"`
	Upload   *cloudUploadBody  `json:"upload,omitempty"`
	Pending  *cloudPendingBody `json:"pending,omitempty"`
	Last     *cloudLastBody    `json:"last,omitempty"`
	Remote   cloudRemoteBody   `json:"remote"`
}

type cloudSettingsBody struct {
	Enabled   bool            `json:"enabled"`
	Kind      string          `json:"kind"`
	Folder    string          `json:"folder"`
	KeepCloud int             `json:"keepCloud"`
	NoDelete  bool            `json:"noDelete"`
	WebDAV    *webDAVBody     `json:"webdav,omitempty"`
	S3        *s3SettingsBody `json:"s3,omitempty"`
}

type webDAVBody struct {
	URL         string `json:"url"`
	User        string `json:"user"`
	PasswordSet bool   `json:"passwordSet"`
}

type s3SettingsBody struct {
	Endpoint     string `json:"endpoint"`
	Region       string `json:"region"`
	Bucket       string `json:"bucket"`
	AccessKey    string `json:"accessKey"`
	SecretKeySet bool   `json:"secretKeySet"`
}

type cloudUploadBody struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
	Size  int64  `json:"size"`
}

type cloudPendingBody struct {
	Name    string `json:"name,omitempty"`
	RetryAt string `json:"retryAt"`
}

type cloudLastBody struct {
	Name         string `json:"name"`
	OK           bool   `json:"ok"`
	Code         string `json:"code,omitempty"`
	RemoteStatus int    `json:"remoteStatus,omitempty"`
	Step         string `json:"step,omitempty"`
	Host         string `json:"host,omitempty"`
	At           string `json:"at"`
}

type cloudRemoteBody struct {
	Count   int    `json:"count"`
	Newest  string `json:"newest,omitempty"`
	Warning string `json:"warning,omitempty"`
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

func copyOf(entry store.Copy, cloudAt time.Time) copyBody {
	body := copyBody{
		Name: entry.Name, Size: entry.Size, Time: entry.Time.UTC().Format(time.RFC3339), DurationMs: entry.DurationMs,
		Unconfirmed: entry.Unconfirmed,
	}

	if !cloudAt.IsZero() {
		body.CloudAt = cloudAt.UTC().Format(time.RFC3339)
	}

	return body
}

func cloudSettingsOf(settings store.Cloud) cloudSettingsBody {
	body := cloudSettingsBody{
		Enabled: settings.Enabled, Kind: settings.Kind, Folder: settings.Folder,
		KeepCloud: settings.KeepCloud, NoDelete: settings.NoDelete,
	}

	switch settings.Kind {
	case "webdav":
		if settings.WebDAV != nil {
			body.WebDAV = &webDAVBody{
				URL: settings.WebDAV.URL, User: settings.WebDAV.User, PasswordSet: settings.WebDAV.Password != "",
			}
		}
	case "s3":
		if settings.S3 != nil {
			body.S3 = &s3SettingsBody{
				Endpoint: settings.S3.Endpoint, Region: settings.S3.Region, Bucket: settings.S3.Bucket,
				AccessKey: settings.S3.AccessKey, SecretKeySet: settings.S3.SecretKey != "",
			}
		}
	}

	return body
}

func cloudOf(snapshot service.CloudSnapshot) cloudBody {
	count, newest := cloud.SentSummary(snapshot.State.Sent)
	body := cloudBody{
		Settings: cloudSettingsOf(snapshot.Settings),
		Remote:   cloudRemoteBody{Count: count, Newest: newest, Warning: snapshot.State.Warning},
	}

	if snapshot.Upload.Name != "" {
		body.Upload = &cloudUploadBody{
			Name: snapshot.Upload.Name, Bytes: snapshot.Upload.BytesSent, Size: snapshot.Upload.Size,
		}
	}

	if !snapshot.Upload.RetryAt.IsZero() {
		pending := &cloudPendingBody{RetryAt: snapshot.Upload.RetryAt.UTC().Format(time.RFC3339)}

		if snapshot.State.Owed != nil {
			pending.Name = snapshot.State.Owed.Name
		}

		body.Pending = pending
	}

	if snapshot.State.Last != nil {
		last := snapshot.State.Last
		body.Last = &cloudLastBody{
			Name: last.Name, OK: last.OK, Code: last.Code, RemoteStatus: last.RemoteStatus,
			Step: last.Step, Host: last.Host, At: last.At.UTC().Format(time.RFC3339),
		}
	}

	return body
}

// formatIn writes a time with the router zone's offset; empty for zero.
func formatIn(at time.Time, location *time.Location) string {
	if at.IsZero() {
		return ""
	}

	return at.In(location).Format(time.RFC3339)
}
