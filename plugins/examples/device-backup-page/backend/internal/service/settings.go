package service

import (
	"context"
	"errors"

	"device-backup-page/internal/disk"
	"device-backup-page/internal/router"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
)

// SettingsInput is what the page sends to save.
type SettingsInput struct {
	Enabled   bool   `json:"enabled"`
	Cron      string `json:"cron"`
	KeepLocal int    `json:"keepLocal"`
	Disk      string `json:"disk"`
	Subfolder string `json:"subfolder"`
}

// Problem is a refused setting: a code, the field it is about, and for a cron
// text the parser's error with its own field and token.
type Problem struct {
	Code     string
	Field    string
	Schedule *schedule.Error
}

func (p *Problem) Error() string {
	return p.Code
}

// Problem codes besides the disk codes of a run.
const (
	ProblemBadSubfolder = "bad-subfolder"
	ProblemBadKeep      = "bad-keep-local"
	ProblemBadCron      = "bad-cron"
	ProblemBadDisk      = "bad-disk"
	ProblemDiskMissing  = "disk-missing"
	ProblemDiskUnusable = "disk-unsupported"
	ProblemNoAccess     = "no-access"
	ProblemRouter       = "router-error"
	ProblemIO           = "io-error"
	ProblemUnsafeFolder = "unsafe-folder"
)

// SaveSettings checks and stores new settings. The schedule is parsed by the
// code that runs it, so a saved text is one the scheduler can run. A new disk
// or folder starts a new index: the copies of the old place stay where they are.
// An empty disk clears the choice: it is saved with the schedule off, so nothing runs and nothing is sent.
func (s *Service) SaveSettings(ctx context.Context, input SettingsInput) (store.Settings, *Problem) {
	switch {
	case !router.ValidFolder(input.Subfolder):
		return store.Settings{}, &Problem{Code: ProblemBadSubfolder, Field: "subfolder"}
	case input.KeepLocal < store.MinKeepLocal || input.KeepLocal > store.MaxKeepLocal:
		return store.Settings{}, &Problem{Code: ProblemBadKeep, Field: "keepLocal"}
	case input.Disk != "" && !router.ValidUUID(input.Disk):
		return store.Settings{}, &Problem{Code: ProblemBadDisk, Field: "disk"}
	}

	parsed, cronProblem := schedule.Parse(input.Cron, s.currentZone().Location, s.opt.Now())

	if cronProblem != nil {
		return store.Settings{}, &Problem{Code: ProblemBadCron, Field: "cron", Schedule: cronProblem}
	}

	if input.Disk != "" {
		if problem := s.checkDisk(ctx, input.Disk); problem != nil {
			return store.Settings{}, problem
		}
	}

	if input.Disk == "" {
		input.Enabled = false
	}

	previous := s.opt.Store.Settings()
	settings := store.Settings{
		Enabled: input.Enabled, Cron: parsed.Text(), KeepLocal: input.KeepLocal, Disk: input.Disk,
		Subfolder: input.Subfolder, SavedAt: s.opt.Now(),
	}

	if err := s.opt.Store.SaveSettings(settings); err != nil {
		return store.Settings{}, &Problem{Code: ProblemIO}
	}

	if previous.Disk != settings.Disk || previous.Subfolder != settings.Subfolder {
		_ = s.opt.Store.ClearIndex()
	}

	if settings.Disk == "" && previous.Disk != "" {
		s.uploader.Wake()
	}

	var active *schedule.Schedule

	if settings.Enabled {
		active = parsed
	}

	s.mu.Lock()

	s.schedule = active

	s.mu.Unlock()

	s.scheduler.SetSchedule(active)

	return settings, nil
}

// checkDisk refuses a disk that is not an external, mounted partition now: the
// UUID goes into the router's `copy` command, so only a disk the router lists
// may be chosen (never the internal flash).
func (s *Service) checkDisk(ctx context.Context, uuid string) *Problem {
	_, err := s.opt.Disks.Resolve(ctx, uuid)

	switch {
	case err == nil:
		return nil
	case errors.Is(err, disk.ErrNotFound), errors.Is(err, disk.ErrNotMounted):
		return &Problem{Code: ProblemDiskMissing, Field: "disk"}
	case errors.Is(err, disk.ErrUnsupportedFS):
		return &Problem{Code: ProblemDiskUnusable, Field: "disk"}
	case errors.Is(err, router.ErrNoAccess):
		return &Problem{Code: ProblemNoAccess}
	}

	return &Problem{Code: ProblemRouter}
}
